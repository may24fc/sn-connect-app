import { validatePersonAssignment } from '@/lib/people/assignment-validation';
import {
  loadDirectoryPeople,
  normalizeDepartmentName,
  resolveDepartmentName,
} from '@/lib/people/directory-people';
import { createInternshipSchema, internshipFiltersSchema } from '@/lib/schemas/internship.schema';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { buildDisplayName, buildPreferredDisplayName } from '@/lib/user-display';
import { type NextRequest, NextResponse } from 'next/server';
import { getAuthedInternshipContext, isInternshipAdmin, resolveEmployeeByUserId } from './_lib';

interface InternshipListRow {
  id: string;
  employee_id: string;
  start_date: string;
  end_date: string;
  required_hours: number;
  completed_hours: number;
  weekly_required_hours: number;
  status: 'active' | 'completed' | 'terminated' | 'converted';
  supervisor_id: string | null;
  department: string;
  division: string | null;
  school: string | null;
  program: string | null;
  created_at: string;
  updated_at: string;
}

interface InternDailyLogRow {
  internship_id: string;
  log_date: string;
  is_approved: boolean;
  hours_worked: number;
}

interface EmployeeRow {
  id: string;
  user_id: string;
  first_name: string;
  last_name: string;
  preferred_name: string | null;
  company_email: string | null;
  personal_email: string | null;
  department: string;
  position: string | null;
  users: {
    avatar_url: string | null;
    division_id: string | null;
  } | null;
}

