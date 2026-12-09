import { resolveExpenseCapabilities } from '@/lib/expenses/capabilities';
import { isEmployeeDocumentKey } from '@/lib/storage/employee-document-key';
import { createSupabaseAdminClient, createSupabaseServerClient } from '@/lib/supabase/server';
import { type NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';

const EXPENSE_RECEIPTS_BUCKET = 'expense-receipts';

type EmployeeIdentityRow = {
  first_name: string | null;
  last_name: string | null;
  company_email: string | null;
  personal_email: string | null;
};

type ExpenseListRow = {
  employee: EmployeeIdentityRow | null;
  employee_id?: string | null;
  receipt_document_id?: string | null;
} & Record<string, unknown>;

type OwnedReceipt = { filePath: string; mimeType: string | null };

/**
 * Resolves each entry's receipt document and keeps it only when the document belongs
 * to the entry's own employee and its stored key is in that employee's receipt folder
 * (`<employee id>/other/<file>`, as the receipt routes issue). Same rule as
 * `resolveOwnedEmployeeDocument`, done in one query for the list.
 */
async function resolveOwnedReceipts(
  adminClient: ReturnType<typeof createSupabaseAdminClient>,
  rows: Array<ExpenseListRow>
): Promise<Map<string, OwnedReceipt>> {
  const owned = new Map<string, OwnedReceipt>();
  const documentIds = Array.from(
    new Set(
      rows
        .map((entry) => entry.receipt_document_id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    )
  );
  if (documentIds.length === 0) return owned;

  const { data, error } = await adminClient
    .from('documents')
    .select('id, employee_id, file_path, mime_type')
    .in('id', documentIds)
    .is('deleted_at', null);
  if (error) {
    console.warn('Failed to resolve expense receipt documents');
    return owned;
  }

  const documents = new Map((data ?? []).map((document) => [document.id, document]));
  for (const entry of rows) {
    const employeeId = entry.employee_id;
    const document = entry.receipt_document_id
      ? documents.get(entry.receipt_document_id)
      : undefined;
    if (!document || typeof employeeId !== 'string' || document.employee_id !== employeeId)
      continue;
    if (!isEmployeeDocumentKey(document.file_path, employeeId, 'other')) continue;
    owned.set(String(entry.id), {
      filePath: document.file_path,
      mimeType: document.mime_type ?? null,
    });
  }
  return owned;
}

/**
 * GET /api/expenses
 * Lists expense entries with optional filtering by status and submission ownership.
 * Uses the Supabase server client, naturally inheriting PostgreSQL Row Level Security (RLS) constraints.
 */
export async function GET(request: NextRequest) {
  try {
    const supabase = await createSupabaseServerClient();
    const adminClient = createSupabaseAdminClient();

    // Verify authentication
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const capabilities = await resolveExpenseCapabilities(adminClient, user.id);
    const hasDeskScope = capabilities.canViewDeskGlobal || capabilities.canViewDeskDepartment;

    const { searchParams } = new URL(request.url);
    const status = searchParams.get('status');
    const userId = searchParams.get('userId');
    const departmentId = searchParams.get('departmentId');
    const expenseType = searchParams.get('expenseType');
    const search = searchParams.get('search');
    const dateFrom = searchParams.get('dateFrom');
    const dateTo = searchParams.get('dateTo');
    const sourceType = searchParams.get('sourceType');
    const matchStatus = searchParams.get('matchStatus');

    if (userId && userId !== user.id && !hasDeskScope) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    if ((departmentId || expenseType) && !hasDeskScope) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    let query = supabase
      .from('expense_entries')
      .select(
        '*, employee:employees!expense_entries_employee_id_fkey(first_name, last_name, company_email, personal_email)'
      )
      .is('deleted_at', null)
      .order('created_at', { ascending: false });

    // Marketing users without global desk scope only ever see their own department's ledger.
    if (
      capabilities.canViewDeskDepartment &&
      !capabilities.canViewDeskGlobal &&
      capabilities.departmentId
    ) {
      query = query.eq('department_id', capabilities.departmentId);
    }

    if (status) {
      // Split comma separated list if multiple statuses are requested (e.g. leadership review options)
      const statuses = status.split(',');
      if (statuses.length > 1) {
        query = query.in('processing_status', statuses);
      } else {
        query = query.eq('processing_status', status);
      }
    }

    if (userId) {
      query = query.eq('submitted_by', userId);
    }

    if (departmentId) {
      query = query.eq('department_id', departmentId);
    }

    if (expenseType) {
      query = query.eq('expense_type', expenseType);
    }

    if (sourceType) {
      query = query.eq('source_type', sourceType);
    }

    if (matchStatus) {
      const statuses = matchStatus.split(',');
      if (statuses.length > 1) {
        query = query.in('match_status', statuses);
      } else {
        query = query.eq('match_status', matchStatus);
      }
    }

    if (search) {
      query = query.ilike('vendor_name', `%${search}%`);
    }

    if (dateFrom) {
      query = query.gte('transaction_date', dateFrom);
    }

    if (dateTo) {
      query = query.lte('transaction_date', dateTo);
    }

    const { data: entries, error } = await query;

    if (error) {
      console.error('Failed to retrieve expense entries:', error);
      return NextResponse.json({ error: 'Failed to fetch expenses' }, { status: 500 });
    }

    // Map database results with joined employee record to match the client-side ExpenseEntry type
    const rows = (entries ?? []) as ExpenseListRow[];

    const receiptByEntryId = await resolveOwnedReceipts(adminClient, rows);

    const mappedEntries: Array<
      Record<string, unknown> & {
        id: string;
        receipt_path: string | null;
        receipt_preview_url: string | null;
        receipt_mime_type: string | null;
        submitted_by_user: {
          display_name: string;
          email: string;
        };
      }
    > = rows.map((entry) => {
      const { employee, ...rest } = entry;
      const entryId = typeof entry.id === 'string' ? entry.id : String(entry.id ?? '');
      const firstName = employee?.first_name || '';
      const lastName = employee?.last_name || '';
      const display_name = [firstName, lastName].filter(Boolean).join(' ') || 'Staff member';
      const email = employee?.company_email || employee?.personal_email || '';

      const receipt = receiptByEntryId.get(entryId) ?? null;

      return {
        ...rest,
        id: entryId,
        receipt_path: receipt ? `${EXPENSE_RECEIPTS_BUCKET}/${receipt.filePath}` : null,
        receipt_preview_url: null as string | null,
        receipt_mime_type: receipt?.mimeType ?? null,
        submitted_by_user: {
          display_name,
          email,
        },
      };
    });

    const previewCandidates = Array.from(receiptByEntryId, ([id, receipt]) => ({
      id,
      objectPath: receipt.filePath,
    }));

    if (previewCandidates.length > 0) {
      const { data: signedUrls, error: signedUrlError } = await adminClient.storage
        .from(EXPENSE_RECEIPTS_BUCKET)
        .createSignedUrls(
          previewCandidates.map((candidate) => candidate.objectPath),
          60 * 30
        );

      if (signedUrlError) {
        console.warn(
          'Failed to generate expense receipt signed preview URLs:',
          signedUrlError.message
        );
      } else if (signedUrls?.length) {
        const urlByEntryId = new Map<string, string>();

        signedUrls.forEach((result, index) => {
          if (!result?.signedUrl) {
            return;
          }

          const candidate = previewCandidates[index];
          if (!candidate) {
            return;
          }

          urlByEntryId.set(candidate.id, result.signedUrl);
        });

        mappedEntries.forEach((entry) => {
          const signedUrl = urlByEntryId.get(String(entry.id));
          if (signedUrl) {
            entry.receipt_preview_url = signedUrl;
          }
        });
      }
    }

    return NextResponse.json({ data: mappedEntries });
  } catch (err) {
    console.error('Unexpected error in GET /api/expenses:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
