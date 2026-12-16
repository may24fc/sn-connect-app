-- =============================================================================
-- UHP and CRM access grants: atomic per-person "set" RPCs for the unified
-- access manager (PR3).
-- =============================================================================
-- Plan: docs/features/unified-access-manager/plan.md ("Migrations and RLS", PR3,
-- and "Owner decisions (2026-12-15)" 2). Pattern: 20261215100000 (marketing).
--
-- Both tables already allow one active row per (user, scope):
--   idx_uhp_access_grants_user_module_active  (user_id, module)  WHERE deleted_at IS NULL
--   idx_crm_access_grants_user_tracker_active (user_id, tracker) WHERE deleted_at IS NULL
-- so there is no dedupe and no new index, and no table lock is needed.
--
-- 0) access_grants_writer_is_trusted(): who may write these tables at all: an
--    admin (auth.uid() with the admin role), the service role (JWT role
--    service_role, e.g. the routes' admin client, whose auth.uid() is NULL), or a
--    direct database session (no JWT claims and not PostgREST's authenticator
--    login, e.g. migrations and maintenance). Everyone else, anonymous callers
--    included, is refused by both triggers below with 42501 BEFORE any lock is
--    taken or any account is read, so the error never depends on whether the
--    target account exists. anon also loses INSERT/UPDATE/DELETE on both tables,
--    and anon and authenticated lose TRUNCATE (it skips row triggers and RLS).
-- 1) access_grants_person_lock(<scope column>): a BEFORE row trigger on both tables.
--    a) Two UPDATEs are allowed: a revoke (an active row gets a deleted_at) and
--       the issuer's account deletion (granted_by goes from a value to NULL via its
--       ON DELETE SET NULL foreign key, on an active or revoked row), each with
--       nothing else changing except updated_at. Moving a row, changing its scope,
--       id or created_at, setting granted_by to another value, reactivating it, or
--       any other change to a revoked row raises 55000. A re-grant is a new row with a new id,
--       so a person's id-based version token never repeats.
--    b) It takes the per-person advisory lock the set RPCs take first
--       ('<table>:' || user_id), so every writer serialises per person and nothing
--       can interleave between an RPC's version check and its writes (re-entrant
--       inside the RPC). A direct UPDATE locks its row before this trigger runs, so
--       it can deadlock with an RPC save on the same row; Postgres aborts one of them
--       (40P01), nothing is half-applied, and the routes report a conflict (409).
-- 2) crm_department_is_marketing(text): the ONE definition of the CRM department
--    rule (owner decisions 2026-12-15 and 2026-12-16): the trimmed department name
--    contains "marketing", case-insensitive. The owner accepted that this admits
--    names such as "Sales and Marketing Operations".
--    crm_directory_department(...) reproduces how public.employee_directory
--    (20261202000002) derives department_name from its three sources.
-- 3) crm_access_grants_require_eligible(): a BEFORE INSERT OR UPDATE trigger that
--    refuses any new active CRM grant unless the person is an active employee or
--    associate in Marketing. It is the write boundary: the set RPC, the legacy POST
--    (service role) and a direct PostgREST write by an admin all pass through it.
--    The decision uses ONLY values returned by its locking reads, in the writer's
--    transaction (no later unlocked read):
--      users row FOR UPDATE: role, status, account kind, department_id. FOR UPDATE
--        also conflicts with the FOR KEY SHARE lock a foreign-key check takes, so
--        no new employees row for this person can be inserted until we commit;
--      the department row FOR SHARE (soft-deleted or not): its name;
--      every employees row of the person FOR UPDATE (live or soft-deleted): their
--        department; this also blocks new internships for them (same FK rule);
--      every internships row of those employees FOR SHARE: status and department.
--    So nothing the decision depends on, nor any new row that could change it, can
--    commit until the grant does; an uncommitted change makes the grant wait and
--    then read the committed values. Soft-deletes, deletes and existing grants are
--    never checked. Errors: UA404 (no such active account), UA422 (not eligible).
-- 4) set_uhp_access_grants(p_user_id, p_expected_version, p_modules)
-- 5) set_crm_access_grants(p_user_id, p_expected_version, p_trackers)
--    Each sets one person's full set of active grants in one transaction. Both are
--    SECURITY INVOKER: the admin RLS policies on the tables stay the boundary, and
--    the summary audit row passes the actor-pinned audit_logs insert policy
--    (20261209000004).
--
-- Domain: every active row (deleted_at IS NULL). The module and tracker columns
-- are CHECK-constrained to the enum values, so no active row is out of domain.
--
-- Version token: md5 of the person's active rows, each formatted as
--   <grant id>:<module|tracker>
-- sorted by grant id (byte order) and joined with ','. The empty set is md5('').
-- apps/web/src/app/api/uhp/access-grants/_people.ts and
-- apps/web/src/app/api/crm/access-grants/_people.ts compute the same token for
-- GET ?view=people; keep them in step.
--
-- Eligibility is checked only when the set ADDS a scope, so removing access from
-- someone whose account has since changed always works:
--   UHP: employee or associate, status not terminated or inactive (the grant arm
--        of user_has_uhp_module_access), checked by the RPC.
--   CRM: employee or associate, status not terminated or inactive, and
--        crm_department_is_marketing(<directory department>), enforced by the
--        crm_access_grants_require_eligible trigger; the RPC maps its errors.
-- A target that is soft-deleted returns user_not_found.
--
-- Rollback (only if an RPC misbehaves):
--   DROP FUNCTION IF EXISTS public.set_uhp_access_grants(uuid, text, text[]);
--   DROP FUNCTION IF EXISTS public.set_crm_access_grants(uuid, text, text[]);
--   (keep the triggers: the eligibility trigger is the CRM department boundary)
-- =============================================================================

