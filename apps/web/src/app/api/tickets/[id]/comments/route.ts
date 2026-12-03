import { internalErrorResponse } from '@/lib/api/responses';
import { HttpError, withRoute } from '@/lib/api/route';
import { logActivity } from '@/lib/audit';
import { createNotification, getUserDisplayName } from '@/lib/notifications/create-notification';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  canAccessTicket,
  getDisplayName,
  getEmployeeProfilesByUserId,
  getUserAvatarsByUserId,
  getTicketAuthedContext,
  TICKET_COMMENT_COLUMNS,
  type TicketAuthedContext,
  type TicketAccessRow,
} from '../../_lib';

const ticketParams = z.object({ id: z.string().uuid() });
const ticketNotFound = { status: 404, error: 'Ticket not found' };

interface TicketCommentRow {
  id: string;
  ticket_id: string;
  user_id: string;
  content: string;
  created_at: string;
}

interface TicketParticipantRow extends TicketAccessRow {
  id: string;
  title: string;
}

const createCommentSchema = z.object({
  content: z.string().trim().min(1, 'Reply is required').max(5000),
});

async function loadTicket(
  ticketId: string,
  auth: TicketAuthedContext
): Promise<TicketParticipantRow | null> {
  const { data, error } = await auth.supabaseAdmin
    .from('tickets')
    .select('id, title, submitted_by, assigned_to, team')
    .eq('id', ticketId)
    .is('deleted_at', null)
    .maybeSingle();

  if (error || !data) {
    return null;
  }

  return data as TicketParticipantRow;
}

export const GET = withRoute(
  {
    name: 'GET /api/tickets/[id]/comments',
    auth: getTicketAuthedContext,
    params: ticketParams,
    invalidParams: ticketNotFound,
  },
  async ({ auth, params: { id } }) => {
    const { user, role, isItHandler, supabaseAdmin } = auth;
    const ticket = await loadTicket(id, auth);

    if (!ticket) {
      throw new HttpError(404, 'Ticket not found');
    }

    if (!canAccessTicket(ticket, user.id, role, isItHandler)) {
      throw new HttpError(403, 'Forbidden');
    }

    const { data, error } = await supabaseAdmin
      .from('ticket_comments')
      .select(TICKET_COMMENT_COLUMNS)
      .eq('ticket_id', id)
      .order('created_at', { ascending: true });

    if (error) {
      return internalErrorResponse(
        'GET /api/tickets/[id]/comments',
        error,
        'Failed to fetch ticket replies'
      );
    }

    const comments = (data || []) as Array<TicketCommentRow>;
    const commenterIds = Array.from(new Set(comments.map((comment) => comment.user_id)));
    const [profilesByUserId, avatarsByUserId] = await Promise.all([
      getEmployeeProfilesByUserId(supabaseAdmin, commenterIds).catch(() => new Map()),
      getUserAvatarsByUserId(supabaseAdmin, commenterIds).catch(() => new Map<string, string>()),
    ]);

    return NextResponse.json({
      data: comments.map((comment) => ({
        ...comment,
        user_name: getDisplayName(profilesByUserId.get(comment.user_id)),
        user_avatar_url: avatarsByUserId.get(comment.user_id) ?? null,
      })),
    });
  }
);

export const POST = withRoute(
  {
    name: 'POST /api/tickets/[id]/comments',
    auth: getTicketAuthedContext,
    params: ticketParams,
    invalidParams: ticketNotFound,
    body: createCommentSchema,
  },
  async ({ auth, params: { id }, body }) => {
    const { user, role, isItHandler, supabaseAdmin } = auth;
    const ticket = await loadTicket(id, auth);

    if (!ticket) {
      throw new HttpError(404, 'Ticket not found');
    }

    if (!canAccessTicket(ticket, user.id, role, isItHandler)) {
      throw new HttpError(403, 'Forbidden');
    }

    const { data, error } = await supabaseAdmin
      .from('ticket_comments')
      .insert({
        ticket_id: id,
        user_id: user.id,
        content: body.content,
      })
      .select(TICKET_COMMENT_COLUMNS)
      .single();

    if (error || !data) {
      return internalErrorResponse(
        'POST /api/tickets/[id]/comments',
        error,
        'Failed to create ticket reply'
      );
    }

    const actorName = await getUserDisplayName(user.id);
    const recipients = Array.from(
      new Set(
        [ticket.submitted_by, ticket.assigned_to].filter((value): value is string => Boolean(value))
      )
    ).filter((recipientId) => recipientId !== user.id);

    for (const recipientId of recipients) {
      createNotification({
        userId: recipientId,
        type: 'system',
        title: 'New ticket reply',
        message: `${actorName} replied on "${ticket.title}"`,
        link:
          recipientId === ticket.submitted_by
            ? '/tickets'
            : ticket.team === 'hr'
              ? '/admin/tickets'
              : '/tickets',
        metadata: { ticketId: ticket.id, commentId: data.id },
      });
    }

    logActivity(supabaseAdmin, {
      userId: user.id,
      action: 'create_ticket_comment',
      tableName: 'ticket_comments',
      recordId: data.id,
      metadata: {
        ticketId: ticket.id,
      },
    });

    const comment = data as TicketCommentRow;
    const actorAvatars = await getUserAvatarsByUserId(supabaseAdmin, [user.id]).catch(
      () => new Map<string, string>()
    );
    return NextResponse.json(
      {
        data: {
          ...comment,
          user_name: actorName,
          user_avatar_url: actorAvatars.get(user.id) ?? null,
        },
      },
      { status: 201 }
    );
  }
);
