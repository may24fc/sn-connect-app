-- =============================================================================
-- Multi-turn PR4 round 1, B1 (docs/features/unified-rag-multiturn/plan.md §13 rule 2):
-- the final pre-planner check. ONE statement judges, together, the caller's meeting-note
-- eligibility (the persist_unified_turn_v2 predicate: admin or super_admin role, active and
-- not-deleted account, confirmed email) and every exact note snapshot the planner input is about
-- to contain (offered titles and replayed answers). Per snapshot, so the server can drop only the
-- affected items; a caller who no longer qualifies gets false for every row.
--
-- Append-only: this migration adds a function and changes nothing that exists.
-- =============================================================================

CREATE FUNCTION public.bsb_caller_snapshots_eligible(p_user_id uuid, p_snapshots jsonb)
RETURNS TABLE (source_id uuid, source_revision bigint, source_version timestamptz, eligible boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller boolean;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'bsb_caller_snapshots_eligible: user id is required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF jsonb_typeof(p_snapshots) IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_snapshots) NOT BETWEEN 1 AND 50 THEN
    RAISE EXCEPTION 'bsb_caller_snapshots_eligible: pass 1 to 50 snapshots'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  v_caller := public.user_has_any_role(p_user_id, ARRAY['admin', 'super_admin']::text[])
    AND EXISTS (
      SELECT 1 FROM public.users u
       WHERE u.id = p_user_id AND u.status::text = 'active' AND u.deleted_at IS NULL
    )
    AND EXISTS (
      SELECT 1 FROM auth.users au
       WHERE au.id = p_user_id AND au.email IS NOT NULL AND au.email_confirmed_at IS NOT NULL
    );

  RETURN QUERY
  WITH wanted AS (
    SELECT DISTINCT
      (e ->> 'id')::uuid AS id,
      (e ->> 'revision')::bigint AS revision,
      (e ->> 'version')::timestamptz AS version
    FROM jsonb_array_elements(p_snapshots) AS e
  )
  SELECT
    w.id,
    w.revision,
    w.version,
    coalesce(v_caller, false) AND coalesce((
      SELECT public.bsb_okf_eligibility(
        s.tenant_key, s.decision, s.revoked_at, s.source_owner_email, s.classification,
        s.processor, s.acl_checked_at, s.retention_rule, s.retention_until, s.expires_at,
        clock_timestamp()
      )
      FROM public.bsb_okf_sources s
      WHERE s.id = w.id
        AND s.content_revision = w.revision
        AND s.source_modified_at = w.version
    ), false)
  FROM wanted w;
END;
$$;

COMMENT ON FUNCTION public.bsb_caller_snapshots_eligible(uuid, jsonb) IS
  'PR4 B1: the final pre-planner check. Per exact note snapshot: the caller is an eligible '
  'meeting-note admin (role, active, confirmed email) AND the note is eligible at exactly that '
  'revision and version. One statement. Service role only.';

REVOKE ALL ON FUNCTION public.bsb_caller_snapshots_eligible(uuid, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bsb_caller_snapshots_eligible(uuid, jsonb) TO service_role;
