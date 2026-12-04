import { getActiveUserRole } from '@/lib/auth/active-role';
import { logActivity } from '@/lib/audit';
import { createSupabaseAdminClient, createSupabaseServerClient } from '@/lib/supabase/server';
import type { Employee } from '@hr-portal/database';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { resolveDepartmentById, resolveDivisionById } from '@/app/api/users/_organization';
import { validatePersonAssignment } from '@/lib/people/assignment-validation';
import { UNASSIGNED_DEPARTMENT, normalizeDepartmentName } from '@/lib/people/directory-people';
import { PREFERRED_NAME_MAX_LENGTH, buildPreferredDisplayName } from '@/lib/user-display';
import { LINKED_DEPARTMENT_EMBED, withResolvedIdentity } from '../_identity';

const employeePatchSchema = z.object({
  first_name: z.string().trim().min(1).max(120).nullable().optional(),
  last_name: z.string().trim().min(1).max(120).nullable().optional(),
  preferred_name: z
    .string()
    .trim()
    .max(PREFERRED_NAME_MAX_LENGTH)
    .nullable()
    .optional()
    .transform((value) => (value === '' ? null : value)),
  departmentId: z.string().uuid().nullable().optional(),
  divisionId: z.string().uuid().nullable().optional(),
  department: z.string().max(150).optional(),
  division: z.string().max(150).nullable().optional(),
  position: z.string().max(150).optional(),
  date_hired: z.union([z.string().date(), z.null()]).optional(),
  employment_type: z.string().max(50).optional(),
  immediate_head: z.string().uuid().nullable().optional(),
});

