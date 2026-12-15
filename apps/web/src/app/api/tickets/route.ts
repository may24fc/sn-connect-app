import { parsePagination } from '@/lib/api/pagination';
import { buildIlikeAnyFilter } from '@/lib/api/postgrest-filter';
import { internalErrorResponse } from '@/lib/api/responses';
import { HttpError, withRoute } from '@/lib/api/route';
import { logActivity } from '@/lib/audit';
import {
  createNotification,
  getUserDisplayName,
  getUserIdsByRoles,
} from '@/lib/notifications/create-notification';
import {
  ticketCreateSchema,
  ticketPrioritySchema,
  ticketStatusSchema,
  ticketTeamSchema,
} from '@/lib/schemas/ticket.schema';
import { scheduleTicketDelivery } from '@/lib/telegram-community';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  TICKET_COLUMNS,
  type TicketRow,
  getDisplayName,
  getEmployeeProfilesByUserId,
  getTicketAuthedContext,
  getTicketWriteErrorMessage,
  getUserAvatarsByUserId,
  isAdminRole,
  isSuperAdminRole,
} from './_lib';

/** Leaves room for the inline Telegram delivery `after()` task (20 s budget). */
export const maxDuration = 30;

/** Treats `?team=` (empty) as "no filter", as the route always has. */
const optionalFilter = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((value) => (value === '' ? undefined : value), schema.optional());

const listQuerySchema = z.object({
  search: z.string().trim().max(200).optional(),
  team: optionalFilter(ticketTeamSchema),
  status: optionalFilter(ticketStatusSchema),
  priority: optionalFilter(ticketPrioritySchema),
  scope: optionalFilter(z.enum(['submitter', 'assigned', 'triage'])),
});

export const GET = withRoute(
  { name: 'GET /api/tickets', auth: getTicketAuthedContext, query: listQuerySchema },
  async ({ request, auth, query: filters }) => {
    const { supabaseAdmin, user, role, isItHandler } = auth;
    const search = filters.search ?? '';
    const team = filters.team ?? '';
    const status = filters.status ?? '';
    const priority = filters.priority ?? '';
    const scope = filters.scope ?? (isSuperAdminRole(role) ? 'triage' : 'submitter');
    const pagination = parsePagination(request.nextUrl.searchParams, 20);
    if (!pagination) throw new HttpError(400, 'Invalid pagination');
    const { page, pageSize } = pagination;

    let query = supabaseAdmin
      .from('tickets')
      .select(TICKET_COLUMNS, { count: 'exact' })
      .is('deleted_at', null)
      .order('created_at', { ascending: false });

    if (search) {
      query = query.or(buildIlikeAnyFilter(['title', 'description'], search));
    }

    if (team) {
      query = query.eq('team', team);
    }

    if (status) {
      query = query.eq('status', status);
    }

    if (priority) {
      query = query.eq('priority', priority);
    }

    if (scope === 'triage') {
      if (!isSuperAdminRole(role)) {
        throw new HttpError(403, 'Forbidden');
      }
    } else if (scope === 'assigned') {
      query = query.eq('assigned_to', user.id);

      if (isAdminRole(role)) {
        query = query.eq('team', 'hr');
      } else if (isItHandler) {
        query = query.eq('team', 'it');
      } else if (!isSuperAdminRole(role)) {
        throw new HttpError(403, 'Forbidden');
      }
    } else {
      query = query.eq('submitted_by', user.id);
    }

    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;
    query = query.range(from, to);

    const { data, error, count } = await query;

    /**
     * Status counts across the whole scoped queue. The dashboard cards used to
     * count the current page, which undercounted as soon as the queue grew past
     * one page. The `status` filter is deliberately excluded so the breakdown
     * stays stable while the user filters by status.
     */
    const countScoped = async (statusFilter?: string): Promise<number> => {
      let countQuery = supabaseAdmin
        .from('tickets')
        .select('id', { count: 'exact', head: true })
        .is('deleted_at', null);

      if (search) {
        countQuery = countQuery.or(buildIlikeAnyFilter(['title', 'description'], search));
      }
      if (team) countQuery = countQuery.eq('team', team);
      if (priority) countQuery = countQuery.eq('priority', priority);
      if (statusFilter) countQuery = countQuery.eq('status', statusFilter);

      if (scope === 'assigned') {
        countQuery = countQuery.eq('assigned_to', user.id);
        if (isAdminRole(role)) {
          countQuery = countQuery.eq('team', 'hr');
        } else if (isItHandler) {
          countQuery = countQuery.eq('team', 'it');
        }
      } else if (scope !== 'triage') {
        countQuery = countQuery.eq('submitted_by', user.id);
      }

      const { count: matched } = await countQuery;
      return matched ?? 0;
    };

    const [
      statsTotal,
      newCount,
      triagedCount,
      assignedCount,
      inProgressCount,
      waitingCount,
      resolvedCount,
      closedCount,
    ] = await Promise.all([
      countScoped(),
      countScoped('new'),
      countScoped('triaged'),
      countScoped('assigned'),
      countScoped('in_progress'),
      countScoped('waiting_on_user'),
      countScoped('resolved'),
      countScoped('closed'),
    ]);

    if (error) {
      return internalErrorResponse('GET /api/tickets', error, 'Failed to fetch tickets');
    }

    const tickets = (data || []) as unknown as Array<TicketRow>;
    const userIds = Array.from(
      new Set(
        tickets
          .flatMap((ticket) => [ticket.submitted_by, ticket.assigned_to, ticket.assigned_by])
          .filter((value): value is string => Boolean(value))
      )
    );

    const [profilesByUserId, avatarsByUserId] = await Promise.all([
      getEmployeeProfilesByUserId(supabaseAdmin, userIds).catch(() => new Map()),
      getUserAvatarsByUserId(supabaseAdmin, userIds).catch(() => new Map<string, string>()),
    ]);

    return NextResponse.json({
      data: tickets.map((ticket) => ({
        ...ticket,
        submitted_by_name: getDisplayName(profilesByUserId.get(ticket.submitted_by)),
        submitted_by_avatar_url: avatarsByUserId.get(ticket.submitted_by) ?? null,
        assigned_to_name: ticket.assigned_to
          ? getDisplayName(profilesByUserId.get(ticket.assigned_to))
          : null,
        assigned_to_avatar_url: ticket.assigned_to
          ? (avatarsByUserId.get(ticket.assigned_to) ?? null)
          : null,
        assigned_by_name: ticket.assigned_by
          ? getDisplayName(profilesByUserId.get(ticket.assigned_by))
          : null,
      })),
      pagination: {
        page,
        pageSize,
        total: count || 0,
        totalPages: Math.ceil((count || 0) / pageSize),
      },
      stats: {
        total: statsTotal,
        new: newCount,
        triaged: triagedCount,
        assigned: assignedCount,
        in_progress: inProgressCount,
        waiting_on_user: waitingCount,
        resolved: resolvedCount,
        closed: closedCount,
      },
    });
  }
);

