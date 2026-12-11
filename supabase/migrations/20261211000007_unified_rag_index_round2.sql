-- =============================================================================
-- Unified RAG assistant, PR2 review round 2: pgvector schema, lock order, a sweep cursor and a
-- serialized purge
-- =============================================================================
-- R2-B1: bsb_note_index_publish() casts to an unqualified `vector` but pinned
-- search_path = public, pg_temp. PR1 supports pgvector installed in `public` or in `extensions`
-- (its vector functions use public, extensions). With pgvector in `extensions` the cast failed
-- and nothing could be published. The publish now resolves `vector` the same way PR1 does. A
-- missing schema in search_path is ignored, so the setting works for both layouts.
--
-- R2-B2: bsb_note_index_record_attempt() locked the state row first; its upsert over a ready row
-- fired the ready guard, which then took FOR SHARE on the source. A revocation locks the source
-- first and the state row second (through the invalidation trigger). Opposite orders deadlock,
-- and Postgres aborted one side, sometimes the revocation. The function now takes the source
-- lock first, so every writer of the state row locks source then state. Audit of 000006: publish
-- (source, then chunks, then state), sweep (source FOR UPDATE, then chunks, then state) and
-- bsb_index_candidates (no row locks) already follow that order.
--
-- R2-S1: sweep v2 re-selected recently expired notes that were already clean (no chunks, no
-- answers, not ready) on every call, because they qualify for the in-flight answer-write
-- safeguard until a day has passed. With 200 or more such notes it never reported drained.
-- sweep_ineligible_bsb_content_v3() takes a keyset cursor (p_after) for those clean notes: each
-- call still locks and checks each one once per erasure run (the safeguard), then moves past it.
-- Notes with stored text or a ready index are always selected first and need no cursor (a sweep
-- clears them). The cursor never moves past a note skipped for a lock, so a skipped note is
-- retried on the next call and drained stays false until it is checked. A second concurrent
-- sweep returns busy (drained = false) instead of waiting on row locks.
--
-- R2-S2: the daily route and the 6-hourly job could purge at the same time; the second runner
-- found its rows already purged, updated 0 and reported drained. purge_deleted_thread_answers_v2()
-- takes a transaction-level advisory lock: a runner that cannot take it returns busy (not
-- drained). drained is read from the database after the purge (nothing left to purge), not
-- inferred from the row count.
--
-- Append-only: alters one function's settings, replaces one body (same signature) and adds two
-- functions. New functions are service-role only.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. R2-B1: publish resolves `vector` in public or extensions
-- -----------------------------------------------------------------------------
ALTER FUNCTION public.bsb_note_index_publish(uuid, bigint, timestamptz, jsonb)
  SET search_path = public, extensions, pg_temp;

