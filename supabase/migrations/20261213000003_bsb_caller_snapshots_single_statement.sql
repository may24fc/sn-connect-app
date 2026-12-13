-- =============================================================================
-- Multi-turn PR4 round 2, X1: one statement for the caller and every snapshot.
--
-- 20261213000002 read the caller into a variable in one statement and the snapshots in a second.
-- Under READ COMMITTED each statement takes its own snapshot, so a demotion committed between the
-- two was missed. This replaces the body (same signature, privileges, limits and verdicts) so the
-- caller predicate and every exact-snapshot check are evaluated in ONE SQL statement with one
-- snapshot. The role test is inlined: `user_has_any_role` is plpgsql (volatile), and a volatile
-- function called from the statement would read with a later snapshot of its own.
--
-- Append-only: 20261213000002 is left as applied.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.bsb_caller_snapshots_eligible(p_user_id uuid, p_snapshots jsonb)
RETURNS TABLE (source_id uuid, source_revision bigint, source_version timestamptz, eligible boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- Argument checks only (no table is read here).
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'bsb_caller_snapshots_eligible: user id is required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF jsonb_typeof(p_snapshots) IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_snapshots) NOT BETWEEN 1 AND 50 THEN
    RAISE EXCEPTION 'bsb_caller_snapshots_eligible: pass 1 to 50 snapshots'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- The only statement that reads tables: the caller and every snapshot share its snapshot.
  RETURN QUERY
  SELECT
    w.id,
    w.revision,
    w.version,
    c.ok AND coalesce((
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
  FROM (
    SELECT DISTINCT
      (e ->> 'id')::uuid AS id,
      (e ->> 'revision')::bigint AS revision,
      (e ->> 'version')::timestamptz AS version
    FROM jsonb_array_elements(p_snapshots) AS e
  ) AS w
  CROSS JOIN LATERAL (
    SELECT
      EXISTS (
        SELECT 1 FROM public.users u
         WHERE u.id = p_user_id
           AND u.role::text IN ('admin', 'super_admin')
           AND u.status::text = 'active'
           AND u.deleted_at IS NULL
      )
      AND EXISTS (
        SELECT 1 FROM auth.users au
         WHERE au.id = p_user_id AND au.email IS NOT NULL AND au.email_confirmed_at IS NOT NULL
      ) AS ok
  ) AS c;
END;
$$;

COMMENT ON FUNCTION public.bsb_caller_snapshots_eligible(uuid, jsonb) IS
  'PR4 B1/X1: the final pre-planner check. Per exact note snapshot: the caller is an eligible '
  'meeting-note admin (role, active, confirmed email) AND the note is eligible at exactly that '
  'revision and version, judged in one SQL statement (one snapshot). Service role only.';

REVOKE ALL ON FUNCTION public.bsb_caller_snapshots_eligible(uuid, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bsb_caller_snapshots_eligible(uuid, jsonb) TO service_role;
