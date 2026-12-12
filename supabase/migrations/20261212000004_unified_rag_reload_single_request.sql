-- =============================================================================
-- Unified RAG assistant, PR4: reload in one request (PR5 contract)
-- =============================================================================
-- The client reloads a thread in one request of up to 500 turns, so one final verdict covers
-- every answer it shows (separately fetched pages could not share one). bsb_snapshot_set_verdicts
-- (20261212000003) capped a call at 200 sets and 5,000 snapshots; a 500-turn response can carry up
-- to 500 v2 answers (at most 50 notes each) plus up to 500 legacy note excerpts.
--
-- New caps: at most 1,000 sets, 50 snapshots per set, 25,500 snapshots in total. Each distinct
-- snapshot is judged once and the verdicts joined back to the sets, so a note used by many answers
-- costs one eligibility check. Same rule, same snapshot pin, same output; still one statement.
--
-- Append-only: 20261212000003 is unchanged; the function is replaced.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.bsb_snapshot_set_verdicts(p_sets jsonb)
RETURNS TABLE (set_key text, eligible boolean)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF jsonb_typeof(p_sets) IS DISTINCT FROM 'array' OR jsonb_array_length(p_sets) > 1000
     OR EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_sets) e
        WHERE jsonb_typeof(e -> 'key') IS DISTINCT FROM 'string'
           OR jsonb_typeof(e -> 'snapshots') IS DISTINCT FROM 'array'
           OR jsonb_array_length(e -> 'snapshots') > 50
     )
     OR (SELECT coalesce(sum(jsonb_array_length(e -> 'snapshots')), 0)
           FROM jsonb_array_elements(p_sets) e) > 25500 THEN
    RAISE EXCEPTION 'bsb_snapshot_set_verdicts: invalid input' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  RETURN QUERY
  WITH sets AS (
    SELECT e ->> 'key' AS k, e -> 'snapshots' AS snaps
      FROM jsonb_array_elements(p_sets) e
  ),
  wanted AS (
    SELECT s.k,
           (x ->> 'id')::uuid AS id,
           (x ->> 'revision')::bigint AS revision,
           (x ->> 'version')::timestamptz AS version
      FROM sets s, jsonb_array_elements(s.snaps) x
  ),
  distinct_snapshots AS (
    SELECT DISTINCT w.id, w.revision, w.version FROM wanted w
  ),
  per_snapshot AS (
    SELECT d.id, d.revision, d.version, coalesce((
      SELECT public.bsb_okf_eligibility(
        o.tenant_key, o.decision, o.revoked_at, o.source_owner_email, o.classification,
        o.processor, o.acl_checked_at, o.retention_rule, o.retention_until, o.expires_at,
        clock_timestamp()
      )
        FROM public.bsb_okf_sources o
       WHERE o.id = d.id AND o.content_revision = d.revision AND o.source_modified_at = d.version
    ), false) AS ok
      FROM distinct_snapshots d
  )
  SELECT s.k,
         jsonb_array_length(s.snaps) > 0
           AND coalesce((
             SELECT bool_and(p.ok)
               FROM wanted w
               JOIN per_snapshot p
                 ON p.id = w.id AND p.revision = w.revision AND p.version = w.version
              WHERE w.k = s.k
           ), false)
    FROM sets s;
END;
$$;

REVOKE ALL ON FUNCTION public.bsb_snapshot_set_verdicts(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bsb_snapshot_set_verdicts(jsonb) TO service_role;
