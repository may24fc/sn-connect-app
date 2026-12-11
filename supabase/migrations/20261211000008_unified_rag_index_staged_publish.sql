-- =============================================================================
-- Unified RAG assistant, PR2 follow-up: publish a note's index in bounded requests
-- =============================================================================
-- The production backfill indexed 579 of 580 eligible notes; one publish failed as
-- `write_failed`. bsb_note_index_publish() (20261211000006) takes every chunk and its 1,536-number
-- vector in one request: about 2.5 MB for a note at the 200,000-character cap, in one
-- statement under the API's statement timeout. Every failure other than supersession (23514)
-- and a count mismatch (BSB01) reached the indexer as the same `write_failed`.
--
-- This migration splits the publish without giving up its guarantee (no reader ever sees a
-- ready mark over missing or partial chunks):
--
-- 1. bsb_note_index_stage() writes up to 32 chunks of one exact revision per call. Readers
--    serve a note's chunks only while its state is ready at the note's current revision
--    (unified_rag_match_chunks_core, b_live), and staging refuses a revision that is already
--    ready (BSB03), so staged rows are never served. The first call of a run (p_reset) clears
--    the revision's rows; later calls upsert by (source, revision, chunk_index).
-- 2. bsb_note_index_finalize() checks, under the note's lock, that the stored rows for that
--    revision are exactly the expected set (chunk indexes 0..n-1 with the expected content
--    hashes, in order), then sets the ready mark in the same transaction. A set left partial
--    or mixed by a dead or overlapping worker raises BSB02 and nothing is marked.
--
-- Staged rows are erased like published ones: the invalidation trigger deletes every chunk of a
-- note on revoke, change or delete, and the sweep deletes the chunks of ineligible notes and of
-- revisions that are no longer current, ready or not.
--
-- Errors: 23514 = superseded (not eligible at this revision and version); BSB03 = this revision
-- is already published (nothing to do); BSB02 = the staged set is not the expected one;
-- 22023 = bad input; 55P03 = another writer held the note's lock past lock_timeout.
--
-- Lock order, as everywhere else since 20261211000007: the note's advisory lock, the source
-- row, the chunks, the state row. bsb_note_index_publish() stays for compatibility; the
-- indexer no longer calls it. Both new functions are service-role only.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Stage one batch of chunks for an exact revision
-- -----------------------------------------------------------------------------
CREATE FUNCTION public.bsb_note_index_stage(
  p_source_id uuid,
  p_revision bigint,
  p_version timestamptz,
  p_chunks jsonb,
  p_reset boolean DEFAULT false
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_src public.bsb_okf_sources%ROWTYPE;
  v_n integer;
BEGIN
  IF p_source_id IS NULL OR p_revision IS NULL OR p_version IS NULL OR p_reset IS NULL
     OR p_chunks IS NULL OR jsonb_typeof(p_chunks) <> 'array'
     OR jsonb_array_length(p_chunks) NOT BETWEEN 1 AND 32 THEN
    RAISE EXCEPTION 'bsb_note_index_stage: invalid input' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('bsb_note_index:' || p_source_id::text, 0));

  SELECT * INTO v_src FROM public.bsb_okf_sources s WHERE s.id = p_source_id FOR SHARE;
  IF NOT FOUND
     OR v_src.content_revision <> p_revision
     OR v_src.source_modified_at <> p_version
     OR NOT public.bsb_okf_eligibility(
       v_src.tenant_key, v_src.decision, v_src.revoked_at, v_src.source_owner_email,
       v_src.classification, v_src.processor, v_src.acl_checked_at, v_src.retention_rule,
       v_src.retention_until, v_src.expires_at, clock_timestamp()
     ) THEN
    RAISE EXCEPTION 'bsb_note_index_stage: superseded' USING ERRCODE = 'check_violation';
  END IF;

  -- Never touch the rows of a revision that readers may be serving.
  IF EXISTS (
    SELECT 1 FROM public.bsb_note_index_state st
    WHERE st.source_id = p_source_id AND st.status = 'ready' AND st.indexed_revision = p_revision
  ) THEN
    RAISE EXCEPTION 'bsb_note_index_stage: already published' USING ERRCODE = 'BSB03';
  END IF;

  IF p_reset THEN
    DELETE FROM public.bsb_note_chunks
     WHERE source_id = p_source_id AND source_revision = p_revision;
  END IF;

  INSERT INTO public.bsb_note_chunks (
    source_id, source_revision, source_version, chunk_index, start_offset, end_offset,
    content_sha256, chunk_text, embedding
  )
  SELECT
    p_source_id, p_revision, p_version,
    (e->>'chunk_index')::integer,
    (e->>'start_offset')::integer,
    (e->>'end_offset')::integer,
    e->>'content_sha256',
    e->>'chunk_text',
    (e->'embedding')::text::vector
  FROM jsonb_array_elements(p_chunks) AS e
  ON CONFLICT (source_id, source_revision, chunk_index) DO UPDATE
    SET source_version = EXCLUDED.source_version,
        start_offset = EXCLUDED.start_offset,
        end_offset = EXCLUDED.end_offset,
        content_sha256 = EXCLUDED.content_sha256,
        chunk_text = EXCLUDED.chunk_text,
        embedding = EXCLUDED.embedding;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

