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
-- 1) access_grants_person_lock(): a BEFORE row trigger on both tables that takes
--    the per-person advisory lock the RPCs take first ('<table>:' || user_id).
--    Every writer (the RPC, the existing POST/DELETE routes, an admin through
--    PostgREST, purge_directory_user) therefore serialises per person, so nothing
--    can interleave between an RPC's version check and its writes. The lock is
--    re-entrant inside the RPC. A direct UPDATE locks its row before this trigger
--    runs, so it can deadlock with an RPC save on the same row; Postgres then
--    aborts one of them (40P01), nothing is half-applied, and the PUT route
--    reports a conflict (409).
-- 2) set_uhp_access_grants(p_user_id, p_expected_version, p_modules)
-- 3) set_crm_access_grants(p_user_id, p_expected_version, p_trackers)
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
--        of user_has_uhp_module_access).
--   CRM: employee or associate, in the Marketing department (owner decision
--        2026-12-15; the same rule as the access picker: the directory's
--        department_name contains "marketing", case-insensitive).
-- A target that is soft-deleted (hidden from admins by RLS on public.users)
-- returns user_not_found.
--
-- Rollback (only if an RPC misbehaves):
--   DROP FUNCTION IF EXISTS public.set_uhp_access_grants(uuid, text, text[]);
--   DROP FUNCTION IF EXISTS public.set_crm_access_grants(uuid, text, text[]);
--   (keep the person-lock triggers: they only serialise writers)
-- =============================================================================

BEGIN;

-- Fail fast on a production push rather than queueing behind a long transaction.
SET LOCAL lock_timeout = '5s';

-- 1) Per-person writer lock, shared by both tables. The key is the table name and
--    the person, exactly the key the set RPC for that table takes.
CREATE OR REPLACE FUNCTION public.access_grants_person_lock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    PERFORM pg_advisory_xact_lock(
      hashtextextended(TG_TABLE_NAME || ':' || OLD.user_id::text, 0)
    );
  END IF;

  IF TG_OP = 'INSERT'
    OR (TG_OP = 'UPDATE' AND NEW.user_id IS DISTINCT FROM OLD.user_id) THEN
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
  'BEFORE row trigger for per-person access grant tables: takes the advisory lock hashtextextended(<table> || '':'' || user_id, 0) that the table''s set_*_access_grants RPC takes, so every writer serialises per person.';

DROP TRIGGER IF EXISTS trg_uhp_access_grants_person_lock ON public.uhp_access_grants;
CREATE TRIGGER trg_uhp_access_grants_person_lock
  BEFORE INSERT OR UPDATE OR DELETE ON public.uhp_access_grants
  FOR EACH ROW
  EXECUTE FUNCTION public.access_grants_person_lock();

DROP TRIGGER IF EXISTS trg_crm_access_grants_person_lock ON public.crm_access_grants;
CREATE TRIGGER trg_crm_access_grants_person_lock
  BEFORE INSERT OR UPDATE OR DELETE ON public.crm_access_grants
  FOR EACH ROW
  EXECUTE FUNCTION public.access_grants_person_lock();

-- 2) UHP: atomic per-person set of modules.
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

-- 3) CRM: atomic per-person set of trackers.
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
  v_adds boolean;
  v_role text;
  v_found boolean;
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

  SELECT EXISTS (
    SELECT 1
    FROM unnest(p_trackers) AS t
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.crm_access_grants g
      WHERE g.user_id = p_user_id
        AND g.tracker = t
        AND g.deleted_at IS NULL
    )
  )
  INTO v_adds;

  IF v_adds THEN
    SELECT true, u.role::text
    INTO v_found, v_role
    FROM public.users u
    WHERE u.id = p_user_id
      AND u.deleted_at IS NULL;

    IF v_found IS NULL THEN
      RETURN jsonb_build_object('error', 'user_not_found');
    END IF;

    IF v_role IS NULL OR v_role NOT IN ('employee', 'associate') THEN
      RETURN jsonb_build_object('error', 'ineligible_user');
    END IF;

    -- Marketing department only (owner decision 2026-12-15), read from the same
    -- directory view, and with the same rule, as the access picker.
    IF NOT EXISTS (
      SELECT 1
      FROM public.employee_directory d
      WHERE d.user_id = p_user_id
        AND lower(COALESCE(d.department_name, '')) LIKE '%marketing%'
    ) THEN
      RETURN jsonb_build_object('error', 'ineligible_user');
    END IF;
  END IF;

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
  'Admin only. Atomically sets one person''s active CRM tracker grants against a version token, under a per-person advisory lock, and writes one summary audit row. Eligibility (employee/associate in the Marketing department) is checked only when adding. SECURITY INVOKER: RLS applies.';

COMMIT;
