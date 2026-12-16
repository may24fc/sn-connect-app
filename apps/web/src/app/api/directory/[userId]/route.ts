import { loadPendingChangeCounts } from '@/app/api/directory/_admin-fields';
import { getActiveUserRole } from '@/lib/auth/active-role';
import { getPersonDisplayName } from '@/lib/people/directory-people';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { type NextRequest, NextResponse } from 'next/server';

const ADMIN_ROLES = ['admin', 'super_admin'];

/** SQLSTATE (e.g. 42501) or PostgREST (e.g. PGRST116) codes; anything else is not logged. */
const SAFE_ERROR_CODE = /^(?:[0-9A-Z]{5}|PGRST\d{3})$/;

function safeErrorCode(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const { code } = err as { code: unknown };
    if (typeof code === 'string' && SAFE_ERROR_CODE.test(code)) return code;
  }
  return 'unexpected';
}

/**
 * Personal, payment and HR fields. They are not part of the employee_directory view (it runs
 * with owner rights so staff can see colleagues); this admin route reads them from `employees`
 * with the caller's RLS-scoped client, which only admins and the person themselves pass.
 */
const EMPLOYEE_DETAIL_COLUMNS =
  'phone, birthday, nationality, education, address, city, province, postal_code, linkedin_profile_url, emergency_contact_name, emergency_contact_number, emergency_contact_relationship, personal_email, payment_account_name, payment_account_number, payment_email, payment_phone_number, payment_address, payment_city, payment_province, payment_zipcode, date_terminated, termination_reason';