export async function GET(request: NextRequest) {
  try {
    const { supabase, user, role, error } = await getAuthedInternshipContext();
    if (error || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const searchParams = request.nextUrl.searchParams;
    const parsed = internshipFiltersSchema.safeParse({
      search: searchParams.get('search') || undefined,
      status: searchParams.get('status') || undefined,
      school: searchParams.get('school') || undefined,
      supervisorId: searchParams.get('supervisorId') || undefined,
      employeeId: searchParams.get('employeeId') || undefined,
      page: searchParams.get('page') || undefined,
      pageSize: searchParams.get('pageSize') || undefined,
    });

    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid query parameters', details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const filters = parsed.data;
    const isAdmin = isInternshipAdmin(role);

    let employeeIdFilter: string | undefined = filters.employeeId;
    if (!isAdmin) {
      const { data: employee } = await resolveEmployeeByUserId(supabase, user.id);
      if (!employee?.id) {
        return NextResponse.json({ data: [], summary: null, pagination: null });
      }
      employeeIdFilter = employee.id;
    }

    let query = supabase
      .from('internships')
      .select('*', { count: 'exact' })
      .order('created_at', { ascending: false });

    if (filters.status) {
      query = query.eq('status', filters.status);
    } else {
      // Never surface terminated internships unless explicitly requested via status=terminated
      query = query.neq('status', 'terminated');
    }
    if (filters.school) {
      query = query.ilike('school', `%${filters.school}%`);
    }
    if (filters.supervisorId) {
      query = query.eq('supervisor_id', filters.supervisorId);
    }
    if (employeeIdFilter) {
      query = query.eq('employee_id', employeeIdFilter);
    }

    const from = (filters.page - 1) * filters.pageSize;
    const to = from + filters.pageSize - 1;

    const { data, error: listError, count } = await query.range(from, to);

    if (listError) {
      console.error('Error fetching internships:', listError);
      return NextResponse.json({ error: 'Failed to fetch internships' }, { status: 500 });
    }

    const internships = (data || []) as Array<InternshipListRow>;

    if (internships.length === 0) {
      return NextResponse.json({
        data: [],
        summary: {
          totalInterns: 0,
          activeInterns: 0,
          completedInterns: 0,
          averageProgress: 0,
          totalHoursLogged: 0,
          reportsThisWeek: 0,
        },
        pagination: {
          page: filters.page,
          pageSize: filters.pageSize,
          total: count || 0,
          totalPages: Math.ceil((count || 0) / filters.pageSize),
        },
      });
    }

    const employeeIds = Array.from(new Set(internships.map((item) => item.employee_id)));
    const supervisorIds = Array.from(
      new Set(
        internships.map((item) => item.supervisor_id).filter((value): value is string => !!value)
      )
    );
    const internshipIds = internships.map((item) => item.id);

    // Rows above are already RLS-scoped to the caller. Supervisors' directory rows are not readable by
    // associates, so their names are resolved with the admin client.
    const [{ data: employeeRows }, supervisorPeople, { data: logRows }] = await Promise.all(
      [
        supabase
          .from('employees')
          .select(
            'id, user_id, first_name, last_name, preferred_name, company_email, personal_email, department, position, users!employees_user_id_fkey(avatar_url, division_id)'
          )
          .in('id', employeeIds)
          .is('deleted_at', null),
        loadDirectoryPeople(createSupabaseAdminClient(), supervisorIds),
        supabase
          .from('intern_daily_logs')
          .select('internship_id, log_date, hours_worked')
          .in('internship_id', internshipIds)
          .order('log_date', { ascending: false }),
      ]
    );

    const employeeMap = new Map(
      (employeeRows as Array<EmployeeRow> | null)?.map((item) => [item.id, item])
    );
    const getSupervisorLabel = (supervisorId: string | null): string | null => {
      if (!supervisorId) {
        return null;
      }

      const supervisor = supervisorPeople.get(supervisorId);
      return supervisor?.name ?? supervisor?.email ?? 'Unknown user';
    };

    const logsByInternship = new Map<string, Array<InternDailyLogRow>>();
    for (const log of (logRows as Array<InternDailyLogRow> | null) || []) {
      const list = logsByInternship.get(log.internship_id) || [];
      list.push(log);
      logsByInternship.set(log.internship_id, list);
    }

    const startOfWeek = new Date();
    const day = startOfWeek.getDay();
    const diffToMonday = day === 0 ? -6 : 1 - day;
    startOfWeek.setDate(startOfWeek.getDate() + diffToMonday);
    startOfWeek.setHours(0, 0, 0, 0);

    const normalized = internships
      .map((row) => {
        const employee = employeeMap.get(row.employee_id);
        if (!employee) return null;

        const logs = logsByInternship.get(row.id) || [];
        const lastReportDate = logs.at(0)?.log_date || null;
        const thisWeekLogs = logs.filter((log) => new Date(log.log_date) >= startOfWeek);
        const reportsThisWeek = thisWeekLogs.length;
        const weeklyCompletedHours = thisWeekLogs.reduce(
          (sum, log) => sum + Number(log.hours_worked || 0),
          0
        );

        const requiredHours = Number(row.required_hours || 0);
        const completedHours = Number(row.completed_hours || 0);
        const weeklyRequiredHours = Number(row.weekly_required_hours || 20);
        const progressPercentage =
          requiredHours > 0 ? Math.min(Math.round((completedHours / requiredHours) * 100), 100) : 0;

        const fullName = buildPreferredDisplayName(
          employee.preferred_name,
          employee.first_name,
          employee.last_name
        );

        return {
          id: row.id,
          internshipId: row.id,
          employeeId: row.employee_id,
          userId: employee.user_id,
          name: fullName,
          email: employee.company_email || employee.personal_email || null,
          avatarUrl: employee.users?.avatar_url ?? undefined,
          position: employee.position?.trim() || null,
          school: row.school?.trim() || null,
          program: row.program?.trim() || null,
          department:
            normalizeDepartmentName(row.department) ??
            resolveDepartmentName(null, employee.department),
          division: row.division || null,
          divisionId: employee.users?.division_id ?? null,
          supervisor: getSupervisorLabel(row.supervisor_id),
          supervisorId: row.supervisor_id,
          startDate: row.start_date,
          endDate: row.end_date,
          requiredHours,
          completedHours,
          progressPercentage,
          weeklyRequiredHours,
          weeklyCompletedHours,
          status: row.status,
          lastReportDate,
          reportsThisWeek,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
      .filter((item) => {
        if (!filters.search) return true;
        const queryValue = filters.search.toLowerCase();
        const employee = employeeMap.get(item.employeeId);
        const legalName = employee
          ? buildDisplayName(employee.first_name, employee.last_name).toLowerCase()
          : '';
        return (
          item.name.toLowerCase().includes(queryValue) ||
          legalName.includes(queryValue) ||
          (item.email ?? '').toLowerCase().includes(queryValue) ||
          (item.program ?? '').toLowerCase().includes(queryValue)
        );
      });

    const totalInterns = normalized.length;
    const activeInterns = normalized.filter((item) => item.status === 'active').length;
    const completedInterns = normalized.filter((item) => item.status === 'completed').length;
    const totalHoursLogged = normalized.reduce((sum, item) => sum + item.completedHours, 0);
    const reportsThisWeek = normalized.reduce((sum, item) => sum + item.reportsThisWeek, 0);
    const averageProgress =
      totalInterns > 0
        ? Math.round(
            normalized.reduce((sum, item) => sum + item.progressPercentage, 0) / totalInterns
          )
        : 0;

    return NextResponse.json({
      data: normalized,
      summary: {
        totalInterns,
        activeInterns,
        completedInterns,
        averageProgress,
        totalHoursLogged,
        reportsThisWeek,
      },
      pagination: {
        page: filters.page,
        pageSize: filters.pageSize,
        total: count || 0,
        totalPages: Math.ceil((count || 0) / filters.pageSize),
      },
    });
  } catch (error) {
    console.error('Unexpected error in GET /api/internships:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const { supabase, user, role, error } = await getAuthedInternshipContext();
    if (error || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    if (!isInternshipAdmin(role)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const body = await request.json().catch(() => null);
    const parsed = createInternshipSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid request body', details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const payload = parsed.data;

    if (payload.supervisorId) {
      const { data: associate } = await supabase
        .from('employees')
        .select('user_id')
        .eq('id', payload.employeeId)
        .maybeSingle();
      const supervisorCheck = await validatePersonAssignment(
        createSupabaseAdminClient(),
        payload.supervisorId,
        { label: 'Supervisor', subjectUserId: associate?.user_id ?? null }
      );
      if (!supervisorCheck.ok) {
        return NextResponse.json(
          { error: supervisorCheck.error },
          { status: supervisorCheck.status }
        );
      }
    }

    const { data, error: insertError } = await supabase
      .from('internships')
      .insert({
        employee_id: payload.employeeId,
        start_date: payload.startDate,
        end_date: payload.endDate,
        required_hours: payload.requiredHours,
        completed_hours: payload.completedHours,
        status: payload.status,
        supervisor_id: payload.supervisorId || null,
        department: payload.department,
        school: payload.school || null,
        program: payload.program || null,
      })
      .select('*')
      .single();

    if (insertError || !data) {
      console.error('Error creating internship:', insertError);
      return NextResponse.json({ error: 'Failed to create internship' }, { status: 500 });
    }

    return NextResponse.json({ data }, { status: 201 });
  } catch (error) {
    console.error('Unexpected error in POST /api/internships:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
