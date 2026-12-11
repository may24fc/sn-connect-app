-- =============================================================================
-- Unified RAG assistant, PR2 follow-up review round 1: attempt-bound staging
-- =============================================================================
-- 20261211000008 staged a revision's chunks in batches and finalized them by checking the
-- caller's hashes. Review found that it trusted the caller too far:
--
-- * R1-B: a revision found ready was reported `already_ready` even when its stored set was
--   incomplete (a one-chunk publish stayed ready forever).
-- * R1-S1: two workers' batches could interleave into one mixed set.
-- * R1-S2: a repeated finalize rewrote ready_at.
-- * R1-S5: stage trusted the caller's hashes, and finalize trusted the caller's manifest.
-- * R1-S6: supersession and a failed CHECK on a staged row both came back as 23514.
--
-- Attempt-bound staging:
--
-- 1. bsb_note_index_declare() starts an attempt: a fresh token plus the manifest (the ordered
--    content hashes, so the chunk count) for one exact (source, revision, version). The chunker
--    runs in TypeScript, so the service-role caller declares the manifest, but it is fixed at the
--    attempt's start and every staged chunk is verified against it. One live attempt per note: a
--    new declaration supersedes the previous one.
--    - If the revision is already ready and the stored set is exactly this manifest, nothing is
--      declared: 'already_ready'.
--    - If the revision is ready but the stored set differs (R1-B), the set stops being served
--      and is deleted in the same transaction ('repair'). Readers see the old set until then,
--      then no set until the repair finalizes, and never a mix.
--    - Otherwise rows of this revision left by older attempts (never served) are deleted.
-- 2. bsb_note_index_stage() writes chunks only for the live attempt with this token. It hashes
--    each chunk's text here (sha256 of its UTF-8 bytes, as the TypeScript chunker does) and
--    refuses a chunk whose hash or index is not the manifest's (BSB07). Every row carries the
--    token.
-- 3. bsb_note_index_finalize() checks that the revision's rows are exactly the manifest
--    (indexes 0..n-1, hashes in order) and all carry this token, then sets the ready mark in
--    the same transaction. A repeated finalize of the same attempt returns 'already_ready'
--    without rewriting ready_at (R1-S2).
--
-- SQLSTATEs from these functions: BSB04 = superseded (the note is not eligible at this
-- revision and version; replaces 23514, which a failed CHECK on a staged row also raises);
-- BSB06 = this attempt is no longer the live one; BSB07 = a chunk does not match the manifest;
-- BSB02 = the stored set is not the manifest; 22023 = bad input; 55P03 = lock_timeout.
--
-- A stage interrupted midway leaves unserved rows. The next declaration for the note deletes
-- them (the daily reconcile re-enqueues every note that is not ready), and the invalidation
-- trigger and the sweep delete them on an edit, revocation or expiry like any chunk.
--
-- Retired: 20261211000008's stage and finalize (never deployed) are dropped.
-- bsb_note_index_publish() (20261211000006) is what the deployed indexer (c52e9efd) calls. It
-- now raises BSB05 and writes nothing. Between this migration and the deploy, an index run
-- fails as a retryable write failure and Inngest retries it on the new code; the reconcile
-- re-enqueues anything left. No partial state is possible: the call writes nothing.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Attempts and the token on chunks
-- -----------------------------------------------------------------------------
CREATE TABLE public.bsb_note_index_attempts (
  source_id uuid PRIMARY KEY REFERENCES public.bsb_okf_sources(id) ON DELETE CASCADE,
  attempt_id uuid NOT NULL,
  revision bigint NOT NULL CHECK (revision >= 1),
  version timestamptz NOT NULL,
  hashes text[] NOT NULL CHECK (cardinality(hashes) BETWEEN 1 AND 1000),
  declared_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finalized_at timestamptz
);

COMMENT ON TABLE public.bsb_note_index_attempts IS
  'The live index attempt per note: token and manifest (content hashes only, no text). Function access only.';

ALTER TABLE public.bsb_note_index_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bsb_note_index_attempts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.bsb_note_index_attempts FROM PUBLIC, anon, authenticated, service_role;

