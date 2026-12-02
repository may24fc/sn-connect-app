-- Migration: Preferred names for casual references
-- Created: 2026-12-02
-- Description:
--   People can choose the first name the app calls them by (for example "LJ").
--   Casual references show "<preferred name> <last name>"; legal and financial
--   records keep reading first_name/last_name. The preferred name is also kept in
--   the lowercased `nicknames` aliases so Telegram intake resolves it.

BEGIN;

ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS preferred_name text;

ALTER TABLE public.employees
  DROP CONSTRAINT IF EXISTS employees_preferred_name_check;

ALTER TABLE public.employees
  ADD CONSTRAINT employees_preferred_name_check CHECK (
    preferred_name IS NULL
    OR (
      preferred_name = btrim(preferred_name)
      AND char_length(preferred_name) BETWEEN 1 AND 60
    )
  );

COMMENT ON COLUMN public.employees.preferred_name IS
  'Optional first name used in casual references instead of first_name. Legal documents keep first_name.';

CREATE OR REPLACE FUNCTION public.sync_employee_preferred_name_nickname()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.preferred_name IS NOT NULL
     AND NOT (lower(NEW.preferred_name) = ANY (COALESCE(NEW.nicknames, ARRAY[]::text[]))) THEN
    NEW.nicknames := COALESCE(NEW.nicknames, ARRAY[]::text[]) || lower(NEW.preferred_name);
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_employee_preferred_name_nickname ON public.employees;

CREATE TRIGGER trg_sync_employee_preferred_name_nickname
  BEFORE INSERT OR UPDATE OF preferred_name ON public.employees
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_employee_preferred_name_nickname();

CREATE OR REPLACE VIEW public.employee_directory AS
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
  e.date_terminated,
  COALESCE(e.company_email, au.email) AS email,
  e.phone AS contact_number,
  e.birthday,
  e.nationality,
  e.education,
  e.address,
  e.city,
  e.province,
  e.postal_code,
  e.linkedin_profile_url,
  e.emergency_contact_name,
  e.emergency_contact_number,
  e.emergency_contact_relationship,
  e.personal_email,
  e.payment_account_name,
  e.payment_account_number,
  e.payment_email,
  e.payment_phone_number,
  e.payment_address,
  e.payment_city,
  e.payment_province,
  e.payment_zipcode,
  i.id AS internship_id,
  i.status AS internship_status,
  i.completed_hours,
  i.required_hours,
  i.school,
  i.program,
  (
    SELECT count(*)::int FROM public.profile_change_requests pcr
    WHERE pcr.employee_id = e.id AND pcr.status = 'pending' AND pcr.deleted_at IS NULL
  ) AS pending_changes_count,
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
  AND (e.deleted_at IS NULL OR e.id IS NULL);

COMMENT ON VIEW public.employee_directory IS
  'Workforce-only directory. full_name uses the preferred name for casual references; legal_full_name keeps the legal first name.';

COMMIT;
