-- =============================================================================
-- Unified RAG assistant, PR3 re-check (B2): one statement for every note in a model request
-- =============================================================================
-- bsb_sources_snapshot_eligible(p_snapshots) answers, in ONE statement, whether EVERY listed note
-- is eligible now AND still at exactly the revision and approved version the caller read. The
-- final gate before each model request calls it once, after all Google Drive reads have answered,
-- as the last step before the request starts. Checking notes one statement each let note A pass
-- and then be revoked while note B was still being checked; one statement sees one snapshot of
-- every row, so all the verdicts belong to the same moment.
--
-- p_snapshots: a JSON array of {"id": uuid, "revision": bigint, "version": timestamptz}.
--   * Empty, not an array, or over 50 entries: false (fail closed; 50 is PR1's per-turn ref cap).
--   * Duplicate entries: an identical tuple counts once; two entries for one note with different
--     revisions or versions can't both match, so the result is false.
--   * A malformed entry (bad uuid, number or timestamp) raises an error; callers treat errors as
--     not eligible.
--
-- Same rule as bsb_source_snapshot_is_eligible (20261211000004): bsb_okf_eligibility judged at
-- clock_timestamp(), plus the snapshot pin. Boolean only: no columns, no text. Service role only.
-- Append-only: this migration adds a function and changes nothing that exists.
-- =============================================================================

CREATE FUNCTION public.bsb_sources_snapshot_eligible(p_snapshots jsonb)
RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH input AS (
    SELECT CASE WHEN jsonb_typeof(p_snapshots) = 'array' THEN p_snapshots ELSE '[]'::jsonb END AS items
  ),
  wanted AS (
    SELECT DISTINCT
      (e ->> 'id')::uuid AS id,
      (e ->> 'revision')::bigint AS revision,
      (e ->> 'version')::timestamptz AS version
    FROM input, jsonb_array_elements(input.items) AS e
  ),
  verdicts AS (
    SELECT coalesce((
      SELECT public.bsb_okf_eligibility(
        s.tenant_key, s.decision, s.revoked_at, s.source_owner_email, s.classification,
        s.processor, s.acl_checked_at, s.retention_rule, s.retention_until, s.expires_at,
        clock_timestamp()
      )
      FROM public.bsb_okf_sources s
      WHERE s.id = w.id
        AND s.content_revision = w.revision
        AND s.source_modified_at = w.version
    ), false) AS ok
    FROM wanted w
  )
  SELECT CASE
    WHEN (SELECT jsonb_array_length(items) FROM input) NOT BETWEEN 1 AND 50 THEN false
    ELSE coalesce((SELECT bool_and(ok) FROM verdicts), false)
  END
$$;

COMMENT ON FUNCTION public.bsb_sources_snapshot_eligible(jsonb) IS
  'True only if every listed note is eligible now at exactly its revision and approved version, in one statement. Empty or over 50: false. Service role only.';

REVOKE ALL ON FUNCTION public.bsb_sources_snapshot_eligible(jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bsb_sources_snapshot_eligible(jsonb)
  TO service_role;
