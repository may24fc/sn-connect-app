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
-- 1) access_grants_person_lock(<scope column>): a BEFORE row trigger on both tables.
--    a) Grants are immutable apart from soft-deletion: an UPDATE may not change the
--       person or the scope, nor bring a soft-deleted row back. A re-grant is a new
--       row with a new id, so a person's id-based version token never repeats.
--    b) For admins, the service role and direct database sessions it takes the
--       per-person advisory lock the set RPCs take first ('<table>:' || user_id), so
--       every writer serialises per person and nothing can interleave between an RPC's
--       version check and its writes (re-entrant inside the RPC). A signed-in
--       non-admin takes no lock: RLS refuses the write after the BEFORE triggers.
--    A direct UPDATE locks its row before this trigger runs, so it can deadlock with
--    an RPC save on the same row; Postgres aborts one of them (40P01), nothing is
--    half-applied, and the routes report a conflict (409).
-- 2) crm_department_is_marketing(text): the ONE definition of the CRM department
--    rule (owner decisions 2026-12-15 and 2026-12-16): the trimmed department name
--    contains "marketing", case-insensitive. The owner accepted that this admits
--    names such as "Sales and Marketing Operations".
-- 3) crm_access_grants_require_eligible(): a BEFORE INSERT OR UPDATE trigger that
--    refuses any new active CRM grant (insert, or an update that would reactivate or
--    move a row) unless the person is an active employee or associate in Marketing.
--    It is the write boundary: the set RPC, the legacy POST (service role) and a
--    direct PostgREST write by an admin all pass through it. It reads the person
--    with FOR SHARE row locks (users, their department, employees, internships) in
--    the writer's transaction, so a department transfer, role or status change
--    cannot commit between the check and the insert. Soft-deletes, deletes and
--    existing grants are never checked. Errors: UA404 (no such active account),
--    UA422 (not eligible).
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

-- 1) Row guard shared by both tables. TG_ARGV[0] is the scope column.
CREATE OR REPLACE FUNCTION public.access_grants_person_lock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_scope_column text := TG_ARGV[0];
  v_actor uuid := auth.uid();
BEGIN
  -- a) Immutable apart from soft-deletion.
  IF TG_OP = 'UPDATE' AND (
    NEW.user_id IS DISTINCT FROM OLD.user_id
    OR (to_jsonb(NEW) ->> v_scope_column) IS DISTINCT FROM (to_jsonb(OLD) ->> v_scope_column)
    OR (OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL)
  ) THEN
    RAISE EXCEPTION 'Access grants cannot be moved or reactivated; grant again with a new row'
      USING ERRCODE = '55000';
  END IF;

  -- b) A signed-in non-admin is refused by RLS after this trigger: take no lock.
  IF v_actor IS NOT NULL
    AND NOT public.user_has_any_role(v_actor, ARRAY['admin', 'super_admin']::user_role[]) THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    PERFORM pg_advisory_xact_lock(
      hashtextextended(TG_TABLE_NAME || ':' || OLD.user_id::text, 0)
    );
  END IF;

  IF TG_OP = 'INSERT' THEN
    PERFORM pg_advisory_xact_lock(
      hashtextextended(TG_TABLE_NAME || ':' || NEW.user_id::text, 0)
    );
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.access_grants_person_lock() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.access_grants_person_lock() FROM anon;

COMMENT ON FUNCTION public.access_grants_person_lock() IS
  'BEFORE row trigger for per-person access grant tables (argument: the scope column). Refuses updates that move or reactivate a grant, and for admins, the service role and direct sessions takes the advisory lock hashtextextended(<table> || '':'' || user_id, 0) that the table''s set_*_access_grants RPC takes, so every writer serialises per person.';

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

-- 3) CRM eligibility at the write boundary. SECURITY DEFINER so it can read and
--    row-lock the person's account, employee and internship rows whatever the
--    caller's RLS (it returns nothing and only raises). Callers cannot run it
--    directly: it is a trigger function.
CREATE OR REPLACE FUNCTION public.crm_access_grants_require_eligible()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_role text;
  v_status text;
  v_deleted_at timestamptz;
  v_department_id uuid;
BEGIN
  -- Only a row that becomes active for a person and tracker is checked: an insert,
  -- or an update that reactivates or moves a row (access_grants_person_lock already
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

  -- A signed-in non-admin is refused by RLS after this trigger: read nothing.
  IF v_actor IS NOT NULL
    AND NOT public.user_has_any_role(v_actor, ARRAY['admin', 'super_admin']::user_role[]) THEN
    RETURN NEW;
  END IF;

  -- Lock the person, then everything the directory derives the department from,
  -- so none of it can change until this transaction ends. FOR SHARE waits for an
  -- uncommitted change and then reads the committed row.
  SELECT u.role::text, u.status::text, u.deleted_at, u.department_id
  INTO v_role, v_status, v_deleted_at, v_department_id
  FROM public.users u
  WHERE u.id = NEW.user_id
  FOR SHARE;

  IF NOT FOUND OR v_deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'CRM access target not found'
      USING ERRCODE = 'UA404';
  END IF;

  PERFORM 1 FROM public.departments d WHERE d.id = v_department_id FOR SHARE;
  PERFORM 1 FROM public.employees e WHERE e.user_id = NEW.user_id FOR SHARE;
  PERFORM 1
  FROM public.internships i
  JOIN public.employees e ON e.id = i.employee_id
  WHERE e.user_id = NEW.user_id
  FOR SHARE OF i;

  IF v_role NOT IN ('employee', 'associate')
    OR v_status IN ('terminated', 'inactive')
    OR NOT EXISTS (
      SELECT 1
      FROM public.employee_directory d
      WHERE d.user_id = NEW.user_id
        AND public.crm_department_is_marketing(d.department_name)
    ) THEN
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
  'BEFORE INSERT OR UPDATE trigger on crm_access_grants: a new active grant requires an active employee or associate in Marketing (crm_department_is_marketing), read under FOR SHARE row locks. Raises UA404 (no such active account) or UA422 (not eligible).';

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
