import { internalErrorResponse } from '@/lib/api/responses';
import { HttpError, withRoute } from '@/lib/api/route';
import { NextResponse } from 'next/server';
import {
  getDisplayName,
  getEmployeeProfilesByUserId,
  getTicketAuthedContext,
  isSuperAdminRole,
} from '../_lib';

interface TicketAssigneeOption {
  id: string;
  team: 'hr' | 'it';
  role: 'admin' | 'employee';
  name: string;
  email: string | null;
}

export const GET = withRoute(
  { name: 'GET /api/tickets/assignees', auth: getTicketAuthedContext },
  async ({ auth }) => {
    const { supabaseAdmin, role } = auth;

    if (!isSuperAdminRole(role)) {
      throw new HttpError(403, 'Forbidden');
    }

    const { data: adminUsers, error: adminUsersError } = await supabaseAdmin
      .from('users')
      .select('id, role')
      .eq('role', 'admin')
      .is('deleted_at', null);

    if (adminUsersError) {
      return internalErrorResponse(
        'GET /api/tickets/assignees',
        adminUsersError,
        'Failed to fetch assignees'
      );
    }

    const { data: itHandlers, error: itHandlersError } = await supabaseAdmin
      .from('ticket_handlers')
      .select('user_id, team')
      .eq('team', 'it')
      .eq('is_active', true);

    if (itHandlersError) {
      return internalErrorResponse(
        'GET /api/tickets/assignees',
        itHandlersError,
        'Failed to fetch assignees'
      );
    }

    const userIds = Array.from(
      new Set([
        ...(adminUsers || []).map((entry) => entry.id),
        ...(itHandlers || []).map((entry) => entry.user_id),
      ])
    );

    const profilesByUserId = await getEmployeeProfilesByUserId(supabaseAdmin, userIds).catch(
      () => new Map()
    );

    const hrOptions: Array<TicketAssigneeOption> = (adminUsers || []).map((entry) => {
      const profile = profilesByUserId.get(entry.id);
      return {
        id: entry.id,
        team: 'hr',
        role: 'admin',
        name: getDisplayName(profile),
        email: profile?.company_email || profile?.personal_email || null,
      };
    });

    const itOptions: Array<TicketAssigneeOption> = (itHandlers || []).map((entry) => {
      const profile = profilesByUserId.get(entry.user_id);
      return {
        id: entry.user_id,
        team: 'it',
        role: 'employee',
        name: getDisplayName(profile),
        email: profile?.company_email || profile?.personal_email || null,
      };
    });

    return NextResponse.json({
      data: [...hrOptions, ...itOptions].sort((left, right) => left.name.localeCompare(right.name)),
    });
  }
);