ALTER TABLE public.bsb_note_chunks ADD COLUMN attempt_id uuid;

COMMENT ON COLUMN public.bsb_note_chunks.attempt_id IS
  'The index attempt that staged this row (NULL for rows published before 20261211000009).';

-- -----------------------------------------------------------------------------
-- 2. Retire the earlier publish paths
-- -----------------------------------------------------------------------------
DROP FUNCTION public.bsb_note_index_stage(uuid, bigint, timestamptz, jsonb, boolean);
DROP FUNCTION public.bsb_note_index_finalize(uuid, bigint, timestamptz, text[]);

CREATE OR REPLACE FUNCTION public.bsb_note_index_publish(
  p_source_id uuid,
  p_revision bigint,
  p_version timestamptz,
  p_chunks jsonb
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'bsb_note_index_publish: retired; use declare, stage and finalize'
    USING ERRCODE = 'BSB05';
END;
$$;

COMMENT ON FUNCTION public.bsb_note_index_publish(uuid, bigint, timestamptz, jsonb) IS
  'Retired (20261211000009): raises BSB05 and writes nothing.';

-- -----------------------------------------------------------------------------
-- 3. Shared checks
-- -----------------------------------------------------------------------------
-- Locks the note (advisory lock, then the source row) and raises BSB04 unless it is eligible at
-- exactly this revision and version. Same lock order as every other index writer.
CREATE FUNCTION public.bsb_note_index_lock_snapshot(
  p_source_id uuid,
  p_revision bigint,
  p_version timestamptz
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_src public.bsb_okf_sources%ROWTYPE;
BEGIN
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
    RAISE EXCEPTION 'bsb note index: superseded' USING ERRCODE = 'BSB04';
  END IF;
END;
$$;

-- True when the revision's stored rows are exactly p_hashes (indexes 0..n-1, hashes in order)
-- and, when p_attempt is given, all carry that token.
CREATE FUNCTION public.bsb_note_index_set_matches(
  p_source_id uuid,
  p_revision bigint,
  p_hashes text[],
  p_attempt uuid DEFAULT NULL
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  -- coalesce: an empty set aggregates to NULL, which must read as "no match".
  SELECT coalesce(
    count(*) = cardinality(p_hashes)
      AND max(c.chunk_index) = cardinality(p_hashes) - 1
      AND array_agg(c.content_sha256 ORDER BY c.chunk_index) = p_hashes
      AND (p_attempt IS NULL OR bool_and(c.attempt_id IS NOT DISTINCT FROM p_attempt)),
    false
  )
  FROM public.bsb_note_chunks c
  WHERE c.source_id = p_source_id AND c.source_revision = p_revision
$$;

-- -----------------------------------------------------------------------------
-- 4. Declare an attempt
-- -----------------------------------------------------------------------------
-- Returns 'already_ready', 'declared' or 'repair'.
CREATE FUNCTION public.bsb_note_index_declare(
  p_source_id uuid,
  p_revision bigint,
  p_version timestamptz,
  p_attempt uuid,
  p_hashes text[]
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_ready boolean;
  v_result text := 'declared';
BEGIN
  IF p_source_id IS NULL OR p_revision IS NULL OR p_version IS NULL OR p_attempt IS NULL
     OR p_hashes IS NULL OR array_ndims(p_hashes) IS DISTINCT FROM 1
     OR cardinality(p_hashes) NOT BETWEEN 1 AND 1000
     OR EXISTS (SELECT 1 FROM unnest(p_hashes) h WHERE h IS NULL OR h !~ '^[0-9a-f]{64}$') THEN
    RAISE EXCEPTION 'bsb_note_index_declare: invalid input'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  PERFORM public.bsb_note_index_lock_snapshot(p_source_id, p_revision, p_version);

  SELECT EXISTS (
    SELECT 1 FROM public.bsb_note_index_state st
    WHERE st.source_id = p_source_id AND st.status = 'ready' AND st.indexed_revision = p_revision
  ) INTO v_ready;

  IF v_ready THEN
    IF public.bsb_note_index_set_matches(p_source_id, p_revision, p_hashes) THEN
      RETURN 'already_ready';
    END IF;
    -- R1-B: a ready set that is not this revision's full set. Stop serving it, then replace it.
    DELETE FROM public.bsb_note_chunks
     WHERE source_id = p_source_id AND source_revision = p_revision;
    UPDATE public.bsb_note_index_state
       SET status = 'stale', indexed_revision = NULL, indexed_version = NULL, ready_at = NULL,
           chunk_count = 0
     WHERE source_id = p_source_id;
    v_result := 'repair';
  ELSE
    -- Rows of older attempts for this revision (never served: the revision is not ready).
    DELETE FROM public.bsb_note_chunks
     WHERE source_id = p_source_id AND source_revision = p_revision
       AND attempt_id IS DISTINCT FROM p_attempt;
  END IF;

  INSERT INTO public.bsb_note_index_attempts AS a (
    source_id, attempt_id, revision, version, hashes, declared_at, finalized_at
  )
  VALUES (p_source_id, p_attempt, p_revision, p_version, p_hashes, clock_timestamp(), NULL)
  ON CONFLICT (source_id) DO UPDATE
    SET attempt_id = EXCLUDED.attempt_id,
        revision = EXCLUDED.revision,
        version = EXCLUDED.version,
        hashes = EXCLUDED.hashes,
        declared_at = EXCLUDED.declared_at,
        finalized_at = NULL;

  RETURN v_result;
END;
$$;

-- -----------------------------------------------------------------------------
-- 5. Stage chunks for the live attempt
-- -----------------------------------------------------------------------------
CREATE FUNCTION public.bsb_note_index_stage(
  p_source_id uuid,
  p_revision bigint,
  p_version timestamptz,
  p_attempt uuid,
  p_chunks jsonb
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_att public.bsb_note_index_attempts%ROWTYPE;
  v_n integer;
BEGIN
  IF p_source_id IS NULL OR p_revision IS NULL OR p_version IS NULL OR p_attempt IS NULL
     OR p_chunks IS NULL OR jsonb_typeof(p_chunks) <> 'array'
     OR jsonb_array_length(p_chunks) NOT BETWEEN 1 AND 32 THEN
    RAISE EXCEPTION 'bsb_note_index_stage: invalid input' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  PERFORM public.bsb_note_index_lock_snapshot(p_source_id, p_revision, p_version);

  SELECT * INTO v_att FROM public.bsb_note_index_attempts a WHERE a.source_id = p_source_id;
  IF NOT FOUND OR v_att.attempt_id <> p_attempt OR v_att.revision <> p_revision
     OR v_att.version <> p_version OR v_att.finalized_at IS NOT NULL THEN
    RAISE EXCEPTION 'bsb_note_index_stage: attempt superseded' USING ERRCODE = 'BSB06';
  END IF;

  -- Each chunk must be the manifest's: its index in range, and the hash of its text (computed
  -- here, sha256 over UTF-8 like the TypeScript chunker) equal to the declared one.
  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_chunks) AS e
    WHERE jsonb_typeof(e->'chunk_index') IS DISTINCT FROM 'number'
       OR jsonb_typeof(e->'chunk_text') IS DISTINCT FROM 'string'
       OR (e->>'chunk_index')::numeric NOT BETWEEN 0 AND cardinality(v_att.hashes) - 1
       OR (e->>'chunk_index')::numeric <> trunc((e->>'chunk_index')::numeric)
       OR encode(sha256(convert_to(e->>'chunk_text', 'UTF8')), 'hex')
            IS DISTINCT FROM v_att.hashes[(e->>'chunk_index')::integer + 1]
       OR (e->>'content_sha256') IS DISTINCT FROM v_att.hashes[(e->>'chunk_index')::integer + 1]
  ) THEN
    RAISE EXCEPTION 'bsb_note_index_stage: chunk does not match the declared manifest'
      USING ERRCODE = 'BSB07';
  END IF;

  INSERT INTO public.bsb_note_chunks (
    source_id, source_revision, source_version, chunk_index, start_offset, end_offset,
    content_sha256, chunk_text, embedding, attempt_id
  )
  SELECT
    p_source_id, p_revision, p_version,
    (e->>'chunk_index')::integer,
    (e->>'start_offset')::integer,
    (e->>'end_offset')::integer,
    e->>'content_sha256',
    e->>'chunk_text',
    (e->'embedding')::text::vector,
    p_attempt
  FROM jsonb_array_elements(p_chunks) AS e
  ON CONFLICT (source_id, source_revision, chunk_index) DO UPDATE
    SET source_version = EXCLUDED.source_version,
        start_offset = EXCLUDED.start_offset,
        end_offset = EXCLUDED.end_offset,
        content_sha256 = EXCLUDED.content_sha256,
        chunk_text = EXCLUDED.chunk_text,
        embedding = EXCLUDED.embedding,
        attempt_id = EXCLUDED.attempt_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

-- -----------------------------------------------------------------------------
-- 6. Finalize the live attempt
-- -----------------------------------------------------------------------------
-- Returns 'indexed' or 'already_ready' (a repeated finalize of this attempt).
CREATE FUNCTION public.bsb_note_index_finalize(
  p_source_id uuid,
  p_revision bigint,
  p_version timestamptz,
  p_attempt uuid
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_att public.bsb_note_index_attempts%ROWTYPE;
BEGIN
  IF p_source_id IS NULL OR p_revision IS NULL OR p_version IS NULL OR p_attempt IS NULL THEN
    RAISE EXCEPTION 'bsb_note_index_finalize: invalid input'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  PERFORM public.bsb_note_index_lock_snapshot(p_source_id, p_revision, p_version);

  SELECT * INTO v_att FROM public.bsb_note_index_attempts a WHERE a.source_id = p_source_id;
  IF NOT FOUND OR v_att.attempt_id <> p_attempt OR v_att.revision <> p_revision
     OR v_att.version <> p_version THEN
    RAISE EXCEPTION 'bsb_note_index_finalize: attempt superseded' USING ERRCODE = 'BSB06';
  END IF;

  IF v_att.finalized_at IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM public.bsb_note_index_state st
       WHERE st.source_id = p_source_id AND st.status = 'ready'
         AND st.indexed_revision = p_revision
     ) THEN
    RETURN 'already_ready';
  END IF;

  IF NOT public.bsb_note_index_set_matches(p_source_id, p_revision, v_att.hashes, p_attempt) THEN
    RAISE EXCEPTION 'bsb_note_index_finalize: the stored set is not the declared manifest'
      USING ERRCODE = 'BSB02';
  END IF;

  INSERT INTO public.bsb_note_index_state AS st (
    source_id, status, indexed_revision, indexed_version, ready_at, chunk_count, last_error_code
  )
  VALUES (
    p_source_id, 'ready', p_revision, p_version, clock_timestamp(),
    cardinality(v_att.hashes), NULL
  )
  ON CONFLICT (source_id) DO UPDATE
    SET status = 'ready',
        indexed_revision = EXCLUDED.indexed_revision,
        indexed_version = EXCLUDED.indexed_version,
        ready_at = EXCLUDED.ready_at,
        chunk_count = EXCLUDED.chunk_count,
        last_error_code = NULL;

  UPDATE public.bsb_note_index_attempts SET finalized_at = clock_timestamp()
   WHERE source_id = p_source_id;
  RETURN 'indexed';
END;
$$;

-- -----------------------------------------------------------------------------
-- 7. Privileges
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.bsb_note_index_lock_snapshot(uuid, bigint, timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.bsb_note_index_set_matches(uuid, bigint, text[], uuid)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.bsb_note_index_declare(uuid, bigint, timestamptz, uuid, text[])
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.bsb_note_index_stage(uuid, bigint, timestamptz, uuid, jsonb)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.bsb_note_index_finalize(uuid, bigint, timestamptz, uuid)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.bsb_note_index_declare(uuid, bigint, timestamptz, uuid, text[])
  TO service_role;
GRANT EXECUTE ON FUNCTION public.bsb_note_index_stage(uuid, bigint, timestamptz, uuid, jsonb)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.bsb_note_index_finalize(uuid, bigint, timestamptz, uuid)
  TO service_role;