-- -----------------------------------------------------------------------------
-- 2. R2-B2: attempt bookkeeping locks the source before the state row
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.bsb_note_index_record_attempt(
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

  -- Lock order: source, then state (the order a revocation and its invalidation trigger use).
  PERFORM 1 FROM public.bsb_okf_sources s WHERE s.id = p_source_id FOR SHARE;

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
-- 3. R2-S1: sweep v3 with a cursor over already-clean, recently expired notes
-- -----------------------------------------------------------------------------
-- Same erasure as v2 (20261211000006, section 4). Differences:
-- * p_after: clean notes (no stored text, not ready) are taken in id order after p_after. Pass
--   NULL on the first call of a run and next_after on the next call.
-- * next_after: the last clean note this call checked, or p_after if it checked none. It does
--   not move past a clean note skipped for a lock.
-- * busy: another sweep holds the sweep lock; nothing was done and drained is false.
CREATE FUNCTION public.sweep_ineligible_bsb_content_v3(
  p_limit integer DEFAULT 200,
  p_after uuid DEFAULT NULL
)
RETURNS TABLE (
  sources_swept integer,
  sources_skipped integer,
  chunks_deleted integer,
  answers_purged integer,
  drained boolean,
  busy boolean,
  next_after uuid
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '2s'
AS $$
DECLARE
  v_row record;
  v_src public.bsb_okf_sources%ROWTYPE;
  v_started timestamptz := clock_timestamp();
  v_limit integer := least(greatest(coalesce(p_limit, 200), 1), 1000);
  v_selected integer := 0;
  v_stopped boolean := false;
  v_sources integer := 0;
  v_skipped integer := 0;
  v_chunks integer := 0;
  v_answers integer := 0;
  v_cursor uuid := p_after;
  v_cursor_held boolean := false;
  v_n integer;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtextextended('bsb_erasure_sweep', 0)) THEN
    RETURN QUERY SELECT 0, 0, 0, 0, false, true, p_after;
    RETURN;
  END IF;

  FOR v_row IN
    SELECT c.id, (c.has_stored_text OR c.is_ready) AS has_content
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
    WHERE c.has_stored_text OR c.is_ready
       OR (c.deadline_just_passed AND (p_after IS NULL OR c.id > p_after))
    ORDER BY (c.has_stored_text OR c.is_ready) DESC, c.id
    LIMIT v_limit
  LOOP
    v_selected := v_selected + 1;
    IF clock_timestamp() - v_started > interval '4 seconds' THEN
      v_stopped := true;
      EXIT;
    END IF;
    BEGIN
      SELECT * INTO v_src FROM public.bsb_okf_sources s WHERE s.id = v_row.id FOR UPDATE;
      IF FOUND AND NOT public.bsb_okf_eligibility(
        v_src.tenant_key, v_src.decision, v_src.revoked_at, v_src.source_owner_email,
        v_src.classification, v_src.processor, v_src.acl_checked_at, v_src.retention_rule,
        v_src.retention_until, v_src.expires_at, clock_timestamp()
      ) THEN
        DELETE FROM public.bsb_note_chunks
         WHERE source_id = v_row.id AND source_revision <= v_src.content_revision;
        GET DIAGNOSTICS v_n = ROW_COUNT;
        v_chunks := v_chunks + v_n;
        UPDATE public.bsb_note_index_state
           SET status = 'stale', indexed_revision = NULL, indexed_version = NULL,
               ready_at = NULL, chunk_count = 0
         WHERE source_id = v_row.id AND status <> 'stale'
           AND (indexed_revision IS NULL OR indexed_revision <= v_src.content_revision);
        v_answers := v_answers + public.unified_rag_purge_answers_for_source(
          v_row.id, 'bsb_source_ineligible', v_src.content_revision
        );
        v_sources := v_sources + 1;
      END IF;
      IF NOT v_row.has_content AND NOT v_cursor_held THEN
        v_cursor := v_row.id;
      END IF;
    EXCEPTION WHEN lock_not_available THEN
      v_skipped := v_skipped + 1;
      IF NOT v_row.has_content THEN
        v_cursor_held := true;
      END IF;
    END;
  END LOOP;

  DELETE FROM public.bsb_note_chunks c
  USING public.bsb_okf_sources s
  WHERE s.id = c.source_id AND c.source_revision <> s.content_revision;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_chunks := v_chunks + v_n;

  RETURN QUERY SELECT
    v_sources, v_skipped, v_chunks, v_answers,
    (NOT v_stopped AND v_skipped = 0 AND v_selected < v_limit),
    false,
    v_cursor;
END;
$$;

COMMENT ON FUNCTION public.sweep_ineligible_bsb_content_v3(integer, uuid) IS
  'sweep v2 plus a cursor over already-clean recently expired notes (p_after, next_after) and a busy result when another sweep runs. Service role only.';

-- -----------------------------------------------------------------------------
-- 4. R2-S2: one purge runner at a time
-- -----------------------------------------------------------------------------
-- busy: another runner holds the purge lock; nothing was purged and drained is false.
-- drained: after this call, no answer in a thread past retention is left unpurged.
CREATE FUNCTION public.purge_deleted_thread_answers_v2(p_limit integer DEFAULT 500)
RETURNS TABLE (
  purged integer,
  drained boolean,
  busy boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_purged integer;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtextextended('purge_deleted_thread_answers', 0)) THEN
    RETURN QUERY SELECT 0, false, true;
    RETURN;
  END IF;

  v_purged := public.purge_deleted_thread_answers(p_limit);

  RETURN QUERY SELECT
    v_purged,
    NOT EXISTS (
      SELECT 1
      FROM public.unified_ai_turns t
      JOIN public.unified_ai_threads th ON th.id = t.thread_id
      JOIN public.unified_ai_turn_answers pa ON pa.turn_id = t.id AND pa.purged_at IS NULL
      WHERE th.deleted_at IS NOT NULL
        AND th.deleted_at < now() - public.unified_rag_deleted_thread_retention()
    ),
    false;
END;
$$;

COMMENT ON FUNCTION public.purge_deleted_thread_answers_v2(integer) IS
  'purge_deleted_thread_answers serialized by an advisory lock, with drained and busy. Service role only.';

-- -----------------------------------------------------------------------------
-- 5. Privileges
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.sweep_ineligible_bsb_content_v3(integer, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.purge_deleted_thread_answers_v2(integer)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.sweep_ineligible_bsb_content_v3(integer, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.purge_deleted_thread_answers_v2(integer) TO service_role;