BEGIN;

-- Fail fast on a production push rather than queueing behind a long transaction.
SET LOCAL lock_timeout = '5s';

-- 0) Who may write the grant tables (see the header).
CREATE OR REPLACE FUNCTION public.access_grants_writer_is_trusted()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_jwt_role text := auth.role();
  v_has_claims boolean :=
    NULLIF(current_setting('request.jwt.claims', true), '') IS NOT NULL
    OR NULLIF(current_setting('request.jwt.claim.role', true), '') IS NOT NULL;
BEGIN
  IF v_actor IS NOT NULL THEN
    RETURN public.user_has_any_role(v_actor, ARRAY['admin', 'super_admin']::user_role[]);
  END IF;
  IF v_jwt_role = 'service_role' THEN
    RETURN true;
  END IF;
  -- No user and no service JWT: only a direct database session, never a request
  -- that came in through PostgREST (which always logs in as authenticator).
  RETURN NOT v_has_claims AND session_user <> 'authenticator';
END;
$$;

-- Every API role may run it: it only answers "may I write the grant tables?" about the
-- caller, and the triggers call it as the writer (person_lock is SECURITY INVOKER).
REVOKE ALL ON FUNCTION public.access_grants_writer_is_trusted() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.access_grants_writer_is_trusted() TO anon, authenticated, service_role;

COMMENT ON FUNCTION public.access_grants_writer_is_trusted() IS
  'True for an admin, the service role, or a direct database session (not PostgREST). Used by the access grant triggers to refuse everyone else before any lock or read.';

REVOKE INSERT, UPDATE, DELETE ON public.uhp_access_grants FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.crm_access_grants FROM anon;
-- TRUNCATE skips row triggers and RLS, so no API role keeps it (PostgREST cannot
-- issue it; this only closes the door for any other path).
REVOKE TRUNCATE ON public.uhp_access_grants FROM anon, authenticated;
REVOKE TRUNCATE ON public.crm_access_grants FROM anon, authenticated;

