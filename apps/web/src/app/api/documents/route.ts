import { parsePagination } from '@/lib/api/pagination';
import { logActivity } from '@/lib/audit';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

const DOCUMENT_TYPES = [
  'contract',
  'id',
  'certificate',
  'performance_review',
  'resume',
  'medical_record',
  'tax_document',
  'nda',
  'handbook_acknowledgment',
  'other',
] as const;

/** Metadata for a file already uploaded under `employee-documents/<employee_id>/...`. */
const createDocumentSchema = z
  .object({
    employee_id: z.string().uuid(),
    document_type: z.enum(DOCUMENT_TYPES),
    file_name: z.string().trim().min(1).max(255),
    file_path: z.string().trim().min(1).max(1024),
    file_size: z.number().int().nonnegative().nullable().optional(),
    mime_type: z.string().trim().max(255).nullable().optional(),
    notes: z.string().trim().max(2000).nullable().optional(),
  })
  .strict()
  .refine(
    (input) =>
      input.file_path.startsWith(`${input.employee_id}/`) && !input.file_path.includes('..'),
    { message: "file_path must be inside the employee's folder", path: ['file_path'] }
  );

/**
 * GET /api/documents
 * List documents for employee
 * Permissions: Employees see their own, admins see all (via RLS)
 */
export async function GET(request: NextRequest) {
  try {
    const supabase = await createSupabaseServerClient();

    // Verify authentication
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Parse query parameters
    const searchParams = request.nextUrl.searchParams;
    const employeeId = searchParams.get('employeeId');
    const documentType = searchParams.get('documentType');
    const isConfidential = searchParams.get('isConfidential');
    const pagination = parsePagination(searchParams, 20);
    if (!pagination) return NextResponse.json({ error: 'Invalid pagination' }, { status: 400 });
    const { page, pageSize } = pagination;

    // Build query
    let query = supabase
      .from('documents')
      .select('*, employees!inner(first_name, last_name, employee_number)', {
        count: 'exact',
      })
      .is('deleted_at', null)
      .order('uploaded_at', { ascending: false });

    // Apply filters
    if (employeeId) {
      query = query.eq('employee_id', employeeId);
    }

    if (documentType) {
      query = query.eq('document_type', documentType);
    }

    if (isConfidential !== null && isConfidential !== undefined) {
      query = query.eq('is_confidential', isConfidential === 'true');
    }

    // Apply pagination
    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;
    query = query.range(from, to);

    // Execute query
    const { data, error, count } = await query;

    if (error) {
      console.error('Error fetching documents:', error);
      return NextResponse.json({ error: 'Failed to fetch documents' }, { status: 500 });
    }

    return NextResponse.json({
      data,
      pagination: {
        page,
        pageSize,
        total: count || 0,
        totalPages: Math.ceil((count || 0) / pageSize),
      },
    });
  } catch (error) {
    console.error('Unexpected error in GET /api/documents:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * POST /api/documents
 * Create document metadata (call /api/documents/upload for file upload)
 * Permissions: Admins and document owners
 */
export async function POST(request: NextRequest) {
  try {
    const supabase = await createSupabaseServerClient();

    // Verify authentication
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const parsed = createDocumentSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid request body', details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    // Insert document (RLS limits employee_id to the caller's own record unless admin)
    const { data, error } = await supabase
      .from('documents')
      .insert({
        ...parsed.data,
        uploaded_by: user.id,
        created_by: user.id,
      })
      .select()
      .single();

    if (error) {
      console.error('Error creating document:', error);
      return NextResponse.json({ error: 'Failed to create document' }, { status: 500 });
    }

    logActivity(supabase, {
      userId: user.id,
      action: 'create_document',
      tableName: 'documents',
      recordId: data.id,
      metadata: { employeeId: parsed.data.employee_id, documentType: parsed.data.document_type },
    });

    return NextResponse.json({ data }, { status: 201 });
  } catch (error) {
    console.error('Unexpected error in POST /api/documents:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