export const POST = withRoute(
  { name: 'POST /api/tickets', auth: getTicketAuthedContext, body: ticketCreateSchema },
  async ({ auth, body }) => {
    const { supabaseAdmin, user } = auth;

    const { data, error } = await supabaseAdmin
      .from('tickets')
      .insert({
        title: body.title,
        description: body.description,
        team: body.team,
        category: body.category,
        feature_area: body.featureArea ?? null,
        priority: body.priority,
        status: 'new',
        steps_to_reproduce: body.stepsToReproduce ?? null,
        expected_behavior: body.expectedBehavior ?? null,
        submitted_by: user.id,
        created_by: user.id,
      })
      .select(TICKET_COLUMNS)
      .single();

    if (error || !data) {
      return internalErrorResponse('POST /api/tickets', error, getTicketWriteErrorMessage(error));
    }

    const submitterName = await getUserDisplayName(user.id);
    const superAdminIds = await getUserIdsByRoles(['super_admin']);

    for (const superAdminId of superAdminIds) {
      createNotification({
        userId: superAdminId,
        type: 'system',
        title: 'New support ticket submitted',
        message: `${submitterName} submitted a ${body.team.toUpperCase()} ticket: "${body.title}"`,
        link: '/super-admin/tickets',
        metadata: { ticketId: data.id, team: body.team },
      });
    }

    logActivity(supabaseAdmin, {
      userId: user.id,
      action: 'create_ticket',
      tableName: 'tickets',
      recordId: data.id,
      metadata: {
        team: data.team,
        category: data.category,
        featureArea: data.feature_area,
        priority: data.priority,
        title: data.title,
        hasAttachments: data.has_attachments,
      },
    });

    scheduleTicketDelivery(data.id, user.id);

    return NextResponse.json({ data }, { status: 201 });
  }
);
