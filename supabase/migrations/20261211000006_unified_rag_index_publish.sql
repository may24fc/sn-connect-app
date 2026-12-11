-- =============================================================================
-- Unified RAG assistant, PR2 review round 1: atomic index publish, attempt bookkeeping,
-- a sweep that says whether it drained, and the reconcile candidate query
-- =============================================================================
-- B2: the indexer wrote chunks and the ready mark in separate requests. Two workers on the same
-- revision (an Inngest run and the backfill; the Inngest concurrency key covers only Inngest)
-- could interleave delete/insert/mark and leave a ready mark over a partial set, or a refused mark
-- over a deleted set. bsb_note_index_publish() replaces a revision's chunks AND sets the ready mark
-- in one transaction, serialized per note by an advisory lock, after checking the note is
-- eligible at exactly the revision and version that were embedded. Readers see the old state or
-- the new one, never a mix. A worker that dies before or during the call leaves nothing behind.
--
-- The ready guard now reports a chunk-count mismatch with its own SQLSTATE (BSB01), so callers
-- can tell an indexer bug from real supersession (23514, unchanged).
--
-- bsb_note_index_record_attempt(): counts an attempt atomically (no lost update between two
-- workers) and never downgrades a ready mark for the current revision.
--
-- B3: sweep_ineligible_bsb_content() stops starting notes after about 4 s, so a short run did
-- not mean "nothing left". sweep_ineligible_bsb_content_v2() is the same sweep plus `drained`:
-- true only when it went through every candidate it selected, skipped none for a lock, and
-- selected fewer than its limit. The old function stays for compatibility; the reconcile now
-- calls v2.
--
-- S1: bsb_index_candidates() applies eligibility, staleness and the oldest-attempt order in the
-- database before the limit, so the PostgREST row cap can no longer hide notes. Returns one JSON
-- object (counts and ids), so the cap does not apply to it either.
--
-- Append-only: adds functions and replaces only the ready guard's body (same signature, same
-- trigger). All new functions are service-role only.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Ready guard: a distinct error for a chunk-count mismatch
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.bsb_note_index_state_ready_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_src public.bsb_okf_sources%ROWTYPE;
BEGIN
  IF NEW.status <> 'ready' THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_src FROM public.bsb_okf_sources s WHERE s.id = NEW.source_id FOR SHARE;

  IF NOT FOUND
     OR v_src.content_revision <> NEW.indexed_revision
     OR v_src.source_modified_at <> NEW.indexed_version
     OR NOT public.bsb_okf_eligibility(
       v_src.tenant_key, v_src.decision, v_src.revoked_at, v_src.source_owner_email,
       v_src.classification, v_src.processor, v_src.acl_checked_at, v_src.retention_rule,
       v_src.retention_until, v_src.expires_at, clock_timestamp()
     ) THEN
    RAISE EXCEPTION 'bsb_note_index_state: source is not eligible at this revision'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.chunk_count < 1 OR NEW.chunk_count <> (
    SELECT count(*) FROM public.bsb_note_chunks c
    WHERE c.source_id = NEW.source_id AND c.source_revision = NEW.indexed_revision
  ) THEN
    RAISE EXCEPTION 'bsb_note_index_state: chunk_count does not match the stored chunks'
      USING ERRCODE = 'BSB01';
  END IF;
  RETURN NEW;
END;
$$;

