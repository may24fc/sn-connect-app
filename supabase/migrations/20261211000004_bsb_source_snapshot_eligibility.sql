-- =============================================================================
-- Unified RAG assistant, PR3 review round 2 (B2): one-statement snapshot check
-- =============================================================================
-- bsb_source_snapshot_is_eligible(id, revision, version) answers, in ONE statement, whether the
-- note is eligible now AND still at exactly the revision and approved version the caller read.
-- The live gate calls it last, after the Google Drive version check, and again at every later
-- handoff (after the quota check, before each map batch and before the reduce). A revocation,
-- re-approval or re-index between the caller's read and this call returns false: the verdict
-- can't belong to a different snapshot than the text being used.
--
-- Same rule as bsb_source_is_eligible (bsb_okf_eligibility, judged at clock_timestamp()), plus
-- the snapshot pin. Boolean only: no columns, no text. Service role only.
-- Append-only: this migration adds a function and changes nothing that exists.
-- =============================================================================

CREATE FUNCTION public.bsb_source_snapshot_is_eligible(
  p_source_id uuid,
  p_revision bigint,
  p_version timestamptz
)
RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT coalesce((
    SELECT public.bsb_okf_eligibility(
      s.tenant_key, s.decision, s.revoked_at, s.source_owner_email, s.classification,
      s.processor, s.acl_checked_at, s.retention_rule, s.retention_until, s.expires_at,
      clock_timestamp()
    )
    FROM public.bsb_okf_sources s
    WHERE s.id = p_source_id
      AND s.content_revision = p_revision
      AND s.source_modified_at = p_version
  ), false)
$$;

COMMENT ON FUNCTION public.bsb_source_snapshot_is_eligible(uuid, bigint, timestamptz) IS
  'True only if the note is eligible now at exactly this revision and approved version. Service role only.';

REVOKE ALL ON FUNCTION public.bsb_source_snapshot_is_eligible(uuid, bigint, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bsb_source_snapshot_is_eligible(uuid, bigint, timestamptz)
  TO service_role;