-- 1) Row guard shared by both tables. TG_ARGV[0] is the scope column (documentation
--    only: every column except deleted_at and updated_at is compared).
CREATE OR REPLACE FUNCTION public.access_grants_person_lock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- Refuse untrusted writers first: no lock, no read, the same error for any target.
  IF NOT public.access_grants_writer_is_trusted() THEN
    RAISE EXCEPTION 'permission denied for table %', TG_TABLE_NAME
      USING ERRCODE = '42501';
  END IF;

  -- a) Two UPDATEs are allowed; everything else raises 55000:
  --    - a revoke: an active row gets a deleted_at, nothing else changes;
  --    - the issuer's account being deleted: granted_by goes from a value to NULL
  --      (the ON DELETE SET NULL foreign key to auth.users), nothing else changes, on
  --      an active or revoked row alike.
  --    updated_at is ignored in both: the UHP table's set_updated_at trigger fires
  --    before this one.
  IF TG_OP = 'UPDATE' AND NOT (
    (
      OLD.deleted_at IS NULL
      AND NEW.deleted_at IS NOT NULL
      AND (to_jsonb(NEW) - 'deleted_at' - 'updated_at')
          = (to_jsonb(OLD) - 'deleted_at' - 'updated_at')
    )
    OR (
      OLD.granted_by IS NOT NULL
      AND NEW.granted_by IS NULL
      AND (to_jsonb(NEW) - 'granted_by' - 'updated_at')
          = (to_jsonb(OLD) - 'granted_by' - 'updated_at')
    )
  ) THEN
    RAISE EXCEPTION 'An access grant can only be revoked; grant again with a new row'
      USING ERRCODE = '55000';
  END IF;

  -- b) Per-person lock. An UPDATE cannot change user_id (a), so OLD.user_id is the person.
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    PERFORM pg_advisory_xact_lock(
      hashtextextended(TG_TABLE_NAME || ':' || OLD.user_id::text, 0)
    );
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended(TG_TABLE_NAME || ':' || NEW.user_id::text, 0)
  );
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.access_grants_person_lock() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.access_grants_person_lock() FROM anon;

COMMENT ON FUNCTION public.access_grants_person_lock() IS
  'BEFORE row trigger for per-person access grant tables. Refuses untrusted writers (42501) before anything else, allows an UPDATE only as a revoke of an active row or as granted_by becoming NULL when the issuer is deleted (else 55000), and takes the advisory lock hashtextextended(<table> || '':'' || user_id, 0) that the table''s set_*_access_grants RPC takes, so every writer serialises per person.';

DROP TRIGGER IF EXISTS trg_uhp_access_grants_person_lock ON public.uhp_access_grants;
CREATE TRIGGER trg_uhp_access_grants_person_lock
  BEFORE INSERT OR UPDATE OR DELETE ON public.uhp_access_grants
  FOR EACH ROW
  EXECUTE FUNCTION public.access_grants_person_lock('module');

DROP TRIGGER IF EXISTS trg_crm_access_grants_person_lock ON public.crm_access_grants;
CREATE TRIGGER trg_crm_access_grants_person_lock
  BEFORE INSERT OR UPDATE OR DELETE ON public.crm_access_grants
  FOR EACH ROW
  EXECUTE FUNCTION public.access_grants_person_lock('tracker');

-- 2) The CRM department rule, defined once. Change only this function if the
--    accepted department names change.
CREATE OR REPLACE FUNCTION public.crm_department_is_marketing(p_department text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT strpos(lower(btrim(COALESCE(p_department, ''))), 'marketing') > 0;
$$;

REVOKE ALL ON FUNCTION public.crm_department_is_marketing(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.crm_department_is_marketing(text) FROM anon;
REVOKE ALL ON FUNCTION public.crm_department_is_marketing(text) FROM authenticated;

COMMENT ON FUNCTION public.crm_department_is_marketing(text) IS
  'The CRM access department rule (owner decisions 2026-12-15 and 2026-12-16): true when the trimmed department name contains "marketing", case-insensitive. Used only by crm_access_grants_require_eligible.';

-- The directory's department_name for one (account department, employee
-- department, internship department) combination, exactly as
-- public.employee_directory (20261202000002) computes it. Keep in step with that view.
CREATE OR REPLACE FUNCTION public.crm_directory_department(
  p_account_department text,
  p_employee_department text,
  p_internship_department text
)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(
    CASE
      WHEN p_account_department IN ('SFO', 'Property Development', 'SN International Group', 'Property Investment', 'Others')
        THEN NULL
      ELSE p_account_department
    END,
    CASE
      WHEN p_employee_department IN ('SFO', 'Property Development', 'SN International Group', 'Property Investment', 'Others', 'Unassigned', 'Assigned Department')
        THEN NULL
      ELSE NULLIF(BTRIM(p_employee_department), '')
    END,
    CASE
      WHEN p_internship_department IN ('SFO', 'Property Development', 'SN International Group', 'Property Investment', 'Others', 'Unassigned', 'Assigned Department')
        THEN NULL
      ELSE NULLIF(BTRIM(p_internship_department), '')
    END
  );
$$;

REVOKE ALL ON FUNCTION public.crm_directory_department(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.crm_directory_department(text, text, text) FROM anon;
REVOKE ALL ON FUNCTION public.crm_directory_department(text, text, text) FROM authenticated;

-- 3) CRM eligibility at the write boundary. SECURITY DEFINER so it can read and
--    row-lock the person's account, employee and internship rows whatever the
--    caller's RLS (it returns nothing and only raises, and refuses untrusted
--    writers before reading anything). Callers cannot run it directly: it is a
--    trigger function.
CREATE OR REPLACE FUNCTION public.crm_access_grants_require_eligible()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role text;
  v_status text;
  v_account_kind text;
  v_deleted_at timestamptz;
  v_department_id uuid;
  v_department_name text;
  v_department_deleted_at timestamptz;
  v_employee record;
  v_internship record;
  v_employee_rows integer := 0;
  v_active_internships integer;
  v_eligible boolean := false;
