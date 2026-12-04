import { logActivity } from '@/lib/audit';
import { getActiveUserRole } from '@/lib/auth/active-role';
import { extractAmountFromInvoiceDocument } from '@/lib/payroll/invoiceDocumentOcr';
import { invoiceLineItemSchema, invoiceUpdateSchema } from '@/lib/schemas/invoice.schema';
import { createSupabaseAdminClient, createSupabaseServerClient } from '@/lib/supabase/server';
import { type NextRequest, NextResponse } from 'next/server';

/**
 * GET /api/invoices/[id]
 * Get single invoice details
 */
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const supabase = await createSupabaseServerClient();
    const supabaseAdmin = createSupabaseAdminClient();

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { data: invoice, error } = await supabaseAdmin
      .from('invoices')
      .select(
        '*, employees!inner(id, user_id, first_name, last_name, department), invoice_line_items(*)'
      )
      .eq('id', id)
      .is('deleted_at', null)
      .single();

    if (error || !invoice) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    const role = await getActiveUserRole(user.id);
    if (!role) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const isAdmin = ['admin', 'super_admin'].includes(role ?? '');
    const employeeRecord = invoice.employees as unknown as { user_id: string } | null;

    if (!isAdmin && employeeRecord?.user_id !== user.id) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const resyncDraft = _request.nextUrl.searchParams.get('resyncDraft') === 'true';
    let data = invoice;

    if (resyncDraft && invoice.status === 'draft' && invoice.document_id) {
      const extraction = await extractAmountFromInvoiceDocument({
        adminClient: supabaseAdmin,
        documentId: invoice.document_id as string,
        employeeId: invoice.employee_id as string,
      });

      const updates: Record<string, string | number | null> = {};
      let resolvedNetAmount = Number(invoice.net_amount || 0);

      if (extraction.invoiceNumber) {
        updates.invoice_number = extraction.invoiceNumber;
      }

      if (typeof extraction.phpAmount === 'number' && extraction.phpAmount > 0) {
        resolvedNetAmount = extraction.phpAmount;
        updates.gross_amount = extraction.phpAmount;
        updates.net_amount = extraction.phpAmount;
        updates.source_currency = 'PHP';
      }

      if (typeof extraction.audAmount === 'number' && extraction.audAmount > 0) {
        updates.target_currency = 'AUD';
        updates.converted_amount = extraction.audAmount;
        updates.exchange_rate =
          resolvedNetAmount > 0
            ? Math.round((extraction.audAmount / resolvedNetAmount) * 1_000_000) / 1_000_000
            : null;
      } else if (updates.source_currency === 'PHP') {
        updates.target_currency = 'PHP';
        updates.exchange_rate = 1;
        updates.converted_amount = resolvedNetAmount;
      }

      if (Object.keys(updates).length > 0) {
        const { data: refreshedInvoice, error: refreshError } = await supabaseAdmin
          .from('invoices')
          .update(updates)
          .eq('id', id)
          .is('deleted_at', null)
          .select(
            '*, employees!inner(id, user_id, first_name, last_name, department), invoice_line_items(*)'
          )
          .single();

        if (!refreshError && refreshedInvoice) {
          data = refreshedInvoice;
        }
      }
    }

    return NextResponse.json({ data });
  } catch (error) {
    console.error('Unexpected error in GET /api/invoices/[id]:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * PATCH /api/invoices/[id]
 * Update invoice and optionally replace line items
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const supabase = await createSupabaseServerClient();
    const supabaseAdmin = createSupabaseAdminClient();

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json().catch(() => null);

    const parsed = invoiceUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid request body', details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const { data: existingInvoice, error: existingInvoiceError } = await supabaseAdmin
      .from('invoices')
      .select('id, status, employees!inner(user_id)')
      .eq('id', id)
      .is('deleted_at', null)
      .maybeSingle();

    if (existingInvoiceError || !existingInvoice) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    const role = await getActiveUserRole(user.id);
    if (!role) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const isAdmin = ['admin', 'super_admin'].includes(role);
    const employeeRecord = existingInvoice.employees as unknown as { user_id: string } | null;

    if (!isAdmin && employeeRecord?.user_id !== user.id) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    if (!isAdmin && existingInvoice.status !== 'draft') {
      return NextResponse.json({ error: 'Only draft invoices can be edited' }, { status: 409 });
    }

    if (!isAdmin && parsed.data.status !== undefined) {
      return NextResponse.json(
        { error: 'Employees cannot change invoice status directly' },
        { status: 403 }
      );
    }

    const updates: Record<string, string | number | null> = {};

    if (parsed.data.invoiceNumber !== undefined) updates.invoice_number = parsed.data.invoiceNumber;
    if (parsed.data.periodStart !== undefined) updates.period_start = parsed.data.periodStart;
    if (parsed.data.periodEnd !== undefined) updates.period_end = parsed.data.periodEnd;
    if (parsed.data.grossAmount !== undefined) updates.gross_amount = parsed.data.grossAmount;
    if (parsed.data.deductions !== undefined) updates.deductions = parsed.data.deductions;
    if (parsed.data.netAmount !== undefined) updates.net_amount = parsed.data.netAmount;
    if (parsed.data.sourceCurrency !== undefined)
      updates.source_currency = parsed.data.sourceCurrency;
    if (parsed.data.targetCurrency !== undefined)
      updates.target_currency = parsed.data.targetCurrency;
    if (parsed.data.exchangeRate !== undefined) updates.exchange_rate = parsed.data.exchangeRate;
    if (parsed.data.convertedAmount !== undefined)
      updates.converted_amount = parsed.data.convertedAmount;
    if (parsed.data.status !== undefined) updates.status = parsed.data.status;
    if (parsed.data.notes !== undefined) updates.notes = parsed.data.notes || null;

    if (Object.keys(updates).length > 0) {
      const { error: updateError } = await supabase
        .from('invoices')
        .update(updates)
        .eq('id', id)
        .is('deleted_at', null);

      if (updateError) {
        console.error('Error updating invoice:', updateError);
        return NextResponse.json({ error: 'Failed to update invoice' }, { status: 500 });
      }
    }

    if (Array.isArray(body.lineItems)) {
      const validation = (body.lineItems as Array<unknown>).map((item: unknown) =>
        invoiceLineItemSchema.safeParse(item)
      );
      const invalid = validation.find((result) => !result.success);

      if (invalid && !invalid.success) {
        return NextResponse.json(
          { error: 'Invalid line items payload', details: invalid.error.flatten() },
          { status: 400 }
        );
      }

      const { error: deleteError } = await supabase
        .from('invoice_line_items')
        .delete()
        .eq('invoice_id', id);

      if (deleteError) {
        console.error('Error replacing line items:', deleteError);
        return NextResponse.json({ error: 'Failed to update invoice line items' }, { status: 500 });
      }

      if (body.lineItems.length > 0) {
        const rows = validation.map((item) => {
          const line = item.success ? item.data : null;
          return {
            invoice_id: id,
            description: line?.description || '',
            quantity: line?.quantity || 1,
            unit_price: line?.unitPrice || 0,
            total: line?.total || 0,
          };
        });

        const { error: insertError } = await supabase.from('invoice_line_items').insert(rows);

        if (insertError) {
          console.error('Error inserting line items:', insertError);
          return NextResponse.json(
            { error: 'Failed to update invoice line items' },
            { status: 500 }
          );
        }
      }
    }

    const { data, error } = await supabase
      .from('invoices')
      .select('*, invoice_line_items(*)')
      .eq('id', id)
      .is('deleted_at', null)
      .single();

    if (error || !data) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    logActivity(supabase, {
      userId: user.id,
      action: 'update_invoice',
      tableName: 'invoices',
      recordId: id,
    });

    return NextResponse.json({ data });
  } catch (error) {
    console.error('Unexpected error in PATCH /api/invoices/[id]:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * DELETE /api/invoices/[id]
 * Soft-delete an employee-owned draft invoice.
 */
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const supabase = await createSupabaseServerClient();
    const supabaseAdmin = createSupabaseAdminClient();

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { data: invoice, error: invoiceError } = await supabaseAdmin
      .from('invoices')
      .select('id, status, employees!inner(user_id)')
      .eq('id', id)
      .is('deleted_at', null)
      .maybeSingle();

    if (invoiceError || !invoice) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    const employeeRecord = invoice.employees as unknown as { user_id: string } | null;
    if (employeeRecord?.user_id !== user.id) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    if (invoice.status === 'paid') {
      return NextResponse.json({ error: 'Paid invoices cannot be deleted' }, { status: 409 });
    }

    const { error: deleteError } = await supabaseAdmin
      .from('invoices')
      .update({ deleted_at: new Date().toISOString() })
      .eq('id', id)
      .is('deleted_at', null);

    if (deleteError) {
      console.error('Error deleting invoice:', deleteError);
      return NextResponse.json({ error: 'Failed to delete invoice' }, { status: 500 });
    }

    logActivity(supabaseAdmin, {
      userId: user.id,
      action: 'delete_invoice',
      tableName: 'invoices',
      recordId: id,
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Unexpected error in DELETE /api/invoices/[id]:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
