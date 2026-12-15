import { internalErrorResponse } from '@/lib/api/responses';
import { HttpError, withRoute } from '@/lib/api/route';
import { logActivity } from '@/lib/audit';
import { createNotification, getUserDisplayName } from '@/lib/notifications/create-notification';
import { ticketUpdateSchema } from '@/lib/schemas/ticket.schema';
import { scheduleTicketDelivery } from '@/lib/telegram-community';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  TICKET_COLUMNS,
  type TicketRow,
  type TicketStatus,
  type TicketTeam,
  canAccessTicket,
  canWorkAssignedTicket,
  getDisplayName,
  getEmployeeProfilesByUserId,
  getTicketAuthedContext,
  getTicketWriteErrorMessage,
  isSuperAdminRole,
  validateTicketAssignee,
} from '../_lib';

/** Leaves room for the inline Telegram delivery `after()` task (20 s budget). */
export const maxDuration = 30;

const ticketParams = z.object({ id: z.string().uuid() });
const ticketNotFound = { status: 404, error: 'Ticket not found' };

export const GET = withRoute(
  {
    name: 'GET /api/tickets/[id]',
    auth: getTicketAuthedContext,
    params: ticketParams,
    invalidParams: ticketNotFound,
  },
  async ({ auth, params: { id } }) => {
    const { supabaseAdmin, user, role, isItHandler } = auth;

    const { data, error } = await supabaseAdmin
      .from('tickets')
      .select(TICKET_COLUMNS)
      .eq('id', id)
      .is('deleted_at', null)
      .maybeSingle();

    const ticket = data as unknown as TicketRow | null;

    if (error || !ticket) {
      throw new HttpError(404, 'Ticket not found');
    }

    if (!canAccessTicket(ticket, user.id, role, isItHandler)) {
      throw new HttpError(403, 'Forbidden');
    }

    const profilesByUserId = await getEmployeeProfilesByUserId(
      supabaseAdmin,
      [ticket.submitted_by, ticket.assigned_to, ticket.assigned_by].filter(
        (value): value is string => Boolean(value)
      )
    ).catch(() => new Map());

    return NextResponse.json({
      data: {
        ...ticket,
        submitted_by_name: getDisplayName(profilesByUserId.get(ticket.submitted_by)),
        assigned_to_name: ticket.assigned_to
          ? getDisplayName(profilesByUserId.get(ticket.assigned_to))
          : null,
        assigned_by_name: ticket.assigned_by
          ? getDisplayName(profilesByUserId.get(ticket.assigned_by))
          : null,
      },
    });
  }
);

