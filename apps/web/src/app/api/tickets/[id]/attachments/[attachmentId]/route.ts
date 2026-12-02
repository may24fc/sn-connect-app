import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { canAccessTicket, getTicketAuthedContext, loadTicketAccess } from '../../../_lib';

interface RouteContext {
  params: Promise<{ id: string; attachmentId: string }>;
}

const paramsSchema = z.object({
  id: z.string().uuid(),
  attachmentId: z.string().uuid(),
});

const SIGNED_URL_TTL_SECONDS = 60;

/**
 * Re-checks ticket access on every open and redirects to a short-lived signed
 * URL, so links in an open dialog or a reopened tab never point at an expired
 * Storage token.
 */
export async function GET(_: NextRequest, context: RouteContext) {
  try {
    const parsed = paramsSchema.safeParse(await context.params);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Attachment not found' }, { status: 404 });
    }
    const { id, attachmentId } = parsed.data;

    const auth = await getTicketAuthedContext();
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const { user, role, isItHandler, supabaseAdmin } = auth.context;
    const ticket = await loadTicketAccess(id, auth.context);
    if (!ticket) {
      return NextResponse.json({ error: 'Ticket not found' }, { status: 404 });
    }
    if (!canAccessTicket(ticket, user.id, role, isItHandler)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const { data: attachment, error } = await supabaseAdmin
      .from('ticket_attachments')
      .select('file_path')
      .eq('id', attachmentId)
      .eq('ticket_id', id)
      .maybeSingle();

    if (error || !attachment) {
      return NextResponse.json({ error: 'Attachment not found' }, { status: 404 });
    }

    const { data: signedData, error: signedError } = await supabaseAdmin.storage
      .from('ticket-attachments')
      .createSignedUrl(attachment.file_path, SIGNED_URL_TTL_SECONDS);

    if (signedError || !signedData?.signedUrl) {
      return NextResponse.json({ error: 'Attachment is unavailable' }, { status: 502 });
    }

    const response = NextResponse.redirect(signedData.signedUrl, 302);
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  } catch (error) {
    console.error('Unexpected error in GET /api/tickets/[id]/attachments/[attachmentId]:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
