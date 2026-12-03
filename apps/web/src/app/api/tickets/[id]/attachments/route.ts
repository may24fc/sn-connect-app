import { internalErrorResponse } from '@/lib/api/responses';
import { HttpError, withRoute } from '@/lib/api/route';
import { logActivity } from '@/lib/audit';
import { resolveStagedFormData } from '@/lib/storage/upload-staging.server';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  canAccessTicket,
  getTicketAttachmentViewUrl,
  getTicketAuthedContext,
  getTicketWriteErrorMessage,
  loadTicketAccess,
  TICKET_ATTACHMENT_COLUMNS,
} from '../../_lib';

const ticketParams = z.object({ id: z.string().uuid() });
const ticketNotFound = { status: 404, error: 'Ticket not found' };

interface TicketAttachmentRow {
  id: string;
  ticket_id: string;
  uploaded_by: string;
  file_name: string;
  file_size: number;
  mime_type: string;
  created_at: string;
}

const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
]);

const MAX_SIZE = 10 * 1024 * 1024;

export const GET = withRoute(
  {
    name: 'GET /api/tickets/[id]/attachments',
    auth: getTicketAuthedContext,
    params: ticketParams,
    invalidParams: ticketNotFound,
  },
  async ({ auth, params: { id } }) => {
    const ticket = await loadTicketAccess(id, auth);

    if (!ticket) {
      throw new HttpError(404, 'Ticket not found');
    }

    const { user, role, isItHandler, supabaseAdmin } = auth;

    if (!canAccessTicket(ticket, user.id, role, isItHandler)) {
      throw new HttpError(403, 'Forbidden');
    }

    const { data, error } = await supabaseAdmin
      .from('ticket_attachments')
      .select(TICKET_ATTACHMENT_COLUMNS)
      .eq('ticket_id', id)
      .order('created_at', { ascending: false });

    if (error) {
      return internalErrorResponse(
        'GET /api/tickets/[id]/attachments',
        error,
        'Failed to fetch ticket attachments'
      );
    }

    const attachments = (data || []) as Array<TicketAttachmentRow>;

    return NextResponse.json({
      data: attachments.map((attachment) => {
        const viewUrl = getTicketAttachmentViewUrl(id, attachment.id);
        // `signed_url` aliases the stable link so tabs still running the pre-2026-12-02 bundle
        // (which only renders `signed_url`) keep a working "View attachment" link.
        return { ...attachment, view_url: viewUrl, signed_url: viewUrl };
      }),
    });
  }
);

export const POST = withRoute(
  {
    name: 'POST /api/tickets/[id]/attachments',
    auth: getTicketAuthedContext,
    params: ticketParams,
    invalidParams: ticketNotFound,
  },
  async ({ request, auth, params: { id } }) => {
    const { user, role, isItHandler, supabaseAdmin } = auth;
    const ticket = await loadTicketAccess(id, auth);

    if (!ticket) {
      throw new HttpError(404, 'Ticket not found');
    }

    if (!canAccessTicket(ticket, user.id, role, isItHandler)) {
      throw new HttpError(403, 'Forbidden');
    }

    const formData = await resolveStagedFormData(await request.formData());
    const file = formData.get('file');

    if (!(file instanceof File)) {
      return NextResponse.json({ error: 'A file is required' }, { status: 400 });
    }

    if (!ALLOWED_MIME_TYPES.has(file.type)) {
      return NextResponse.json({ error: 'Unsupported file type' }, { status: 400 });
    }

    if (file.size > MAX_SIZE) {
      return NextResponse.json({ error: 'File exceeds 10MB size limit' }, { status: 400 });
    }

    const sanitizedFileName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const filePath = `${id}/${crypto.randomUUID()}-${sanitizedFileName}`;

    const { error: uploadError } = await supabaseAdmin.storage
      .from('ticket-attachments')
      .upload(filePath, file, {
        contentType: file.type,
        upsert: false,
      });

    if (uploadError) {
      return internalErrorResponse(
        'POST /api/tickets/[id]/attachments',
        uploadError,
        'Failed to upload ticket attachment'
      );
    }

    const { data, error } = await supabaseAdmin
      .from('ticket_attachments')
      .insert({
        ticket_id: id,
        uploaded_by: user.id,
        file_name: file.name,
        file_path: filePath,
        file_size: file.size,
        mime_type: file.type,
      })
      .select(TICKET_ATTACHMENT_COLUMNS)
      .single();

    if (error || !data) {
      await supabaseAdmin.storage.from('ticket-attachments').remove([filePath]);
      return internalErrorResponse(
        'POST /api/tickets/[id]/attachments',
        error,
        getTicketWriteErrorMessage(error)
      );
    }

    await supabaseAdmin
      .from('tickets')
      .update({ has_attachments: true })
      .eq('id', id)
      .is('deleted_at', null);

    logActivity(supabaseAdmin, {
      userId: user.id,
      action: 'create_ticket_attachment',
      tableName: 'ticket_attachments',
      recordId: data.id,
      metadata: {
        ticketId: id,
        fileName: data.file_name,
        mimeType: data.mime_type,
      },
    });

    const attachment = data as TicketAttachmentRow;

    return NextResponse.json(
      { data: { ...attachment, view_url: getTicketAttachmentViewUrl(id, attachment.id) } },
      { status: 201 }
    );
  }
);