COMMENT ON FUNCTION public.bsb_note_index_stage(uuid, bigint, timestamptz, jsonb, boolean) IS
  'Stages up to 32 chunks of one exact, unpublished note revision. Never served until finalized. Service role only.';

-- -----------------------------------------------------------------------------
-- 2. Check the staged set and set the ready mark, in one transaction
-- -----------------------------------------------------------------------------
-- p_hashes: the expected content_sha256 of chunk 0, 1, ... n-1, in order (1 to 1000 entries).
-- Returns n.
CREATE FUNCTION public.bsb_note_index_finalize(
  p_source_id uuid,
  p_revision bigint,
  p_version timestamptz,
  p_hashes text[]
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_src public.bsb_okf_sources%ROWTYPE;
  v_n integer;
  v_count integer;
  v_max integer;
  v_stored text[];
BEGIN
  v_n := coalesce(array_length(p_hashes, 1), 0);
  IF p_source_id IS NULL OR p_revision IS NULL OR p_version IS NULL
     OR v_n NOT BETWEEN 1 AND 1000
     OR array_ndims(p_hashes) <> 1
     OR EXISTS (SELECT 1 FROM unnest(p_hashes) h WHERE h IS NULL OR h !~ '^[0-9a-f]{64}$') THEN
    RAISE EXCEPTION 'bsb_note_index_finalize: invalid input'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('bsb_note_index:' || p_source_id::text, 0));

  SELECT * INTO v_src FROM public.bsb_okf_sources s WHERE s.id = p_source_id FOR SHARE;
  IF NOT FOUND
     OR v_src.content_revision <> p_revision
     OR v_src.source_modified_at <> p_version
     OR NOT public.bsb_okf_eligibility(
       v_src.tenant_key, v_src.decision, v_src.revoked_at, v_src.source_owner_email,
       v_src.classification, v_src.processor, v_src.acl_checked_at, v_src.retention_rule,
       v_src.retention_until, v_src.expires_at, clock_timestamp()
     ) THEN
    RAISE EXCEPTION 'bsb_note_index_finalize: superseded' USING ERRCODE = 'check_violation';
  END IF;

  -- (source, revision, chunk_index) is unique, so n rows with indexes up to n-1 are exactly
  -- 0..n-1; the hashes then pin each slot's content.
  SELECT count(*), max(c.chunk_index),
         array_agg(c.content_sha256 ORDER BY c.chunk_index)
    INTO v_count, v_max, v_stored
    FROM public.bsb_note_chunks c
   WHERE c.source_id = p_source_id AND c.source_revision = p_revision;

  IF v_count <> v_n OR v_max <> v_n - 1 OR v_stored IS DISTINCT FROM p_hashes THEN
    RAISE EXCEPTION 'bsb_note_index_finalize: the staged set is not the expected one'
      USING ERRCODE = 'BSB02';
  END IF;

  INSERT INTO public.bsb_note_index_state AS st (
    source_id, status, indexed_revision, indexed_version, ready_at, chunk_count, last_error_code
  )
  VALUES (p_source_id, 'ready', p_revision, p_version, clock_timestamp(), v_n, NULL)
  ON CONFLICT (source_id) DO UPDATE
    SET status = 'ready',
        indexed_revision = EXCLUDED.indexed_revision,
        indexed_version = EXCLUDED.indexed_version,
        ready_at = EXCLUDED.ready_at,
        chunk_count = EXCLUDED.chunk_count,
        last_error_code = NULL;

  RETURN v_n;
END;
$$;

COMMENT ON FUNCTION public.bsb_note_index_finalize(uuid, bigint, timestamptz, text[]) IS
  'Checks that a revision''s staged chunks are exactly the expected set and sets the ready mark in the same transaction. Service role only.';

-- -----------------------------------------------------------------------------
-- 3. Privileges
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.bsb_note_index_stage(uuid, bigint, timestamptz, jsonb, boolean)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.bsb_note_index_finalize(uuid, bigint, timestamptz, text[])
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.bsb_note_index_stage(uuid, bigint, timestamptz, jsonb, boolean)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.bsb_note_index_finalize(uuid, bigint, timestamptz, text[])
  TO service_role;
