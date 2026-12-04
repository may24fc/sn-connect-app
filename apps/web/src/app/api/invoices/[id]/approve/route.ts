import { logActivity } from '@/lib/audit';
import {
  createNotification,
  getUserDisplayName,
} from '@/lib/notifications/create-notification';
import { invoiceApprovalSchema } from '@/lib/schemas/invoice.schema';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { type NextRequest, NextResponse } from 'next/server';

/**
 * POST /api/invoices/[id]/approve
 * Approve or reject invoice
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const supabase = await createSupabaseServerClient();

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { data: roleData, error: roleError } = await supabase
      .from('users')
      .select('role')
      .eq('id', user.id)
      .is('deleted_at', null)
      .single();

    if (roleError || !roleData) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }

    // After role consolidation, only admin and super_admin can approve invoices
    const approverRoles = ['admin', 'super_admin'];
    if (!approverRoles.includes(roleData.role)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const body = await request.json().catch(() => null);
    const parsed = invoiceApprovalSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid request body', details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const now = new Date().toISOString();

    const updateData = {
      status: parsed.data.action,
      approved_by: user.id,
      approved_at: now,
      notes: parsed.data.notes || null,
    };

    const { data, error } = await supabase
      .from('invoices')
      .update(updateData)
      .eq('id', id)
      .is('deleted_at', null)
      .select('id, employee_id, net_amount, source_currency, target_currency, status')
      .single();

    if (error || !data) {
      console.error('Error approving invoice:', error);
      return NextResponse.json({ error: 'Failed to update invoice status' }, { status: 500 });
    }

    logActivity(supabase, {
      userId: user.id,
      action: `invoice_${parsed.data.action}`,
      tableName: 'invoices',
      recordId: id,
      metadata: { notes: parsed.data.notes || null },
    });

    // Notify employee about invoice approval/rejection
    if (data.employee_id) {
      const approverName = await getUserDisplayName(user.id);
      const isApproved = parsed.data.action === 'approved';

      createNotification({
        userId: data.employee_id,
        type: isApproved ? 'invoice_approved' : 'invoice_rejected',
        title: isApproved ? 'Invoice Approved' : 'Invoice Rejected',
        message: `${approverName} ${isApproved ? 'approved' : 'rejected'} your invoice for PHP ${data.net_amount || 0}${parsed.data.notes ? `: ${parsed.data.notes}` : ''}`,
        link: `/invoice`,
        metadata: { invoiceId: id, approvedBy: user.id, action: parsed.data.action },
      });
    }

    return NextResponse.json({ data });
  } catch (error) {
    console.error('Unexpected error in POST /api/invoices/[id]/approve:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
