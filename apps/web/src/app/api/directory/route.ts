import {
  loadEmployeeAdminFields,
  loadPendingChangeCounts,
} from '@/app/api/directory/_admin-fields';
import { getActiveUserRole } from '@/lib/auth/active-role';
import { getPersonDisplayName } from '@/lib/people/directory-people';
import { collapseEmployeeEquivalentRole, expandEmployeeEquivalentRoles } from '@/lib/roles';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { type NextRequest, NextResponse } from 'next/server';

const ADMIN_ROLES = ['admin', 'super_admin'];
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

interface DirectoryRow {
  employee_id: string | null;
  full_name: string | null;
  legal_full_name?: string | null;
  email: string | null;
  position: string | null;
  role: string | null;
  department_name: string | null;
  division_name: string | null;
  status: string | null;
  employment_type: string | null;
}

interface DirectorySearchResult {
  entry: DirectoryRow;
  score: number;
}

function fuzzyScore(entry: DirectoryRow, rawSearch: string): number {
  const search = rawSearch.trim().toLowerCase();
  if (!search) return 0;

  // Match the legal name too, so "Lolita" still finds someone shown by a preferred name.
  const haystacks = [entry.full_name, entry.legal_full_name, entry.email, entry.position]
    .map((value) => (value || '').toLowerCase())
    .filter(Boolean);

  let bestScore = -1;
  for (const haystack of haystacks) {
    if (haystack === search) bestScore = Math.max(bestScore, 100);
    if (haystack.startsWith(search)) bestScore = Math.max(bestScore, 80);
    if (haystack.includes(search)) bestScore = Math.max(bestScore, 60);

    const terms = search.split(/\s+/).filter(Boolean);
    const matchedTerms = terms.filter((term) => haystack.includes(term)).length;
    if (matchedTerms > 0) {
      bestScore = Math.max(bestScore, 40 + matchedTerms * 10);
    }
  }

  return bestScore;
}