BEGIN
  -- Refuse untrusted writers first: no lock, no read, the same error for any target.
  -- (access_grants_person_lock, which fires first, refuses them too.)
  IF NOT public.access_grants_writer_is_trusted() THEN
    RAISE EXCEPTION 'permission denied for table %', TG_TABLE_NAME
      USING ERRCODE = '42501';
  END IF;

  -- Only a row that becomes active for a person and tracker is checked: an insert, or
  -- an update that would reactivate or move a row (access_grants_person_lock already
  -- refuses those; this stays correct if that rule is ever relaxed).
  IF NEW.deleted_at IS NOT NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
    AND OLD.deleted_at IS NULL
    AND NEW.user_id IS NOT DISTINCT FROM OLD.user_id
    AND NEW.tracker IS NOT DISTINCT FROM OLD.tracker THEN
    RETURN NEW;
  END IF;

  -- Every value below comes from a locking read (see the header), never a later read.
  SELECT u.role::text, u.status::text, u.account_kind::text, u.deleted_at, u.department_id
  INTO v_role, v_status, v_account_kind, v_deleted_at, v_department_id
  FROM public.users u
  WHERE u.id = NEW.user_id
  FOR UPDATE;

  IF NOT FOUND OR v_deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'CRM access target not found'
      USING ERRCODE = 'UA404';
  END IF;

  IF v_department_id IS NOT NULL THEN
    SELECT d.name, d.deleted_at
    INTO v_department_name, v_department_deleted_at
    FROM public.departments d
    WHERE d.id = v_department_id
    FOR SHARE;
    IF v_department_deleted_at IS NOT NULL THEN
      v_department_name := NULL;
    END IF;
  END IF;

  -- The directory has one row per live employee row and active internship (or one
  -- row with no employee). Eligible when any of those rows is Marketing.
  FOR v_employee IN
    SELECT e.id, e.department, e.deleted_at
    FROM public.employees e
    WHERE e.user_id = NEW.user_id
    ORDER BY e.id
    FOR UPDATE
  LOOP
    v_employee_rows := v_employee_rows + 1;
    v_active_internships := 0;
    FOR v_internship IN
      SELECT i.department, i.status::text AS status
      FROM public.internships i
      WHERE i.employee_id = v_employee.id
      ORDER BY i.id
      FOR SHARE
    LOOP
      IF v_employee.deleted_at IS NULL AND v_internship.status = 'active' THEN
        v_active_internships := v_active_internships + 1;
        IF public.crm_department_is_marketing(public.crm_directory_department(
          v_department_name, v_employee.department, v_internship.department)) THEN
          v_eligible := true;
        END IF;
      END IF;
    END LOOP;
    IF v_employee.deleted_at IS NULL
      AND v_active_internships = 0
      AND public.crm_department_is_marketing(public.crm_directory_department(
        v_department_name, v_employee.department, NULL)) THEN
      v_eligible := true;
    END IF;
  END LOOP;

  IF v_employee_rows = 0
    AND public.crm_department_is_marketing(public.crm_directory_department(
      v_department_name, NULL, NULL)) THEN
    v_eligible := true;
  END IF;

  IF v_account_kind IS DISTINCT FROM 'workforce'
    OR v_role NOT IN ('employee', 'associate')
    OR v_status IN ('terminated', 'inactive')
    OR NOT v_eligible THEN
    RAISE EXCEPTION 'CRM access target is not eligible'
      USING ERRCODE = 'UA422';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.crm_access_grants_require_eligible() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.crm_access_grants_require_eligible() FROM anon;
