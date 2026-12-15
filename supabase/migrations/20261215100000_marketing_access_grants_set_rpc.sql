-- =============================================================================
-- Marketing access grants: dedupe, one active row per (user, platform), and an
-- atomic per-person "set" RPC for the unified access manager.
-- =============================================================================
-- Plan: docs/features/unified-access-manager/plan.md ("Migrations and RLS", PR1).
--
-- 1) Dedupe. The policies grant access through EXISTS over active rows, so the
--    effective permission of duplicate active rows for one (user, platform) is
--    the OR of their flags. The newest row takes the OR'd flags and the others
--    are soft-deleted, so nobody's effective access changes.
-- 2) A partial unique index then stops new duplicates (the route's
--    check-then-insert race). Rows with a NULL platform_id grant nothing in any
--    policy and are left alone.
-- 3) set_marketing_access_grants(p_user_id, p_expected_version, p_grants) sets
--    one person's full set of in-domain grants in one transaction. It is
--    SECURITY INVOKER: RLS on marketing_access_grants stays the boundary, the
--    row audit trigger records the real auth.uid(), and the summary audit row
--    passes the actor-pinned audit_logs insert policy (20261209000004).
--
-- Domain: active rows (deleted_at IS NULL) whose platform is active
-- (marketing_platforms.deleted_at IS NULL). Rows on soft-deleted platforms and
-- NULL-platform rows are never read into the version, never changed.
--
-- Version token: md5 of the in-domain rows, each formatted as
--   <grant id>:<platform id>:<can_submit 0|1><can_view_overview 0|1>
-- sorted by grant id (byte order) and joined with ','. The empty set is md5('').
-- apps/web/src/app/api/marketing/access-grants/_people.ts computes the same token
-- for GET ?view=people; keep the two in step.
--
-- Every writer serialises per person: a BEFORE row trigger takes the same
-- per-person advisory lock the RPC takes, so a direct PostgREST write (RLS lets
-- admins write the table) cannot interleave with an RPC save between its
-- version check and its writes. The lock is re-entrant inside the RPC.
--
-- Rollback (only if the RPC itself misbehaves; keep the index and the dedupe):
--   DROP FUNCTION IF EXISTS public.set_marketing_access_grants(uuid, text, jsonb);
--   (keep trg_marketing_access_grants_person_lock: it only serialises writers)
-- =============================================================================

BEGIN;

-- Fail fast on a production push rather than queueing behind the index build's lock.
SET LOCAL lock_timeout = '5s';

-- Block every other writer from the dedupe until the unique index exists. The
-- dedupe computes the merged flags and picks the rows to soft-delete in separate
-- statements; without this lock a concurrent grant insert or flag change between
-- them could be soft-deleted without its flags being merged (someone could lose
-- submit access), or could create a duplicate the index build then rejects.
-- SHARE ROW EXCLUSIVE excludes all writes but still allows reads, and is held
-- until COMMIT, after the index and the trigger are in place.
LOCK TABLE public.marketing_access_grants IN SHARE ROW EXCLUSIVE MODE;

-- 1) Dedupe active (user, platform) pairs, keeping effective access.
DO $$
DECLARE
  v_merged integer := 0;
  v_soft_deleted integer := 0;
BEGIN
  WITH ranked AS (
    SELECT
      g.id,
      row_number() OVER w AS rn,
      count(*) OVER w AS n,
      bool_or(g.can_submit) OVER w AS any_submit,
      bool_or(g.can_view_overview) OVER w AS any_overview
    FROM public.marketing_access_grants g
    WHERE g.deleted_at IS NULL
      AND g.platform_id IS NOT NULL
    WINDOW w AS (
      PARTITION BY g.user_id, g.platform_id
      ORDER BY g.created_at DESC, g.id DESC
      ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
    )
  )
  UPDATE public.marketing_access_grants g
  SET can_submit = r.any_submit,
      can_view_overview = r.any_overview
  FROM ranked r
  WHERE g.id = r.id
    AND r.n > 1
    AND r.rn = 1
    AND (g.can_submit IS DISTINCT FROM r.any_submit
      OR g.can_view_overview IS DISTINCT FROM r.any_overview);
  GET DIAGNOSTICS v_merged = ROW_COUNT;

  WITH ranked AS (
    SELECT
      g.id,
      row_number() OVER (
        PARTITION BY g.user_id, g.platform_id
        ORDER BY g.created_at DESC, g.id DESC
      ) AS rn
    FROM public.marketing_access_grants g
    WHERE g.deleted_at IS NULL
      AND g.platform_id IS NOT NULL
  )
  UPDATE public.marketing_access_grants g
  SET deleted_at = now()
  FROM ranked r
  WHERE g.id = r.id
    AND r.rn > 1;
  GET DIAGNOSTICS v_soft_deleted = ROW_COUNT;

  RAISE NOTICE 'marketing_access_grants dedupe: % kept rows took OR''d flags, % duplicate rows soft-deleted',
    v_merged, v_soft_deleted;