export async function GET(request: NextRequest) {
  try {
    const supabase = await createSupabaseServerClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Check role - only admin/super_admin can access directory
    const role = await getActiveUserRole(user.id);
    if (!role) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    if (!role || !ADMIN_ROLES.includes(role)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const { searchParams } = new URL(request.url);
    const search = searchParams.get('search') || '';
    const roleFilter = searchParams.get('role') || '';
    const roleFilters = (searchParams.get('roles') || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    const department = searchParams.get('department') || '';
    const departmentFilters = (searchParams.get('departments') || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    const division = searchParams.get('division') || '';
    const divisionFilters = (searchParams.get('divisions') || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    const status = searchParams.get('status') || '';
    const employmentType = searchParams.get('employment_type') || '';
    const excludeTerminated = searchParams.get('exclude_terminated') === 'true';
    const includeTerminated = searchParams.get('include_terminated') === 'true';
    const createdThrough = searchParams.get('created_through') || '';
    const performanceCycleId = searchParams.get('performance_cycle_id') || '';
    const sortBy = searchParams.get('sort_by') || 'full_name';
    const sortOrder = searchParams.get('sort_order') === 'desc' ? false : true;
    const page = Number.parseInt(searchParams.get('page') || '1', 10);
    const pageSize = Math.min(Number.parseInt(searchParams.get('page_size') || '20', 10), 100);
    // Lets pickers resolve the people they already reference (e.g. a saved manager) by id.
    const userIdFilters = (searchParams.get('user_ids') || '')
      .split(',')
      .map((value) => value.trim())
      .filter((value) => UUID_PATTERN.test(value))
      .slice(0, 100);

    // Build query on the employee_directory view
    let query = supabase.from('employee_directory').select('*', { count: 'exact' });

    if (performanceCycleId) {
      if (!UUID_PATTERN.test(performanceCycleId)) {
        return NextResponse.json(
          { error: 'performance_cycle_id must be a valid UUID' },
          { status: 400 }
        );
      }

      const { data: eligibleRows, error: eligibilityError } = await supabase.rpc(
        'quarter_workforce_eligible_user_ids',
        { target_cycle_id: performanceCycleId }
      );

      if (eligibilityError) {
        return NextResponse.json(
          { error: 'Failed to resolve quarter workforce eligibility' },
          { status: 500 }
        );
      }

      const eligibleUserIds = (eligibleRows || []).map((row: { user_id: string }) => row.user_id);
      query = query.in('user_id', eligibleUserIds);
    }

    if (userIdFilters.length > 0) {
      query = query.in('user_id', userIdFilters);
    }

    if (createdThrough) {
      if (!isValidIsoDate(createdThrough)) {
        return NextResponse.json(
          { error: 'created_through must be a valid date in YYYY-MM-DD format' },
          { status: 400 }
        );
      }
      query = query.lte('user_created_at', `${createdThrough}T23:59:59.999Z`);
    }

    // Role filter — "employee" expands to all non-associate roles so admins/leadership
    // appear in the directory when HR filters by Employee.
    if (roleFilter) {
      const expanded = expandEmployeeEquivalentRoles([roleFilter]);
      query = query.in('role', expanded);
    }
    if (roleFilters.length > 0) {
      query = query.in('role', expandEmployeeEquivalentRoles(roleFilters));
    }

    // Department filter
    if (department) {
      query = query.eq('department_name', department);
    }
    if (departmentFilters.length > 0) {
      query = query.in('department_name', departmentFilters);
    }

    if (division) {
      query = query.eq('division_name', division);
    }
    if (divisionFilters.length > 0) {
      query = query.in('division_name', divisionFilters);
    }

    // Status filter (supports comma-separated values for multi-status filtering)
    // Note: 'probation' is not a valid user_status enum value.
    // Probation is tracked via employment_type='probationary', so we translate accordingly.
    const requestedStatuses = status
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const explicitlyIncludesTerminated = requestedStatuses.includes('terminated');

    if (status) {
      const hasProbation = requestedStatuses.includes('probation');
      const validStatuses = requestedStatuses.filter((s) => s !== 'probation');

      if (hasProbation && validStatuses.length > 0) {
        const orParts = validStatuses.map((s) => `status.eq.${s}`);
        orParts.push('employment_type.eq.probationary');
        query = query.or(orParts.join(','));
      } else if (hasProbation) {
        query = query.eq('employment_type', 'probationary');
      } else if (validStatuses.length === 1) {
        query = query.eq('status', validStatuses[0]);
      } else if (validStatuses.length > 1) {
        query = query.or(validStatuses.map((s) => `status.eq.${s}`).join(','));
      }
    }

    // Employment type filter
    if (employmentType) {
      query = query.eq('employment_type', employmentType);
    }

    // General roster pages should not surface terminated staff unless the caller
    // explicitly requested the terminated status.
    if (excludeTerminated || (!includeTerminated && !explicitlyIncludesTerminated)) {
      query = query.neq('status', 'terminated');
    }

    // Sorting
    const validSortColumns = [
      'full_name',
      'department_name',
      'division_name',
      'start_date',
      'status',
      'role',
      'position',
    ];
    const sortColumn = validSortColumns.includes(sortBy) ? sortBy : 'full_name';
    query = query.order(sortColumn, { ascending: sortOrder });

    let data;
    let count = 0;
    let error;

    if (search) {
      const result = await query;
      data = (result.data || [])
        .map(
          (entry: DirectoryRow): DirectorySearchResult => ({
            entry,
            score: fuzzyScore(entry, search),
          })
        )
        .filter((item: DirectorySearchResult) => item.score >= 0)
        .sort(
          (left: DirectorySearchResult, right: DirectorySearchResult) => right.score - left.score
        )
        .map((item: DirectorySearchResult) => item.entry);
      count = data.length;

      const from = (page - 1) * pageSize;
      const to = from + pageSize;
      data = data.slice(from, to);
      error = result.error;
    } else {
      const from = (page - 1) * pageSize;
      const to = from + pageSize - 1;
      const result = await query.range(from, to);
      data = result.data;
      error = result.error;
      count = result.count || 0;
    }

    if (error) {
      return NextResponse.json({ error: 'Failed to fetch directory' }, { status: 500 });
    }

    // Get aggregate metadata
    const { data: allData } = await supabase
      .from('employee_directory')
      .select('role, status, internship_status, employment_type, department_name, division_name');

    const availableRoles = Array.from(
      new Set(
        (allData || [])
          .map((entry: { role: string | null }) => entry.role)
          .filter((value: string | null): value is string => Boolean(value))
          // Collapse all non-associate staff roles into "employee" so the filter
          // dropdown shows only "Employee" and "Associate".
          .map((r: string) => collapseEmployeeEquivalentRole(r))
      )
    ).sort();

    // Summary cards describe the whole directory, independent of the current tab,
    // filters, search, or page. Every card except "Former" counts current
    // (non-terminated) people only, so terminated associates and probationers
    // do not inflate them.
    type SummaryRow = {
      role: string | null;
      status: string | null;
      employment_type: string | null;
    };
    const summaryRows: SummaryRow[] = allData || [];
    const currentRows = summaryRows.filter((e) => e.status !== 'terminated');

    const metadata = {
      total: currentRows.length,
      active: currentRows.filter((e) => e.status === 'active').length,
      interns: currentRows.filter((e) => e.role === 'associate').length,
      onLeave: currentRows.filter((e) => e.status === 'on_leave').length,
      probation: currentRows.filter((e) => e.employment_type === 'probationary').length,
      terminated: summaryRows.filter((e) => e.status === 'terminated').length,
      availableRoles,
    };

    // Contact number, termination details and pending-change counts are HR fields, so they are
    // not part of the employee_directory view: this admin-only route reads them from the base
    // tables (RLS-scoped) for the rows on the current page.
    const pageEmployeeIds = (data || [])
      .map((entry: DirectoryRow) => entry.employee_id)
      .filter((id: string | null): id is string => Boolean(id));
    const [adminFields, pendingChangeCounts] = await Promise.all([
      loadEmployeeAdminFields(supabase, pageEmployeeIds),
      loadPendingChangeCounts(supabase, pageEmployeeIds),
    ]);

    return NextResponse.json({
      data: (data || []).map((entry: DirectoryRow) => {
        const fields = entry.employee_id ? adminFields.get(entry.employee_id) : undefined;
        return {
          ...entry,
          full_name: getPersonDisplayName(entry.full_name, entry.email),
          contact_number: fields?.contact_number ?? null,
          date_terminated: fields?.date_terminated ?? null,
          pending_changes_count: entry.employee_id
            ? (pendingChangeCounts.get(entry.employee_id) ?? 0)
            : 0,
          ...(entry.status === 'terminated' && entry.employee_id
            ? { termination_reason: fields?.termination_reason ?? null }
            : {}),
        };
      }),
      metadata,
      pagination: {
        page,
        pageSize,
        total: count || 0,
        totalPages: Math.ceil((count || 0) / pageSize),
      },
    });
  } catch (err) {
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