REVOKE ALL ON FUNCTION public.crm_access_grants_require_eligible() FROM authenticated;

COMMENT ON FUNCTION public.crm_access_grants_require_eligible() IS
  'BEFORE INSERT OR UPDATE trigger on crm_access_grants: a new active grant requires an active workforce employee or associate in Marketing (crm_department_is_marketing over crm_directory_department), decided only from rows it has locked (users and employees FOR UPDATE, department and internships FOR SHARE). Raises 42501 (untrusted writer), UA404 (no such active account) or UA422 (not eligible).';

-- Named to sort after trg_crm_access_grants_person_lock, so the person lock is
-- taken first (triggers fire in name order).
DROP TRIGGER IF EXISTS trg_crm_access_grants_require_eligible ON public.crm_access_grants;
CREATE TRIGGER trg_crm_access_grants_require_eligible
  BEFORE INSERT OR UPDATE ON public.crm_access_grants
  FOR EACH ROW
  EXECUTE FUNCTION public.crm_access_grants_require_eligible();

-- 4) UHP: atomic per-person set of modules.
CREATE OR REPLACE FUNCTION public.set_uhp_access_grants(
  p_user_id uuid,
  p_expected_version text,
  p_modules text[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_version text;
  v_adds boolean;
  v_role text;
  v_status text;
  v_found boolean;
  v_added text[] := ARRAY[]::text[];
  v_removed text[] := ARRAY[]::text[];
  v_scopes text[];
BEGIN
  -- Admins only. RLS would also refuse the writes; this gives a clean 42501.
  IF v_actor IS NULL
    OR NOT public.user_has_any_role(v_actor, ARRAY['admin', 'super_admin']::user_role[]) THEN
    RAISE EXCEPTION 'Only admins can manage UHP access'
      USING ERRCODE = '42501';
  END IF;

  -- Shape: a one-dimensional array of distinct, non-null values (the route
  -- validates the same with Zod). Each check is its own statement.
  IF p_user_id IS NULL OR p_expected_version IS NULL OR p_modules IS NULL THEN
    RETURN jsonb_build_object('error', 'invalid_request');
  END IF;

  IF COALESCE(array_ndims(p_modules), 1) <> 1 THEN
    RETURN jsonb_build_object('error', 'invalid_request');
  END IF;

  IF array_position(p_modules, NULL) IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'invalid_request');
  END IF;

  IF (SELECT count(*) <> count(DISTINCT m) FROM unnest(p_modules) AS m) THEN
    RETURN jsonb_build_object('error', 'invalid_request');
  END IF;

  -- Serialise saves (and every other writer) for this person.
  PERFORM pg_advisory_xact_lock(
    hashtextextended('uhp_access_grants:' || p_user_id::text, 0)
  );

  -- Version check, read after the lock: a save that waited sees the committed
  -- result of the one before it and is refused as stale.
  SELECT md5(COALESCE(string_agg(
      g.id::text || ':' || g.module,
      ',' ORDER BY g.id::text COLLATE "C"), ''))
  INTO v_version
  FROM public.uhp_access_grants g
  WHERE g.user_id = p_user_id
    AND g.deleted_at IS NULL;

  IF v_version IS DISTINCT FROM p_expected_version THEN
    RETURN jsonb_build_object('error', 'stale');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM unnest(p_modules) AS m
    WHERE m NOT IN ('client_tracker', 'portal_reminders', 'volume_points')
  ) THEN
    RETURN jsonb_build_object('error', 'unknown_scope');
  END IF;

  -- Eligibility only when the set adds a module.
  SELECT EXISTS (
    SELECT 1
    FROM unnest(p_modules) AS m
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.uhp_access_grants g
      WHERE g.user_id = p_user_id
        AND g.module = m
        AND g.deleted_at IS NULL
    )
  )
  INTO v_adds;

  IF v_adds THEN
    SELECT true, u.role::text, u.status::text
    INTO v_found, v_role, v_status
    FROM public.users u
    WHERE u.id = p_user_id
      AND u.deleted_at IS NULL;

    IF v_found IS NULL THEN
      RETURN jsonb_build_object('error', 'user_not_found');
    END IF;

    IF v_role IS NULL
      OR v_role NOT IN ('employee', 'associate')
      OR v_status IS NULL
      OR v_status IN ('terminated', 'inactive') THEN
      RETURN jsonb_build_object('error', 'ineligible_user');
    END IF;
  END IF;

  -- Writes. Nothing above wrote, so every early return leaves no change.
  WITH removed AS (
    UPDATE public.uhp_access_grants g
    SET deleted_at = now(),
        updated_at = now()
    WHERE g.user_id = p_user_id
      AND g.deleted_at IS NULL
      AND NOT (g.module = ANY (p_modules))
    RETURNING g.module
  )
  SELECT COALESCE(array_agg(DISTINCT module ORDER BY module), ARRAY[]::text[])
  INTO v_removed
  FROM removed;

  WITH inserted AS (
    INSERT INTO public.uhp_access_grants (user_id, module, granted_by)
    SELECT p_user_id, m, v_actor
    FROM unnest(p_modules) AS m
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.uhp_access_grants g
      WHERE g.user_id = p_user_id
        AND g.module = m
        AND g.deleted_at IS NULL
    )
    RETURNING module
  )
  SELECT COALESCE(array_agg(module ORDER BY module), ARRAY[]::text[])
  INTO v_added
  FROM inserted;

  -- One summary audit row per save that changed something: scope keys only.
  IF cardinality(v_added) > 0 OR cardinality(v_removed) > 0 THEN
    INSERT INTO public.audit_logs (
      table_name,
      record_id,
      operation,
      performed_by,
      action,
      metadata
    )
    VALUES (
      'uhp_access_grants',
      p_user_id,
      'UPDATE',
      v_actor,
      'set_uhp_access_grants',
      jsonb_build_object(
        'added_modules', to_jsonb(v_added),
        'removed_modules', to_jsonb(v_removed)
      )
    );
  END IF;

  -- The new version and the person's active modules.
  SELECT
    md5(COALESCE(string_agg(
      g.id::text || ':' || g.module,
      ',' ORDER BY g.id::text COLLATE "C"), '')),
    COALESCE(array_agg(g.module ORDER BY g.module), ARRAY[]::text[])
  INTO v_version, v_scopes
  FROM public.uhp_access_grants g
  WHERE g.user_id = p_user_id
    AND g.deleted_at IS NULL;

  RETURN jsonb_build_object('version', v_version, 'scopes', to_jsonb(v_scopes));