/**
 * GET /api/directory/[userId]
 * Get full employee/associate details from the directory view + employee table
 * Permissions: admin/super_admin only
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ userId: string }> }
) {
  try {
    const { userId } = await params;
    const supabase = await createSupabaseServerClient();

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Check admin role
    const role = await getActiveUserRole(user.id);
    if (!role) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    if (!role || !ADMIN_ROLES.includes(role)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // Fetch from employee_directory view
    const { data: directoryEntry, error: dirError } = await supabase
      .from('employee_directory')
      .select('*')
      .eq('user_id', userId)
      .maybeSingle();

    if (dirError) {
      return NextResponse.json({ error: 'Failed to fetch directory entry' }, { status: 500 });
    }

    if (!directoryEntry) {
      return NextResponse.json({ error: 'Employee not found' }, { status: 404 });
    }

    const employeeResult = directoryEntry.employee_id
      ? await supabase
          .from('employees')
          .select(EMPLOYEE_DETAIL_COLUMNS)
          .eq('id', directoryEntry.employee_id)
          .maybeSingle()
      : { data: null, error: null };
    if (employeeResult.error) {
      return NextResponse.json({ error: 'Failed to fetch employee record' }, { status: 500 });
    }
    const employeeRecord = employeeResult.data;

    // Get the auth user email as fallback
    const { data: authUserData } = await supabase.auth.admin.getUserById(userId);

    const [latestOnboardingProfileResult, latestInternshipResult, pendingChangeCounts] =
      await Promise.all([
        supabase
          .from('onboarding_profiles')
          .select(
            'birthday, nationality, education, major, address, linkedin_profile_url, emergency_contact_name, emergency_contact_number, emergency_contact_relationship, payment_bank_name, payment_account_name, payment_account_number, payment_email, payment_phone_number, payment_address, payment_city, payment_province, payment_zipcode, contact_number, email_address, personal_email'
          )
          .eq('user_id', userId)
          .is('deleted_at', null)
          .order('updated_at', { ascending: false })
          .limit(1)
          .maybeSingle(),
        directoryEntry.employee_id
          ? supabase
              .from('internships')
              .select(
                'id, status, completed_hours, required_hours, school, program, start_date, end_date'
              )
              .eq('employee_id', directoryEntry.employee_id)
              .is('deleted_at', null)
              .order('status', { ascending: true })
              .order('updated_at', { ascending: false })
              .limit(1)
              .maybeSingle()
          : Promise.resolve({ data: null, error: null }),
        directoryEntry.employee_id
          ? loadPendingChangeCounts(supabase, [directoryEntry.employee_id])
          : Promise.resolve(new Map<string, number>()),
      ]);

    const latestOnboardingProfile = latestOnboardingProfileResult.data;
    const latestInternship = latestInternshipResult.data;

    // Fetch pending change requests for this employee
    let pendingChanges: Array<{
      id: string;
      changes: Record<string, { old: string | null; new: string | null }>;
      requested_at: string;
      status: string;
    }> = [];

    if (directoryEntry.employee_id) {
      const { data: changes } = await supabase
        .from('profile_change_requests')
        .select('id, changes, requested_at, status, review_note, reviewed_at, reviewed_by')
        .eq('employee_id', directoryEntry.employee_id)
        .is('deleted_at', null)
        .order('requested_at', { ascending: false })
        .limit(20);

      pendingChanges = (changes ?? []) as typeof pendingChanges;
    }

    return NextResponse.json({
      data: {
        ...directoryEntry,
        termination_reason:
          directoryEntry.status === 'terminated'
            ? (employeeRecord?.termination_reason ?? null)
            : null,
        date_terminated: employeeRecord?.date_terminated ?? null,
        pending_changes_count: directoryEntry.employee_id
          ? (pendingChangeCounts.get(directoryEntry.employee_id) ?? 0)
          : 0,
        full_name: getPersonDisplayName(
          directoryEntry.full_name,
          directoryEntry.email ?? authUserData?.user?.email
        ),
        avatar_url:
          directoryEntry.avatar_url ?? authUserData?.user?.user_metadata?.avatar_url ?? null,
        email:
          directoryEntry.email ??
          authUserData?.user?.email ??
          latestOnboardingProfile?.email_address ??
          null,
        contact_number: employeeRecord?.phone ?? latestOnboardingProfile?.contact_number ?? null,
        birthday: employeeRecord?.birthday ?? latestOnboardingProfile?.birthday ?? null,
        nationality: employeeRecord?.nationality ?? latestOnboardingProfile?.nationality ?? null,
        education:
          employeeRecord?.education ??
          ([latestOnboardingProfile?.education, latestOnboardingProfile?.major]
            .filter(Boolean)
            .join(' · ') ||
            null),
        address: employeeRecord?.address ?? latestOnboardingProfile?.address ?? null,
        linkedin_profile_url:
          employeeRecord?.linkedin_profile_url ??
          latestOnboardingProfile?.linkedin_profile_url ??
          null,
        emergency_contact_name:
          employeeRecord?.emergency_contact_name ??
          latestOnboardingProfile?.emergency_contact_name ??
          null,
        emergency_contact_number:
          employeeRecord?.emergency_contact_number ??
          latestOnboardingProfile?.emergency_contact_number ??
          null,
        emergency_contact_relationship:
          employeeRecord?.emergency_contact_relationship ??
          latestOnboardingProfile?.emergency_contact_relationship ??
          null,
        personal_email:
          employeeRecord?.personal_email ?? latestOnboardingProfile?.personal_email ?? null,
        payment_bank_name: latestOnboardingProfile?.payment_bank_name ?? null,
        payment_account_name:
          employeeRecord?.payment_account_name ??
          latestOnboardingProfile?.payment_account_name ??
          null,
        payment_account_number:
          employeeRecord?.payment_account_number ??
          latestOnboardingProfile?.payment_account_number ??
          null,
        payment_email:
          employeeRecord?.payment_email ?? latestOnboardingProfile?.payment_email ?? null,
        payment_phone_number:
          employeeRecord?.payment_phone_number ??
          latestOnboardingProfile?.payment_phone_number ??
          null,
        payment_address:
          employeeRecord?.payment_address ?? latestOnboardingProfile?.payment_address ?? null,
        payment_city: employeeRecord?.payment_city ?? latestOnboardingProfile?.payment_city ?? null,
        payment_province:
          employeeRecord?.payment_province ?? latestOnboardingProfile?.payment_province ?? null,
        payment_zipcode:
          employeeRecord?.payment_zipcode ?? latestOnboardingProfile?.payment_zipcode ?? null,
        city: employeeRecord?.city ?? null,
        province: employeeRecord?.province ?? null,
        postal_code: employeeRecord?.postal_code ?? null,
        internship_id: directoryEntry.internship_id ?? latestInternship?.id ?? null,
        internship_status: directoryEntry.internship_status ?? latestInternship?.status ?? null,
        completed_hours: latestInternship?.completed_hours ?? null,
        required_hours: latestInternship?.required_hours ?? null,
        school: latestInternship?.school ?? null,
        program: latestInternship?.program ?? null,
        start_date: directoryEntry.start_date ?? latestInternship?.start_date ?? null,
        pending_change_requests: pendingChanges,
      },
    });
  } catch (err) {
    // Fixed message plus an allowlisted Postgres/PostgREST code only: raw errors can carry
    // personal or payment values from the rows being read.
    console.error('[directory-detail] request failed', { code: safeErrorCode(err) });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