END;
$$;

-- 2) One active row per (user, platform).
CREATE UNIQUE INDEX IF NOT EXISTS uq_marketing_access_grants_active_user_platform
  ON public.marketing_access_grants (user_id, platform_id)
  WHERE deleted_at IS NULL AND platform_id IS NOT NULL;

-- 3) Every write to a person's grants takes that person's advisory lock, the same
--    key set_marketing_access_grants takes first. Direct writers (an admin
--    through PostgREST, a maintenance function) therefore wait for an RPC save
--    in progress and vice versa, so the RPC's version check and its writes see no
--    interleaved change. pg_advisory_xact_lock is re-entrant in one transaction.
--    A direct UPDATE locks its row before this trigger runs, so a direct write and
--    an RPC save on the same row can deadlock; Postgres then aborts one of them
--    (40P01) and nothing is half-applied. The PUT route reports that as a conflict.
CREATE OR REPLACE FUNCTION public.marketing_access_grants_person_lock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    PERFORM pg_advisory_xact_lock(
      hashtextextended('marketing_access_grants:' || OLD.user_id::text, 0)
    );
  END IF;

  IF TG_OP = 'INSERT'
    OR (TG_OP = 'UPDATE' AND NEW.user_id IS DISTINCT FROM OLD.user_id) THEN
    PERFORM pg_advisory_xact_lock(
      hashtextextended('marketing_access_grants:' || NEW.user_id::text, 0)
    );
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.marketing_access_grants_person_lock() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.marketing_access_grants_person_lock() FROM anon;

DROP TRIGGER IF EXISTS trg_marketing_access_grants_person_lock ON public.marketing_access_grants;
CREATE TRIGGER trg_marketing_access_grants_person_lock
  BEFORE INSERT OR UPDATE OR DELETE ON public.marketing_access_grants
  FOR EACH ROW
  EXECUTE FUNCTION public.marketing_access_grants_person_lock();