END;
$$;

REVOKE ALL ON FUNCTION public.set_uhp_access_grants(uuid, text, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.set_uhp_access_grants(uuid, text, text[]) FROM anon;
GRANT EXECUTE ON FUNCTION public.set_uhp_access_grants(uuid, text, text[]) TO authenticated;

COMMENT ON FUNCTION public.set_uhp_access_grants(uuid, text, text[]) IS
  'Admin only. Atomically sets one person''s active UHP module grants against a version token, under a per-person advisory lock, and writes one summary audit row. Eligibility (employee/associate, not terminated/inactive) is checked only when adding. SECURITY INVOKER: RLS applies.';

-- 5) CRM: atomic per-person set of trackers.
CREATE OR REPLACE FUNCTION public.set_crm_access_grants(
  p_user_id uuid,
  p_expected_version text,
  p_trackers text[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_version text;
  v_added text[] := ARRAY[]::text[];
  v_removed text[] := ARRAY[]::text[];
  v_scopes text[];
BEGIN
  IF v_actor IS NULL
    OR NOT public.user_has_any_role(v_actor, ARRAY['admin', 'super_admin']::user_role[]) THEN
    RAISE EXCEPTION 'Only admins can manage CRM access'
      USING ERRCODE = '42501';
  END IF;

  IF p_user_id IS NULL OR p_expected_version IS NULL OR p_trackers IS NULL THEN
    RETURN jsonb_build_object('error', 'invalid_request');
  END IF;

  IF COALESCE(array_ndims(p_trackers), 1) <> 1 THEN
    RETURN jsonb_build_object('error', 'invalid_request');
  END IF;

  IF array_position(p_trackers, NULL) IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'invalid_request');
  END IF;

  IF (SELECT count(*) <> count(DISTINCT t) FROM unnest(p_trackers) AS t) THEN
    RETURN jsonb_build_object('error', 'invalid_request');
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended('crm_access_grants:' || p_user_id::text, 0)
  );

  SELECT md5(COALESCE(string_agg(
      g.id::text || ':' || g.tracker,
      ',' ORDER BY g.id::text COLLATE "C"), ''))
  INTO v_version
  FROM public.crm_access_grants g
  WHERE g.user_id = p_user_id
    AND g.deleted_at IS NULL;

  IF v_version IS DISTINCT FROM p_expected_version THEN
    RETURN jsonb_build_object('error', 'stale');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM unnest(p_trackers) AS t
    WHERE t NOT IN ('meta_leads', 'google_ads_leads', 'sn_tech_inquiries')
  ) THEN
    RETURN jsonb_build_object('error', 'unknown_scope');
  END IF;

  -- Writes. Eligibility for every added tracker is enforced by the
  -- crm_access_grants_require_eligible trigger (only inserts are checked, so
  -- removing access always works). Its errors roll back this whole block, so a
  -- refused save leaves no change.
  BEGIN
    -- crm_access_grants has no updated_at trigger, so the writes set it.
    WITH removed AS (
      UPDATE public.crm_access_grants g
      SET deleted_at = now(),
          updated_at = now()
      WHERE g.user_id = p_user_id
        AND g.deleted_at IS NULL
        AND NOT (g.tracker = ANY (p_trackers))
      RETURNING g.tracker
    )
    SELECT COALESCE(array_agg(DISTINCT tracker ORDER BY tracker), ARRAY[]::text[])
    INTO v_removed
    FROM removed;

    WITH inserted AS (
      INSERT INTO public.crm_access_grants (user_id, tracker, granted_by, updated_at)
      SELECT p_user_id, t, v_actor, now()
      FROM unnest(p_trackers) AS t
      WHERE NOT EXISTS (
        SELECT 1
        FROM public.crm_access_grants g
        WHERE g.user_id = p_user_id
          AND g.tracker = t
          AND g.deleted_at IS NULL
      )
      RETURNING tracker
    )
    SELECT COALESCE(array_agg(tracker ORDER BY tracker), ARRAY[]::text[])
    INTO v_added
    FROM inserted;

    IF cardinality(v_added) > 0 OR cardinality(v_removed) > 0 THEN
      INSERT INTO public.audit_logs (
        table_name,
        record_id,
        operation,
        performed_by,
        action,
        metadata
      )
      VALUES (
        'crm_access_grants',
        p_user_id,
        'UPDATE',
        v_actor,
        'set_crm_access_grants',
        jsonb_build_object(
          'added_trackers', to_jsonb(v_added),
          'removed_trackers', to_jsonb(v_removed)
        )
      );
    END IF;
  EXCEPTION
    WHEN SQLSTATE 'UA404' THEN
      RETURN jsonb_build_object('error', 'user_not_found');
    WHEN SQLSTATE 'UA422' THEN
      RETURN jsonb_build_object('error', 'ineligible_user');
  END;

  SELECT
    md5(COALESCE(string_agg(
      g.id::text || ':' || g.tracker,
      ',' ORDER BY g.id::text COLLATE "C"), '')),
    COALESCE(array_agg(g.tracker ORDER BY g.tracker), ARRAY[]::text[])
  INTO v_version, v_scopes
  FROM public.crm_access_grants g
  WHERE g.user_id = p_user_id
    AND g.deleted_at IS NULL;

  RETURN jsonb_build_object('version', v_version, 'scopes', to_jsonb(v_scopes));
END;
$$;

REVOKE ALL ON FUNCTION public.set_crm_access_grants(uuid, text, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.set_crm_access_grants(uuid, text, text[]) FROM anon;
GRANT EXECUTE ON FUNCTION public.set_crm_access_grants(uuid, text, text[]) TO authenticated;

COMMENT ON FUNCTION public.set_crm_access_grants(uuid, text, text[]) IS
  'Admin only. Atomically sets one person''s active CRM tracker grants against a version token, under a per-person advisory lock, and writes one summary audit row. Eligibility (an active employee/associate in Marketing) is enforced on adds by the crm_access_grants_require_eligible trigger. SECURITY INVOKER: RLS applies.';

COMMIT;
