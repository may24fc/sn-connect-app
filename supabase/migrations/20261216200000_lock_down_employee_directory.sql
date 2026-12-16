-- Migration: Lock down employee_directory and other owner-rights views
-- Created: 2026-12-16
-- Description:
--   SECURITY HOTFIX. `employee_directory` runs with its owner's rights, so it bypasses RLS on
--   users/employees. It was readable by `anon` (Supabase default privileges) and projected
--   payment, contact, emergency-contact and other personal fields. Anyone holding the public
--   anon key could read the staff directory with bank details, and every employee could read
--   every colleague's payment details.
--
--   The view must stay owner-rights: non-admin pages show colleagues' names and photos, which
--   base-table RLS hides from them, and it joins auth.users, which `authenticated` cannot read.
--   So the view itself is the boundary:
--     * it now projects directory-safe columns only (identity, org placement, role, status,
--       work email, photo). Personal, payment and HR fields are read by admin routes from
--       `employees`, `internships` and `profile_change_requests`, whose RLS allows self/admin;
--     * a caller gate: a browser-role (`authenticated`/`anon`) caller sees rows only when they
--       are a non-deleted workforce user, so reviewer, test, service and workspace accounts see
--       nothing. Server roles (service_role, postgres, and SECURITY DEFINER functions, where
--       current_user is the function owner) are not gated;
--     * `anon` and PUBLIC lose every privilege; `authenticated` and `service_role` keep SELECT only.
--
--   Four other owner-rights views were also anon-readable with no app consumer. They switch to
--   security_invoker (base-table RLS applies to the caller) and lose anon/PUBLIC privileges.

BEGIN;

-- CREATE OR REPLACE cannot drop columns. No view depends on this one; the SQL functions that
-- read it (intern digests, CRM grant eligibility) use only columns kept below.
DROP VIEW IF EXISTS public.employee_directory;

-- security_barrier: the row filter now depends on the caller, so PostgREST filter predicates
-- must not be evaluated before it.
CREATE VIEW public.employee_directory
WITH (security_barrier = true)
AS
SELECT
  u.id AS user_id,
  e.id AS employee_id,
  COALESCE(e.preferred_name, e.first_name, '') || ' ' || COALESCE(e.last_name, '') AS full_name,
  e.first_name,
  e.middle_name,
  e.last_name,
  u.role,
  COALESCE(
    CASE WHEN dept.name IN ('SFO', 'Property Development', 'SN International Group', 'Property Investment', 'Others') THEN NULL ELSE dept.name END,
    CASE WHEN e.department IN ('SFO', 'Property Development', 'SN International Group', 'Property Investment', 'Others', 'Unassigned', 'Assigned Department') THEN NULL ELSE NULLIF(BTRIM(e.department), '') END,
    CASE WHEN i.department IN ('SFO', 'Property Development', 'SN International Group', 'Property Investment', 'Others', 'Unassigned', 'Assigned Department') THEN NULL ELSE NULLIF(BTRIM(i.department), '') END
  ) AS department_name,
  CASE WHEN dept.name IN ('SFO', 'Property Development', 'SN International Group', 'Property Investment', 'Others') THEN NULL ELSE u.department_id END AS department_id,
  COALESCE(
    div.name,
    div_from_department.name,
    NULLIF(e.division, ''),
    CASE WHEN e.department IN ('SFO', 'UHP', 'Property Development', 'SN International Group', 'Property Investment', 'Others') THEN e.department ELSE NULL END,
    NULLIF(i.division, ''),
    CASE WHEN i.department IN ('SFO', 'UHP', 'Property Development', 'SN International Group', 'Property Investment', 'Others') THEN i.department ELSE NULL END
  ) AS division_name,
  COALESCE(u.division_id, div_from_department.id) AS division_id,
  e.position,
  u.status,
  e.employment_type,
  e.date_hired AS start_date,
  COALESCE(e.company_email, au.email) AS email,
  i.id AS internship_id,
  i.status AS internship_status,
  COALESCE(u.avatar_url, au.raw_user_meta_data->>'avatar_url') AS avatar_url,
  u.created_at AS user_created_at,
  u.account_kind,
  e.preferred_name,
  COALESCE(e.first_name, '') || ' ' || COALESCE(e.last_name, '') AS legal_full_name
FROM public.users u
LEFT JOIN auth.users au ON au.id = u.id
LEFT JOIN public.employees e ON e.user_id = u.id
LEFT JOIN public.internships i ON i.employee_id = e.id AND i.status = 'active'
LEFT JOIN public.departments dept ON dept.id = u.department_id AND dept.deleted_at IS NULL
LEFT JOIN public.divisions div ON div.id = u.division_id AND div.deleted_at IS NULL
LEFT JOIN public.divisions div_from_department ON lower(div_from_department.name) = lower(dept.name) AND div_from_department.deleted_at IS NULL
WHERE u.account_kind = 'workforce'
  AND u.deleted_at IS NULL
  AND (e.deleted_at IS NULL OR e.id IS NULL)
  -- Caller gate. Inside an owner-rights view current_user is still the caller's role; inside a
  -- SECURITY DEFINER function (intern digests, CRM grant eligibility) it is the function owner.
  -- public.is_workforce_account() is not reused because it ignores deleted_at.
  AND (
    current_user NOT IN ('authenticated', 'anon')
    OR EXISTS (
      SELECT 1
      FROM public.users caller
      WHERE caller.id = auth.uid()
        AND caller.account_kind = 'workforce'
        AND caller.deleted_at IS NULL
    )
  );

COMMENT ON VIEW public.employee_directory IS
  'Workforce-only directory of directory-safe columns, visible to signed-in workforce users and server roles only. Runs with owner rights so staff can see colleagues; never add personal, payment or HR fields here (read them from employees under RLS). anon has no access.';

-- New views inherit Supabase default privileges (ALL to anon, authenticated and service_role):
-- reset them to SELECT only.
REVOKE ALL ON public.employee_directory FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.employee_directory TO authenticated, service_role;

-- Other owner-rights views that anon could read (performance ratings, report notes, ad spend).
ALTER VIEW public.individual_performance_summary SET (security_invoker = true);
ALTER VIEW public.root_reports SET (security_invoker = true);
ALTER VIEW public.marketing_platform_totals SET (security_invoker = true);
ALTER VIEW public.marketing_monthly_platform_totals SET (security_invoker = true);

REVOKE ALL ON public.individual_performance_summary FROM PUBLIC, anon;
REVOKE ALL ON public.root_reports FROM PUBLIC, anon;
REVOKE ALL ON public.marketing_platform_totals FROM PUBLIC, anon;
REVOKE ALL ON public.marketing_monthly_platform_totals FROM PUBLIC, anon;

COMMIT;