-- -----------------------------------------------------------------------------
-- 2. Atomic publish
-- -----------------------------------------------------------------------------
-- p_chunks: a JSON array of {chunk_index, start_offset, end_offset, content_sha256, chunk_text,
-- embedding} (embedding a JSON array of 1536 numbers), 1 to 1000 elements. Every row still goes
-- through bsb_note_chunks_guard and the table's CHECKs, and the mark through the ready guard.
-- Errors: 23514 = superseded (not eligible at this revision and version); 22023 = bad input;
-- 55P03 = another publish for this note held the lock past lock_timeout (retryable).
-- Returns the number of chunks published.
CREATE FUNCTION public.bsb_note_index_publish(
  p_source_id uuid,
  p_revision bigint,
  p_version timestamptz,
  p_chunks jsonb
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
BEGIN
  IF p_source_id IS NULL OR p_revision IS NULL OR p_version IS NULL
     OR p_chunks IS NULL OR jsonb_typeof(p_chunks) <> 'array'
     OR jsonb_array_length(p_chunks) NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'bsb_note_index_publish: invalid input' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- One publish per note at a time, whoever runs it (Inngest, the backfill, a retry).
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
    RAISE EXCEPTION 'bsb_note_index_publish: superseded' USING ERRCODE = 'check_violation';
  END IF;

  DELETE FROM public.bsb_note_chunks
   WHERE source_id = p_source_id AND source_revision = p_revision;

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
  FROM jsonb_array_elements(p_chunks) AS e;
  GET DIAGNOSTICS v_n = ROW_COUNT;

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

COMMENT ON FUNCTION public.bsb_note_index_publish(uuid, bigint, timestamptz, jsonb) IS
  'Replaces one note revision''s chunks and sets its ready mark in one transaction. Service role only.';

-- -----------------------------------------------------------------------------
-- 3. Attempt bookkeeping
-- -----------------------------------------------------------------------------
-- p_status: 'pending' (an attempt starts) or 'failed' (it ended with p_error_code). A ready mark
-- is never downgraded here: another worker may have published while this one ran.
CREATE FUNCTION public.bsb_note_index_record_attempt(
  p_source_id uuid,
  p_status text,
  p_error_code text DEFAULT NULL,
  p_count_attempt boolean DEFAULT true
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_status NOT IN ('pending', 'failed')
     OR (p_error_code IS NOT NULL AND p_error_code !~ '^[a-z][a-z0-9_]{0,63}$') THEN
    RAISE EXCEPTION 'bsb_note_index_record_attempt: invalid input'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  INSERT INTO public.bsb_note_index_state AS st (
    source_id, status, attempt_count, last_attempt_at, last_error_code
  )
  VALUES (
    p_source_id, p_status, CASE WHEN p_count_attempt THEN 1 ELSE 0 END, clock_timestamp(),
    p_error_code
  )
  ON CONFLICT (source_id) DO UPDATE
    SET attempt_count = st.attempt_count + CASE WHEN p_count_attempt THEN 1 ELSE 0 END,
        last_attempt_at = clock_timestamp(),
        status = CASE WHEN st.status = 'ready' THEN 'ready' ELSE EXCLUDED.status END,
        last_error_code = CASE WHEN st.status = 'ready' THEN st.last_error_code
                               ELSE EXCLUDED.last_error_code END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 4. Sweep v2: the same sweep, plus whether it drained
-- -----------------------------------------------------------------------------
-- Body identical to sweep_ineligible_bsb_content (20261211000003, section 7) except for the
-- counters behind `drained`. See that function for the locking and timing contract.
CREATE FUNCTION public.sweep_ineligible_bsb_content_v2(p_limit integer DEFAULT 200)
RETURNS TABLE (
  sources_swept integer,
  sources_skipped integer,
  chunks_deleted integer,
  answers_purged integer,
  drained boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '2s'
AS $$
DECLARE
  v_id uuid;
  v_src public.bsb_okf_sources%ROWTYPE;
  v_started timestamptz := clock_timestamp();
  v_limit integer := least(greatest(coalesce(p_limit, 200), 1), 1000);
  v_selected integer := 0;
  v_stopped boolean := false;
  v_sources integer := 0;
  v_skipped integer := 0;
  v_chunks integer := 0;
  v_answers integer := 0;
  v_n integer;
BEGIN
  FOR v_id IN
    SELECT c.id
    FROM (
      SELECT
        s.id,
        (
          EXISTS (SELECT 1 FROM public.bsb_note_chunks ch WHERE ch.source_id = s.id)
          OR EXISTS (
            SELECT 1
            FROM public.unified_ai_turn_answer_bsb_sources r
            JOIN public.unified_ai_turn_answers a ON a.turn_id = r.turn_id
            WHERE r.bsb_source_id = s.id AND a.purged_at IS NULL
          )
        ) AS has_stored_text,
        EXISTS (
          SELECT 1 FROM public.bsb_note_index_state st
          WHERE st.source_id = s.id AND st.status = 'ready'
        ) AS is_ready,
        (
          (s.expires_at <= clock_timestamp()
            AND s.expires_at > clock_timestamp() - interval '1 day')
          OR (s.retention_rule = 'until'
            AND s.retention_until <= clock_timestamp()
            AND s.retention_until > clock_timestamp() - interval '1 day')
        ) AS deadline_just_passed
      FROM public.bsb_okf_sources s
      WHERE NOT public.bsb_okf_eligibility(
        s.tenant_key, s.decision, s.revoked_at, s.source_owner_email, s.classification,
        s.processor, s.acl_checked_at, s.retention_rule, s.retention_until, s.expires_at,
        clock_timestamp()
      )
    ) c
    WHERE c.has_stored_text OR c.is_ready OR c.deadline_just_passed
    ORDER BY c.has_stored_text DESC, c.id
    LIMIT v_limit
  LOOP
    v_selected := v_selected + 1;
    IF clock_timestamp() - v_started > interval '4 seconds' THEN
      v_stopped := true;
      EXIT;
    END IF;
    BEGIN
      SELECT * INTO v_src FROM public.bsb_okf_sources s WHERE s.id = v_id FOR UPDATE;
      CONTINUE WHEN NOT FOUND;
      CONTINUE WHEN public.bsb_okf_eligibility(
        v_src.tenant_key, v_src.decision, v_src.revoked_at, v_src.source_owner_email,
        v_src.classification, v_src.processor, v_src.acl_checked_at, v_src.retention_rule,
        v_src.retention_until, v_src.expires_at, clock_timestamp()
      );

      DELETE FROM public.bsb_note_chunks
       WHERE source_id = v_id AND source_revision <= v_src.content_revision;
      GET DIAGNOSTICS v_n = ROW_COUNT;
      v_chunks := v_chunks + v_n;
      UPDATE public.bsb_note_index_state
         SET status = 'stale', indexed_revision = NULL, indexed_version = NULL, ready_at = NULL,
             chunk_count = 0
       WHERE source_id = v_id AND status <> 'stale'
         AND (indexed_revision IS NULL OR indexed_revision <= v_src.content_revision);
      v_answers := v_answers + public.unified_rag_purge_answers_for_source(
        v_id, 'bsb_source_ineligible', v_src.content_revision
      );
      v_sources := v_sources + 1;
    EXCEPTION WHEN lock_not_available THEN
      v_skipped := v_skipped + 1;
    END;
  END LOOP;

  DELETE FROM public.bsb_note_chunks c
  USING public.bsb_okf_sources s
  WHERE s.id = c.source_id AND c.source_revision <> s.content_revision;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_chunks := v_chunks + v_n;

  RETURN QUERY SELECT
    v_sources, v_skipped, v_chunks, v_answers,
    (NOT v_stopped AND v_skipped = 0 AND v_selected < v_limit);
END;
$$;

COMMENT ON FUNCTION public.sweep_ineligible_bsb_content_v2(integer) IS
  'sweep_ineligible_bsb_content plus drained: false when it stopped early, skipped a locked note or filled its limit. Service role only.';

-- -----------------------------------------------------------------------------
-- 5. Reconcile and backfill candidates
-- -----------------------------------------------------------------------------
-- Eligible notes (the database rule, judged now) whose index is missing or not ready at the
-- current revision, never-attempted first, then oldest attempt, then id; at most p_limit ids
-- (1 to 1000). p_source_ids, when given, restricts every count and id to those notes (the local
-- real-stack test uses it). Counts and ids only.
CREATE FUNCTION public.bsb_index_candidates(
  p_limit integer DEFAULT 200,
  p_source_ids uuid[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH eligible AS (
    SELECT s.id, s.content_revision, st.status, st.indexed_revision, st.last_attempt_at
    FROM public.bsb_okf_sources s
    LEFT JOIN public.bsb_note_index_state st ON st.source_id = s.id
    WHERE (p_source_ids IS NULL OR s.id = ANY (p_source_ids))
      AND public.bsb_okf_eligibility(
        s.tenant_key, s.decision, s.revoked_at, s.source_owner_email, s.classification,
        s.processor, s.acl_checked_at, s.retention_rule, s.retention_until, s.expires_at,
        clock_timestamp()
      )
  ),
  stale AS (
    SELECT id, last_attempt_at FROM eligible
    WHERE NOT (status IS NOT DISTINCT FROM 'ready' AND indexed_revision = content_revision)
  ),
  picked AS (
    SELECT id, last_attempt_at FROM stale
    ORDER BY last_attempt_at ASC NULLS FIRST, id
    LIMIT least(greatest(coalesce(p_limit, 200), 1), 1000)
  )
  SELECT jsonb_build_object(
    'eligible', (SELECT count(*) FROM eligible),
    'stale', (SELECT count(*) FROM stale),
    'ids', coalesce(
      (SELECT jsonb_agg(id ORDER BY last_attempt_at ASC NULLS FIRST, id) FROM picked),
      '[]'::jsonb
    )
  )
$$;

-- -----------------------------------------------------------------------------
-- 6. Privileges
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.bsb_note_index_publish(uuid, bigint, timestamptz, jsonb)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.bsb_note_index_record_attempt(uuid, text, text, boolean)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sweep_ineligible_bsb_content_v2(integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.bsb_index_candidates(integer, uuid[])
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.bsb_note_index_publish(uuid, bigint, timestamptz, jsonb)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.bsb_note_index_record_attempt(uuid, text, text, boolean)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.sweep_ineligible_bsb_content_v2(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.bsb_index_candidates(integer, uuid[]) TO service_role;