export const PATCH = withRoute(
  {
    name: 'PATCH /api/tickets/[id]',
    auth: getTicketAuthedContext,
    params: ticketParams,
    invalidParams: ticketNotFound,
    body: ticketUpdateSchema,
  },
  async ({ auth, params: { id }, body }) => {
    const { supabaseAdmin, user, role, isItHandler } = auth;

    const { data: existingData, error: existingError } = await supabaseAdmin
      .from('tickets')
      .select(TICKET_COLUMNS)
      .eq('id', id)
      .is('deleted_at', null)
      .maybeSingle();

    const existingTicket = existingData as unknown as TicketRow | null;

    if (existingError || !existingTicket) {
      throw new HttpError(404, 'Ticket not found');
    }

    const canWorkTicket = canWorkAssignedTicket(existingTicket, user.id, role, isItHandler);

    if (!(isSuperAdminRole(role) || canWorkTicket)) {
      throw new HttpError(403, 'Forbidden');
    }

    if (!isSuperAdminRole(role)) {
      if (body.assignedTo !== undefined || body.team !== undefined || body.priority !== undefined) {
        return NextResponse.json(
          { error: 'Only super-admin can reassign or reclassify tickets' },
          { status: 403 }
        );
      }
    }

    const updates: Record<string, string | boolean | null> = {};
    const nextTeam = body.team ?? existingTicket.team;

    if (isSuperAdminRole(role)) {
      if (body.team !== undefined && body.team !== existingTicket.team) {
        updates.team = body.team;
        updates.assigned_to = null;
        updates.assigned_by = null;
        updates.status = body.status ?? 'triaged';
        updates.triaged_by = user.id;
        updates.triaged_at = new Date().toISOString();
      }

      if (body.assignedTo !== undefined) {
        if (body.assignedTo) {
          const assigneeValidation = await validateTicketAssignee(
            supabaseAdmin,
            body.assignedTo,
            nextTeam
          );

          if (!assigneeValidation.ok) {
            return NextResponse.json(
              { error: assigneeValidation.error },
              { status: assigneeValidation.status }
            );
          }
        }

        updates.assigned_to = body.assignedTo || null;
        updates.assigned_by = body.assignedTo ? user.id : null;
        updates.status = body.assignedTo ? (body.status ?? 'assigned') : (body.status ?? 'triaged');
        updates.triaged_by = user.id;
        updates.triaged_at = new Date().toISOString();
      }

      if (body.priority !== undefined) {
        updates.priority = body.priority;
      }
    }

    if (body.status !== undefined && updates.status === undefined) {
      updates.status = body.status;
    }

    if (body.resolutionSummary !== undefined) {
      updates.resolution_summary = body.resolutionSummary || null;
    }

    const effectiveStatus = (updates.status as TicketStatus | undefined) ?? existingTicket.status;
    if (effectiveStatus === 'resolved' || effectiveStatus === 'closed') {
      updates.resolved_at = new Date().toISOString();
    } else if (body.status !== undefined) {
      updates.resolved_at = null;
    }

    // Sharing is consented per resolution: the Telegram outbox trigger reads this flag only on the
    // transition into `resolved`, so it is reset on every new resolution.
    const isResolvingNow = effectiveStatus === 'resolved' && existingTicket.status !== 'resolved';
    const effectiveTeam = (updates.team as TicketTeam | undefined) ?? existingTicket.team;
    const effectiveSummary =
      body.resolutionSummary !== undefined
        ? body.resolutionSummary
        : existingTicket.resolution_summary;

    if (body.shareResolutionInTelegram) {
      if (!isResolvingNow || effectiveTeam !== 'it') {
        return NextResponse.json(
          {
            error:
              'A resolution summary can only be shared to Telegram when resolving an IT ticket',
          },
          { status: 400 }
        );
      }

      if (!effectiveSummary?.trim()) {
        return NextResponse.json(
          { error: 'Add a resolution summary before sharing it to Telegram' },
          { status: 400 }
        );
      }
    }

    if (isResolvingNow) {
      updates.share_resolution_in_telegram = body.shareResolutionInTelegram === true;
    }

    const { data, error } = await supabaseAdmin
      .from('tickets')
      .update(updates)
      .eq('id', id)
      .is('deleted_at', null)
      .select(TICKET_COLUMNS)
      .single();

    if (error || !data) {
      return internalErrorResponse(
        'PATCH /api/tickets/[id]',
        error,
        getTicketWriteErrorMessage(error)
      );
    }

    const ticket = data as unknown as TicketRow;
    const actorName = await getUserDisplayName(user.id);

    if (ticket.assigned_to && ticket.assigned_to !== existingTicket.assigned_to) {
      createNotification({
        userId: ticket.assigned_to,
        type: 'system',
        title: 'Support ticket assigned to you',
        message: `${actorName} assigned you the ${ticket.team.toUpperCase()} ticket "${ticket.title}"`,
        link: ticket.team === 'hr' ? '/admin/tickets' : '/tickets',
        metadata: { ticketId: ticket.id, team: ticket.team },
      });
    }

    if (ticket.submitted_by !== user.id && body.status !== undefined) {
      createNotification({
        userId: ticket.submitted_by,
        type: 'system',
        title: 'Your ticket was updated',
        message: `${actorName} updated "${ticket.title}" to ${ticket.status.replace(/_/g, ' ')}`,
        link: '/tickets',
        metadata: { ticketId: ticket.id, status: ticket.status },
      });
    }

    logActivity(supabaseAdmin, {
      userId: user.id,
      action: 'update_ticket',
      tableName: 'tickets',
      recordId: ticket.id,
      metadata: {
        team: ticket.team,
        status: ticket.status,
        assignedTo: ticket.assigned_to,
        ...(isResolvingNow
          ? { sharedResolutionInTelegram: updates.share_resolution_in_telegram === true }
          : {}),
      },
    });

    scheduleTicketDelivery(ticket.id, user.id);

    const profilesByUserId = await getEmployeeProfilesByUserId(
      supabaseAdmin,
      [ticket.submitted_by, ticket.assigned_to, ticket.assigned_by].filter(
        (value): value is string => Boolean(value)
      )
    ).catch(() => new Map());

    return NextResponse.json({
      data: {
        ...ticket,
        submitted_by_name: getDisplayName(profilesByUserId.get(ticket.submitted_by)),
        assigned_to_name: ticket.assigned_to
          ? getDisplayName(profilesByUserId.get(ticket.assigned_to))
          : null,
        assigned_by_name: ticket.assigned_by
          ? getDisplayName(profilesByUserId.get(ticket.assigned_by))
          : null,
      },
    });
  }
);
