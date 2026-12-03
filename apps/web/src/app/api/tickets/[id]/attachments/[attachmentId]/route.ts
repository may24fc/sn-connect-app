import { HttpError, withRoute } from '@/lib/api/route';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { canAccessTicket, getTicketAuthedContext, loadTicketAccess } from '../../../_lib';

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
export const GET = withRoute(
  {
    name: 'GET /api/tickets/[id]/attachments/[attachmentId]',
    auth: getTicketAuthedContext,
    params: paramsSchema,
    invalidParams: { status: 404, error: 'Attachment not found' },
  },
  async ({ auth, params: { id, attachmentId } }) => {
    const { user, role, isItHandler, supabaseAdmin } = auth;
    const ticket = await loadTicketAccess(id, auth);
    if (!ticket) {
      throw new HttpError(404, 'Ticket not found');
    }
    if (!canAccessTicket(ticket, user.id, role, isItHandler)) {
      throw new HttpError(403, 'Forbidden');
    }

    const { data: attachment, error } = await supabaseAdmin
      .from('ticket_attachments')
      .select('file_path')
      .eq('id', attachmentId)
      .eq('ticket_id', id)
      .maybeSingle();

    if (error || !attachment) {
      throw new HttpError(404, 'Attachment not found');
    }

    const { data: signedData, error: signedError } = await supabaseAdmin.storage
      .from('ticket-attachments')
      .createSignedUrl(attachment.file_path, SIGNED_URL_TTL_SECONDS);

    if (signedError || !signedData?.signedUrl) {
      throw new HttpError(502, 'Attachment is unavailable');
    }

    const response = NextResponse.redirect(signedData.signedUrl, 302);
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  }
);
