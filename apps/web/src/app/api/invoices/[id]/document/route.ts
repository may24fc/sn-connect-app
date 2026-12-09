import { getActiveUserRole } from '@/lib/auth/active-role';
import { EMPLOYEE_DOCUMENTS_BUCKET } from '@/lib/storage/employee-document-key';
import { resolveOwnedEmployeeDocument } from '@/lib/storage/employee-document.server';
import { createSupabaseAdminClient, createSupabaseServerClient } from '@/lib/supabase/server';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

const paramsSchema = z.object({ id: z.string().uuid() });

export const runtime = 'nodejs';

/**
 * GET /api/invoices/[id]/document
 *
 * Returns a short-lived signed URL for the invoice's attached document.
 * Access rules:
 *   - admin / super_admin: may view any invoice's document.
 *   - employee: may only view documents attached to their own invoices.
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const parsedParams = paramsSchema.safeParse(await params);
    if (!parsedParams.success) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }
    const { id } = parsedParams.data;
    const supabase = await createSupabaseServerClient();

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const supabaseAdmin = createSupabaseAdminClient();

    // Fetch the invoice and its owner using the admin client (bypasses RLS).
    const { data: invoice, error: invoiceError } = await supabaseAdmin
      .from('invoices')
      .select('id, employee_id, document_id, employees(user_id)')
      .eq('id', id)
      .is('deleted_at', null)
      .maybeSingle();

    if (invoiceError || !invoice) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    if (!invoice.document_id) {
      return NextResponse.json({ error: 'Invoice has no attached document' }, { status: 404 });
    }

    // Permission check.
    const role = await getActiveUserRole(user.id);
    if (!role) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const isAdmin = ['admin', 'super_admin'].includes(role ?? '');

    if (!isAdmin) {
      const employees = invoice.employees;
      const ownerUserId = Array.isArray(employees)
        ? employees[0]?.user_id
        : (employees as { user_id?: string } | null)?.user_id;

      if (ownerUserId !== user.id) {
        return NextResponse.json({ error: 'Access denied' }, { status: 403 });
      }
    }

    // The document must belong to the invoice's employee, whoever is asking.
    const resolved = await resolveOwnedEmployeeDocument(
      supabaseAdmin,
      invoice.document_id,
      invoice.employee_id
    );

    if (!resolved.ok) {
      if (resolved.reason === 'lookup_failed') {
        return NextResponse.json({ error: 'Failed to load document' }, { status: 500 });
      }
      return NextResponse.json({ error: 'Document not found' }, { status: 404 });
    }
    const document = resolved.document;

    // Generate a signed URL valid for 10 minutes — long enough for the browser to
    // start loading the inline preview without a race condition.
    const { data: signedUrlData, error: signedUrlError } = await supabaseAdmin.storage
      .from(EMPLOYEE_DOCUMENTS_BUCKET)
      .createSignedUrl(document.filePath, 600);

    if (signedUrlError || !signedUrlData) {
      console.error('Error generating invoice document signed URL:', signedUrlError);
      return NextResponse.json({ error: 'Failed to generate preview URL' }, { status: 500 });
    }

    return NextResponse.json({
      url: signedUrlData.signedUrl,
      fileName: document.fileName,
      mimeType: document.mimeType,
    });
  } catch (error) {
    console.error('Unexpected error in GET /api/invoices/[id]/document:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