-- 4) Atomic per-person set.
CREATE OR REPLACE FUNCTION public.set_marketing_access_grants(
  p_user_id uuid,
  p_expected_version text,
  p_grants jsonb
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
  v_added uuid[] := ARRAY[]::uuid[];
  v_removed uuid[] := ARRAY[]::uuid[];
  v_updated jsonb := '[]'::jsonb;
  v_duplicates integer := 0;
  v_grants jsonb;
BEGIN
  -- 1. Admins only. RLS would also refuse the writes; this gives a clean 42501.
  IF v_actor IS NULL
    OR NOT public.user_has_any_role(v_actor, ARRAY['admin', 'super_admin']::user_role[]) THEN
    RAISE EXCEPTION 'Only admins can manage marketing access'
      USING ERRCODE = '42501';
  END IF;

  -- Shape: an array of at most 100 objects, each with exactly a uuid platform_id
  -- and two booleans, no repeated platform. The route validates the same with Zod.
  -- Each check is its own statement so a later one never runs on a value an
  -- earlier one rejected (SQL does not promise OR evaluation order).
  IF p_user_id IS NULL
    OR p_expected_version IS NULL
    OR p_grants IS NULL
    OR jsonb_typeof(p_grants) IS DISTINCT FROM 'array' THEN
    RETURN jsonb_build_object('error', 'invalid_request');
  END IF;

  IF jsonb_array_length(p_grants) > 100 THEN
    RETURN jsonb_build_object('error', 'invalid_request');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_grants) e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'object'
  ) THEN
    RETURN jsonb_build_object('error', 'invalid_request');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_grants) e,
         jsonb_object_keys(e) AS k(key)
    WHERE k.key NOT IN ('platform_id', 'can_submit', 'can_view_overview')
  ) THEN
    RETURN jsonb_build_object('error', 'invalid_request');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_grants) e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'object'
      OR jsonb_typeof(e -> 'platform_id') IS DISTINCT FROM 'string'
      OR (e ->> 'platform_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      OR jsonb_typeof(e -> 'can_submit') IS DISTINCT FROM 'boolean'
      OR jsonb_typeof(e -> 'can_view_overview') IS DISTINCT FROM 'boolean'
  ) THEN
    RETURN jsonb_build_object('error', 'invalid_request');
  END IF;

  IF (
    SELECT count(*) <> count(DISTINCT (e ->> 'platform_id')::uuid)
    FROM jsonb_array_elements(p_grants) e
  ) THEN
    RETURN jsonb_build_object('error', 'invalid_request');
  END IF;

  -- 2. Serialise saves for this person. Released at commit or rollback.
  PERFORM pg_advisory_xact_lock(
    hashtextextended('marketing_access_grants:' || p_user_id::text, 0)
  );

  -- 3. Version check. Read after the lock, so a save that waited sees the
  --    committed result of the one before it and is refused as stale.
  SELECT md5(COALESCE(string_agg(
      g.id::text || ':' || g.platform_id::text || ':'
        || CASE WHEN g.can_submit THEN '1' ELSE '0' END
        || CASE WHEN g.can_view_overview THEN '1' ELSE '0' END,
      ',' ORDER BY g.id::text COLLATE "C"), ''))
  INTO v_version
  FROM public.marketing_access_grants g
  JOIN public.marketing_platforms p
    ON p.id = g.platform_id
   AND p.deleted_at IS NULL
  WHERE g.user_id = p_user_id
    AND g.deleted_at IS NULL;

  IF v_version IS DISTINCT FROM p_expected_version THEN
    RETURN jsonb_build_object('error', 'stale');
  END IF;

  -- 4. Every requested platform must be active.
  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_grants) e
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.marketing_platforms p
      WHERE p.id = (e ->> 'platform_id')::uuid
        AND p.deleted_at IS NULL
    )
  ) THEN
    RETURN jsonb_build_object('error', 'unknown_scope');
  END IF;

  -- A new or changed platform must carry at least one permission. An unchanged
  -- legacy both-off row is sent back as loaded and passes as a no-op.
  IF EXISTS (
    WITH req AS (
      SELECT (e ->> 'platform_id')::uuid AS platform_id,
             (e ->> 'can_submit')::boolean AS can_submit,
             (e ->> 'can_view_overview')::boolean AS can_view_overview
      FROM jsonb_array_elements(p_grants) e
    ),
    cur AS (
      SELECT g.platform_id,
             bool_or(g.can_submit) AS can_submit,
             bool_or(g.can_view_overview) AS can_view_overview
      FROM public.marketing_access_grants g
      WHERE g.user_id = p_user_id
        AND g.deleted_at IS NULL
        AND g.platform_id IS NOT NULL
      GROUP BY g.platform_id
    )
    SELECT 1
    FROM req
    LEFT JOIN cur ON cur.platform_id = req.platform_id
    WHERE NOT req.can_submit
      AND NOT req.can_view_overview
      AND (cur.platform_id IS NULL
        OR cur.can_submit OR cur.can_view_overview)
  ) THEN
    RETURN jsonb_build_object('error', 'empty_permissions');
  END IF;

  -- Eligibility only when the set adds a platform, so removing access from
  -- someone whose account has since changed still works. Same rule as POST:
  -- any account that is not soft-deleted.
  -- Soft-deleted targets surface as user_not_found: admin RLS on public.users hides them.
  SELECT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_grants) e
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.marketing_access_grants g
      WHERE g.user_id = p_user_id
        AND g.platform_id = (e ->> 'platform_id')::uuid
        AND g.deleted_at IS NULL
    )
  )
  INTO v_adds;

  IF v_adds AND NOT EXISTS (
    SELECT 1
    FROM public.users u
    WHERE u.id = p_user_id
      AND u.deleted_at IS NULL
  ) THEN
    RETURN jsonb_build_object('error', 'user_not_found');
  END IF;

  -- 5. Writes. Nothing above wrote, so every early return leaves no change.

  -- Removed platforms: soft-delete every active in-domain row for them.
  WITH removed AS (
    UPDATE public.marketing_access_grants g
    SET deleted_at = now()
    FROM public.marketing_platforms p
    WHERE p.id = g.platform_id
      AND p.deleted_at IS NULL
      AND g.user_id = p_user_id
      AND g.deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements(p_grants) e
        WHERE (e ->> 'platform_id')::uuid = g.platform_id
      )
    RETURNING g.platform_id
  )
  SELECT COALESCE(array_agg(DISTINCT platform_id), ARRAY[]::uuid[])
  INTO v_removed
  FROM removed;

  -- Kept platforms: soft-delete duplicates (the unique index normally prevents
  -- them), then set the newest row's flags where they differ.
  WITH ranked AS (
    SELECT g.id,
           row_number() OVER (
             PARTITION BY g.platform_id
             ORDER BY g.created_at DESC, g.id DESC
           ) AS rn
    FROM public.marketing_access_grants g
    WHERE g.user_id = p_user_id
      AND g.deleted_at IS NULL
      AND g.platform_id IN (
        SELECT (e ->> 'platform_id')::uuid FROM jsonb_array_elements(p_grants) e
      )
  ),
  dropped AS (
    UPDATE public.marketing_access_grants g
    SET deleted_at = now()
    FROM ranked r
    WHERE g.id = r.id
      AND r.rn > 1
    RETURNING g.id
  )
  SELECT count(*) INTO v_duplicates FROM dropped;

  WITH req AS (
    SELECT (e ->> 'platform_id')::uuid AS platform_id,
           (e ->> 'can_submit')::boolean AS can_submit,
           (e ->> 'can_view_overview')::boolean AS can_view_overview
    FROM jsonb_array_elements(p_grants) e
  ),
  changed AS (
    UPDATE public.marketing_access_grants g
    SET can_submit = req.can_submit,
        can_view_overview = req.can_view_overview
    FROM req
    WHERE g.user_id = p_user_id
      AND g.platform_id = req.platform_id
      AND g.deleted_at IS NULL
      AND (g.can_submit IS DISTINCT FROM req.can_submit
        OR g.can_view_overview IS DISTINCT FROM req.can_view_overview)
    RETURNING g.platform_id, g.can_submit, g.can_view_overview
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'platform_id', platform_id,
      'can_submit', can_submit,
      'can_view_overview', can_view_overview
    ) ORDER BY platform_id), '[]'::jsonb)
  INTO v_updated
  FROM changed;

  -- Added platforms.
  WITH req AS (
    SELECT (e ->> 'platform_id')::uuid AS platform_id,
           (e ->> 'can_submit')::boolean AS can_submit,
           (e ->> 'can_view_overview')::boolean AS can_view_overview
    FROM jsonb_array_elements(p_grants) e
  ),
  inserted AS (
    INSERT INTO public.marketing_access_grants (
      user_id, platform_id, can_submit, can_view_overview, created_by
    )
    SELECT p_user_id, req.platform_id, req.can_submit, req.can_view_overview, v_actor
    FROM req
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.marketing_access_grants g
      WHERE g.user_id = p_user_id
        AND g.platform_id = req.platform_id
        AND g.deleted_at IS NULL
    )
    RETURNING platform_id
  )
  SELECT COALESCE(array_agg(platform_id), ARRAY[]::uuid[])
  INTO v_added
  FROM inserted;

  -- 6. One summary audit row per save that changed something: ids and booleans only.
  IF cardinality(v_added) > 0
    OR cardinality(v_removed) > 0
    OR jsonb_array_length(v_updated) > 0
    OR v_duplicates > 0 THEN
    INSERT INTO public.audit_logs (
      table_name,
      record_id,
      operation,
      performed_by,
      action,
      metadata
    )
    VALUES (
      'marketing_access_grants',
      p_user_id,
      'UPDATE',
      v_actor,
      'set_marketing_access_grants',
      jsonb_build_object(
        'added_platform_ids', to_jsonb(v_added),
        'removed_platform_ids', to_jsonb(v_removed),
        'updated', v_updated,
        'duplicates_removed', v_duplicates
      )
    );
  END IF;

  -- 7. The new version and the person's in-domain grants.
  SELECT
    md5(COALESCE(string_agg(
      g.id::text || ':' || g.platform_id::text || ':'
        || CASE WHEN g.can_submit THEN '1' ELSE '0' END
        || CASE WHEN g.can_view_overview THEN '1' ELSE '0' END,
      ',' ORDER BY g.id::text COLLATE "C"), '')),
    COALESCE(jsonb_agg(jsonb_build_object(
      'platform_id', g.platform_id,
      'can_submit', g.can_submit,
      'can_view_overview', g.can_view_overview
    ) ORDER BY g.platform_id), '[]'::jsonb)
  INTO v_version, v_grants
  FROM public.marketing_access_grants g
  JOIN public.marketing_platforms p
    ON p.id = g.platform_id
   AND p.deleted_at IS NULL
  WHERE g.user_id = p_user_id
    AND g.deleted_at IS NULL;

  RETURN jsonb_build_object('version', v_version, 'grants', v_grants);
END;
$$;

REVOKE ALL ON FUNCTION public.set_marketing_access_grants(uuid, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.set_marketing_access_grants(uuid, text, jsonb) FROM anon;
GRANT EXECUTE ON FUNCTION public.set_marketing_access_grants(uuid, text, jsonb) TO authenticated;

COMMENT ON FUNCTION public.set_marketing_access_grants(uuid, text, jsonb) IS
  'Admin only. Atomically sets one person''s active marketing platform grants (per-platform can_submit and can_view_overview) against a version token, under a per-person advisory lock, and writes one summary audit row. SECURITY INVOKER: RLS applies.';

COMMIT;