/**
 * GET /api/employees/[id]
 * Get single employee details
 * Permissions: Employees can view their own, managers can view their reports, admins can view all
 */
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const supabase = await createSupabaseServerClient();

    // Verify authentication
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Fetch employee with user data and manager info
    // Explicitly specify foreign key relationships to avoid ambiguity
    const { data, error } = await supabase
      .from('employees')
      .select(
        `*, users!employees_user_id_fkey(*, ${LINKED_DEPARTMENT_EMBED}), manager:users!employees_immediate_head_fkey(*)`
      )
      .eq('id', id)
      .is('deleted_at', null)
      .single();

    if (error || !data) {
      return NextResponse.json({ error: 'Employee not found' }, { status: 404 });
    }

    // Authorization: non-admin users can only view their own record or their reports
    const role = await getActiveUserRole(user.id);
    if (!role) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const isAdmin = ['admin', 'super_admin'].includes(role ?? '');

    if (!isAdmin) {
      const employeeUserId = (data as { user_id?: string }).user_id;
      const isOwnRecord = employeeUserId === user.id;
      const isManager = (data as { immediate_head?: string }).immediate_head === user.id;

      if (!isOwnRecord && !isManager) {
        return NextResponse.json({ error: 'Employee not found' }, { status: 404 });
      }
    }

    // The termination comment is HR-sensitive: only admins / super admins may read it, not the
    // employee or their manager.
    const canReadTerminationReason = role === 'admin' || role === 'super_admin';
    const visibleData = canReadTerminationReason ? data : { ...data, termination_reason: null };

    return NextResponse.json({ data: withResolvedIdentity(visibleData) });
  } catch (error) {
    console.error('Unexpected error in GET /api/employees/[id]:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * PATCH /api/employees/[id]
 * Update employee
 * Permissions: Employees can update their own basic info, admins can update all fields
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const supabase = await createSupabaseServerClient();

    // Verify authentication
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Parse request body
    const rawBody = await request.json().catch(() => null);
    const parsedBody = employeePatchSchema.safeParse(rawBody);

    if (!parsedBody.success) {
      return NextResponse.json(
        { error: 'Validation failed', details: parsedBody.error.flatten() },
        { status: 400 }
      );
    }

    const body = parsedBody.data;

    // Admin-only fields require role check
    const adminOnlyFields = [
      'first_name',
      'last_name',
      'department',
      'departmentId',
      'division',
      'divisionId',
      'position',
      'employment_type',
      'immediate_head',
      'date_hired',
    ];
    const hasAdminFields = adminOnlyFields.some((field) => field in body);
    const changesPreferredName = typeof body.preferred_name !== 'undefined';

    let isAdmin = false;
    if (hasAdminFields || changesPreferredName) {
      const { data: userData, error: userError } = await supabase
        .from('users')
        .select('role')
        .eq('id', user.id)
        .is('deleted_at', null)
        .single();

      if (userError || !userData) {
        return NextResponse.json({ error: 'User not found' }, { status: 404 });
      }

      isAdmin = userData.role === 'super_admin' || userData.role === 'admin';
    }

    if (hasAdminFields && !isAdmin) {
      return NextResponse.json({ error: 'Forbidden: admin privileges required' }, { status: 403 });
    }

    const adminClient = createSupabaseAdminClient();

    // A preferred name is self-service: the employee may set their own; admins may set anyone's.
    if (changesPreferredName && !isAdmin) {
      const { data: target } = await adminClient
        .from('employees')
        .select('user_id')
        .eq('id', id)
        .is('deleted_at', null)
        .maybeSingle();

      if (!target || target.user_id !== user.id) {
        return NextResponse.json({ error: 'Employee not found' }, { status: 404 });
      }
    }

    const updates: Omit<Partial<Employee>, 'date_hired' | 'immediate_head'> & {
      division?: string | null;
      date_hired?: string | null;
      immediate_head?: string | null;
    } = {};

    if (typeof body.first_name !== 'undefined') {
      updates.first_name = body.first_name as Employee['first_name'];
    }

    if (typeof body.last_name !== 'undefined') {
      updates.last_name = body.last_name as Employee['last_name'];
    }

    if (changesPreferredName) {
      updates.preferred_name = body.preferred_name ?? null;
    }

    if (typeof body.position !== 'undefined') {
      updates.position = body.position as Employee['position'];
    }

    if (typeof body.date_hired !== 'undefined') {
      updates.date_hired = body.date_hired as Employee['date_hired'];
    }

    if (typeof body.employment_type !== 'undefined') {
      updates.employment_type = body.employment_type as Employee['employment_type'];
    }

    if (typeof body.immediate_head !== 'undefined') {
      if (body.immediate_head) {
        const { data: subject } = await adminClient
          .from('employees')
          .select('user_id')
          .eq('id', id)
          .is('deleted_at', null)
          .maybeSingle();
        const managerCheck = await validatePersonAssignment(adminClient, body.immediate_head, {
          label: 'Manager',
          subjectUserId: subject?.user_id ?? null,
        });
        if (!managerCheck.ok) {
          return NextResponse.json({ error: managerCheck.error }, { status: managerCheck.status });
        }
      }
      updates.immediate_head = body.immediate_head as Employee['immediate_head'];
    }

    let resolvedDepartmentId: string | null | undefined;
    let resolvedDivisionId: string | null | undefined;

    if (typeof body.departmentId !== 'undefined') {
      if (body.departmentId) {
        const resolvedDepartment = await resolveDepartmentById(adminClient, body.departmentId);
        updates.department = resolvedDepartment.name;
        resolvedDepartmentId = resolvedDepartment.id;
      } else {
        updates.department = normalizeDepartmentName(body.department) ?? UNASSIGNED_DEPARTMENT;
        resolvedDepartmentId = null;
      }
    } else if (typeof body.department !== 'undefined') {
      updates.department = body.department;
    }

    if (typeof body.divisionId !== 'undefined') {
      if (body.divisionId) {
        const resolvedDivision = await resolveDivisionById(adminClient, body.divisionId);
        updates.division = resolvedDivision.name;
        resolvedDivisionId = resolvedDivision.id;
      } else {
        updates.division = null;
        resolvedDivisionId = null;
      }
    } else if (typeof body.division !== 'undefined') {
      updates.division = body.division;
    }

    // Snapshot so a failed users sync below can undo the employees write.
    const updateKeys = Object.keys(updates);
    const { data: previousRow } = await adminClient
      .from('employees')
      .select(updateKeys.length > 0 ? updateKeys.join(',') : 'id')
      .eq('id', id)
      .is('deleted_at', null)
      .maybeSingle();

    // Update employee (use admin client to bypass RLS)
    const { data, error } = await adminClient
      .from('employees')
      .update(updates)
      .eq('id', id)
      .is('deleted_at', null)
      .select()
      .single();

    if (error) {
      console.error('Error updating employee:', error);
      return NextResponse.json({ error: 'Failed to update employee' }, { status: 500 });
    }

    if (!data) {
      return NextResponse.json({ error: 'Employee not found' }, { status: 404 });
    }

    if (typeof resolvedDepartmentId !== 'undefined' || typeof resolvedDivisionId !== 'undefined') {
      const userUpdates: Record<string, string | null> = {};

      if (typeof resolvedDepartmentId !== 'undefined') {
        userUpdates.department_id = resolvedDepartmentId;
      }

      if (typeof resolvedDivisionId !== 'undefined') {
        userUpdates.division_id = resolvedDivisionId;
      }

      if (Object.keys(userUpdates).length > 0) {
        const { error: syncUserError } = await adminClient
          .from('users')
          .update(userUpdates)
          .eq('id', data.user_id);

        if (syncUserError) {
          console.error('Error syncing employee org placement:', syncUserError);

          if (previousRow) {
            const { error: revertError } = await adminClient
              .from('employees')
              .update(previousRow as unknown as typeof updates)
              .eq('id', id);

            if (revertError) {
              console.error('Error reverting employee update after sync failure:', revertError);
            }
          }

          return NextResponse.json(
            { error: 'Failed to sync employee organization data. No changes were saved.' },
            { status: 500 }
          );
        }
      }
    }

    // Keep the signed-in shell name (read from auth metadata) in step with the casual name.
    if (changesPreferredName || 'first_name' in updates || 'last_name' in updates) {
      const preferredFullName = data.preferred_name
        ? buildPreferredDisplayName(data.preferred_name, data.first_name, data.last_name)
        : null;
      const { error: metadataError } = await adminClient.auth.admin.updateUserById(data.user_id, {
        user_metadata: { preferred_full_name: preferredFullName },
      });

      if (metadataError) {
        console.error('Error syncing preferred name to auth metadata:', metadataError.message);
      }
    }

    logActivity(supabase, {
      userId: user.id,
      action: 'update_employee',
      tableName: 'employees',
      recordId: id,
      metadata: { employeeId: id, fields: Object.keys(updates) },
    });

    return NextResponse.json({ data });
  } catch (error) {
    console.error('Unexpected error in PATCH /api/employees/[id]:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * DELETE /api/employees/[id]
 * Soft delete employee
 * Permissions: Admin and Super Admin only
 */
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const supabase = await createSupabaseServerClient();

    // Verify authentication
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Check role permission
    const { data: userData, error: userError } = await supabase
      .from('users')
      .select('role')
      .eq('id', user.id)
      .is('deleted_at', null)
      .single();

    if (userError || !userData) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }

    if (userData.role !== 'super_admin' && userData.role !== 'admin') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // Soft delete employee (use admin client to bypass RLS)
    const adminClient = createSupabaseAdminClient();
    const { error } = await adminClient
      .from('employees')
      .update({ deleted_at: new Date().toISOString() })
      .eq('id', id)
      .is('deleted_at', null);

    if (error) {
      console.error('Error deleting employee:', error);
      return NextResponse.json({ error: 'Failed to delete employee' }, { status: 500 });
    }

    logActivity(supabase, {
      userId: user.id,
      action: 'delete_employee',
      tableName: 'employees',
      recordId: id,
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Unexpected error in DELETE /api/employees/[id]:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
