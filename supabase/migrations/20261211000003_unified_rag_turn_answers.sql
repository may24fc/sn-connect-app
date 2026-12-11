-- =============================================================================
-- Unified RAG assistant, PR1 (2 of 2): turn metadata and the server-only answer store
-- =============================================================================
-- unified_ai_turns is readable by its owner through the API. Prose generated from a meeting note
-- must not be: after a revoke, the owner could otherwise read the derived text directly and skip
-- the redaction. So v2 answers live in unified_ai_turn_answers, which no role can read or write
-- directly, the service role included. The only ways in and out are two functions:
--   * persist_unified_turn_answer  writes the answer and its meeting-note refs atomically, under a
--                                  share lock on every referenced note, and stores the redaction
--                                  marker instead of the text if any note is no longer eligible
--                                  at the revision the answer was generated from;
--   * read_unified_turn_answers    returns the redaction marker for any answer whose notes are no
--                                  longer eligible or have moved to a new revision, whether or not
--                                  cleanup has run yet.
-- The meeting notes an answer used (every note shown to the model, cited or not) are typed rows in
-- unified_ai_turn_answer_bsb_sources, so purges join on real foreign keys.
--
-- Erasure contract (consultant 2026-12-11; owner-approved guarantee):
--   1. No function returns note-derived text when the latest committed note row is ineligible at
--      read time.
--   2. Nothing note-derived is stored unless the note is eligible at the wall clock read under its
--      row lock.
--   3. Any lock holder that finds the note ineligible erases everything up to that revision. Pure
--      expiry (expires_at or retention_until passing with no update) is erased within one sweep
--      interval: 24 hours, by the daily sweep.
--   4. Erasure only happens under that lock.
-- Owner guarantee: when a note reaches its expiry or retention date, its answers are unreadable
-- immediately and their stored text is erased within 24 hours. Edits and revocations erase at once,
-- in the updating transaction, under the row lock. A renewal that takes the row lock before the
-- deadline keeps its existing answers (owner decision 2026-12-11).
--
-- Purges (text and citations cleared, purged_at and purge_reason set):
--   * a note becomes ineligible by an update (revoke, back to draft, expiry moved into the past,
--     ...)                                                     -> bsb_source_withdrawn
--   * a note's content changes (okf, Drive file, version)      -> bsb_source_changed
--     (owner decision 2026-12-11: erase answers built on the old version)
--   * a renewal that takes the row lock after the deadline (eligibility flips back; answers
--     on the older revision)                                   -> bsb_source_ineligible
--   * a note is deleted                                        -> bsb_source_deleted
--   * a note expires with no update (sweep_ineligible_bsb_content, run by the daily reconcile)
--                                                              -> bsb_source_ineligible
--   * the thread was soft-deleted more than the retention period ago
--     (purge_deleted_thread_answers, run by a daily cron; deleted_at is stamped by the database)
--                                                              -> thread_retention
-- Expiry is always judged at clock_timestamp() read after the relevant row lock, never at now().

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = public, extensions;

DO $$
BEGIN
  IF current_setting('lock_timeout') <> '5s' THEN
    RAISE EXCEPTION 'lock_timeout is not in effect; refusing to alter tables';
  END IF;
END;
$$;

-- Retention for answers in soft-deleted threads. Owner decision 2026-12-11: 7 days.
-- This is the only place the number lives.
CREATE FUNCTION public.unified_rag_deleted_thread_retention()
RETURNS interval
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$ SELECT interval '7 days' $$;

-- -----------------------------------------------------------------------------
-- 1. Turn metadata (server-controlled) and the meeting-note role gate
-- -----------------------------------------------------------------------------
-- Constant defaults make these metadata-only additions; the CHECKs scan the (small) table once.
-- Existing rows are v1 answers that completed and used no v2 notes.
ALTER TABLE public.unified_ai_turns
  ADD COLUMN intent text
    CONSTRAINT unified_ai_turns_intent_check CHECK (
      intent IS NULL OR intent IN (
        'lookup', 'summarize', 'catalog', 'compare', 'performance', 'chitchat', 'out_of_scope'
      )
    ),
  ADD COLUMN answer_version smallint NOT NULL DEFAULT 1
    CONSTRAINT unified_ai_turns_answer_version_check CHECK (answer_version IN (1, 2)),
  ADD COLUMN status text NOT NULL DEFAULT 'complete'
    CONSTRAINT unified_ai_turns_status_check CHECK (status IN ('complete', 'aborted', 'error')),
  ADD COLUMN uses_bsb boolean NOT NULL DEFAULT false;

-- The owner inserts the turn through RLS (proving thread ownership) with these four columns at
-- their defaults; persist_unified_turn_answer sets them. Browser roles can never set or change
-- them, so uses_bsb, which the RLS gate below relies on, is always the server's statement.
-- SECURITY INVOKER on purpose: current_user is the caller's role.
CREATE FUNCTION public.unified_ai_turns_server_columns()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_user NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.intent IS NOT NULL OR NEW.answer_version <> 1 OR NEW.status <> 'complete'
       OR NEW.uses_bsb THEN
      RAISE EXCEPTION 'unified_ai_turns: intent, answer_version, status and uses_bsb are set by the server'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF NEW.intent IS DISTINCT FROM OLD.intent OR NEW.answer_version <> OLD.answer_version
     OR NEW.status <> OLD.status OR NEW.uses_bsb <> OLD.uses_bsb THEN
    RAISE EXCEPTION 'unified_ai_turns: intent, answer_version, status and uses_bsb are set by the server'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER unified_ai_turns_server_columns
  BEFORE INSERT OR UPDATE ON public.unified_ai_turns
  FOR EACH ROW EXECUTE FUNCTION public.unified_ai_turns_server_columns();

-- Same policies as 20261204000002, plus the uses_bsb clause: a turn whose answer drew on meeting
-- notes stays hidden from an owner who is no longer an AI admin, as bsb_source_id does for v1.
DROP POLICY unified_ai_turns_select_own ON public.unified_ai_turns;
CREATE POLICY unified_ai_turns_select_own ON public.unified_ai_turns
  FOR SELECT TO authenticated USING (
    user_id = auth.uid()
    AND EXISTS (SELECT 1 FROM public.unified_ai_threads t WHERE t.id = thread_id AND t.user_id = auth.uid() AND t.deleted_at IS NULL)
    AND (performance_answer IS NULL OR user_has_any_role(auth.uid(), ARRAY['admin', 'super_admin']::text[]))
    AND (bsb_source_id IS NULL OR user_has_any_role(auth.uid(), ARRAY['admin', 'super_admin']::text[]))
    AND (NOT uses_bsb OR user_has_any_role(auth.uid(), ARRAY['admin', 'super_admin']::text[]))
  );

DROP POLICY unified_ai_turns_insert_own ON public.unified_ai_turns;
CREATE POLICY unified_ai_turns_insert_own ON public.unified_ai_turns
  FOR INSERT TO authenticated WITH CHECK (
    user_id = auth.uid()
    AND EXISTS (SELECT 1 FROM public.unified_ai_threads t WHERE t.id = thread_id AND t.user_id = auth.uid() AND t.deleted_at IS NULL)
    AND (performance_answer IS NULL OR user_has_any_role(auth.uid(), ARRAY['admin', 'super_admin']::text[]))
    AND (bsb_source_id IS NULL OR user_has_any_role(auth.uid(), ARRAY['admin', 'super_admin']::text[]))
    AND (NOT uses_bsb OR user_has_any_role(auth.uid(), ARRAY['admin', 'super_admin']::text[]))
  );

-- -----------------------------------------------------------------------------
-- 2. Citation shape
-- -----------------------------------------------------------------------------
-- citations: [{n, kind, sourceId, chunkIndex, ...}] with no text. Every element must be an object
-- with only known keys, each present key must have the right type and form, and each kind must
-- carry its required keys:
--   knowledge: n, kind, sourceId, chunkIndex          (optional: version)
--   bsb:       n, kind, sourceId, chunkIndex, revision, version, start, end, sha256
-- Strings are short tokens (UUIDs, timestamps, hashes), so no quoted text can be stored here.
CREATE FUNCTION public.unified_rag_citations_are_valid(p_citations jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog
AS $$
DECLARE
  e jsonb;
  k text;
  v_kind text;
  uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  token_re constant text := '^[0-9A-Za-z:.+_-]{1,64}$';
BEGIN
  IF p_citations IS NULL OR jsonb_typeof(p_citations) <> 'array'
     OR jsonb_array_length(p_citations) > 200 THEN
    RETURN false;
  END IF;

  FOR e IN SELECT value FROM jsonb_array_elements(p_citations) LOOP
    IF jsonb_typeof(e) <> 'object' THEN
      RETURN false;
    END IF;

    FOR k IN SELECT jsonb_object_keys(e) LOOP
      IF k NOT IN ('n', 'kind', 'sourceId', 'chunkIndex', 'revision', 'version', 'start', 'end',
                   'sha256') THEN
        RETURN false;
      END IF;
    END LOOP;

    -- Integers are JSON numbers written as plain digits.
    FOREACH k IN ARRAY ARRAY['n', 'chunkIndex', 'revision', 'start', 'end'] LOOP
      IF e ? k AND NOT (jsonb_typeof(e -> k) = 'number' AND (e ->> k) ~ '^[0-9]{1,9}$') THEN
        RETURN false;
      END IF;
    END LOOP;
    FOREACH k IN ARRAY ARRAY['kind', 'sourceId', 'version', 'sha256'] LOOP
      IF e ? k AND jsonb_typeof(e -> k) <> 'string' THEN
        RETURN false;
      END IF;
    END LOOP;

    IF NOT (e ? 'n' AND e ? 'kind' AND e ? 'sourceId' AND e ? 'chunkIndex') THEN
      RETURN false;
    END IF;
    IF (e ->> 'n')::integer < 1 OR (e ->> 'sourceId') !~ uuid_re THEN
      RETURN false;
    END IF;
    IF e ? 'version' AND (e ->> 'version') !~ token_re THEN
      RETURN false;
    END IF;

    v_kind := e ->> 'kind';
    IF v_kind = 'knowledge' THEN
      IF e ? 'revision' OR e ? 'start' OR e ? 'end' OR e ? 'sha256' THEN
        RETURN false;
      END IF;
    ELSIF v_kind = 'bsb' THEN
      IF NOT (e ? 'revision' AND e ? 'version' AND e ? 'start' AND e ? 'end' AND e ? 'sha256') THEN
        RETURN false;
      END IF;
      IF (e ->> 'revision')::bigint < 1
         OR (e ->> 'end')::integer <= (e ->> 'start')::integer
         OR (e ->> 'sha256') !~ '^[0-9a-f]{64}$' THEN
        RETURN false;
      END IF;
    ELSE
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END;
$$;

-- -----------------------------------------------------------------------------
-- 3. Answer store and its meeting-note refs (function access only)
-- -----------------------------------------------------------------------------
CREATE TABLE public.unified_ai_turn_answers (
  turn_id uuid PRIMARY KEY REFERENCES public.unified_ai_turns(id) ON DELETE CASCADE,
  answer text CHECK (answer IS NULL OR char_length(answer) <= 20000),
  citations jsonb NOT NULL DEFAULT '[]'::jsonb
    CONSTRAINT unified_ai_turn_answers_citations_check
    CHECK (public.unified_rag_citations_are_valid(citations)),
  model text NOT NULL CHECK (model ~ '^[A-Za-z0-9._:-]{1,100}$'),
  prompt_tokens integer CHECK (prompt_tokens IS NULL OR prompt_tokens >= 0),
  completion_tokens integer CHECK (completion_tokens IS NULL OR completion_tokens >= 0),
  purged_at timestamptz,
  purge_reason text CHECK (
    purge_reason IS NULL OR purge_reason IN (
      'bsb_source_withdrawn', 'bsb_source_changed', 'bsb_source_deleted',
      'bsb_source_ineligible', 'thread_retention'
    )
  ),
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT unified_ai_turn_answers_purge_check CHECK (
    (purged_at IS NULL AND purge_reason IS NULL AND answer IS NOT NULL)
    OR (purged_at IS NOT NULL AND purge_reason IS NOT NULL AND answer IS NULL
        AND citations = '[]'::jsonb)
  )
);

COMMENT ON TABLE public.unified_ai_turn_answers IS
  'v2 answers for unified_ai_turns. Written only by persist_unified_turn_answer and read only through read_unified_turn_answers; purged when a referenced BSB note is withdrawn, changed, deleted or expires, and after thread retention.';

-- Every meeting note shown to the model for the answer, at the revision it was read. The note
-- foreign key cascades on delete; the BEFORE DELETE trigger below purges the answer first.
CREATE TABLE public.unified_ai_turn_answer_bsb_sources (
  turn_id uuid NOT NULL REFERENCES public.unified_ai_turns(id) ON DELETE CASCADE,
  bsb_source_id uuid NOT NULL REFERENCES public.bsb_okf_sources(id) ON DELETE CASCADE,
  source_version timestamptz NOT NULL,
  source_revision bigint NOT NULL CHECK (source_revision >= 1),
  PRIMARY KEY (turn_id, bsb_source_id)
);

CREATE INDEX unified_ai_turn_answer_bsb_sources_source_idx
  ON public.unified_ai_turn_answer_bsb_sources (bsb_source_id);

ALTER TABLE public.unified_ai_turn_answers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.unified_ai_turn_answers FORCE ROW LEVEL SECURITY;
ALTER TABLE public.unified_ai_turn_answer_bsb_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.unified_ai_turn_answer_bsb_sources FORCE ROW LEVEL SECURITY;
-- Deliberately no policies and no grants to any role, the service role included: every write
-- goes through persist_unified_turn_answer and every read through read_unified_turn_answers, so
-- the eligibility checks they apply cannot be skipped.
REVOKE ALL ON public.unified_ai_turn_answers FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON public.unified_ai_turn_answer_bsb_sources FROM PUBLIC, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 4. Atomic answer write
-- -----------------------------------------------------------------------------
-- Called by the server after it has proved, through RLS, that the caller owns the turn (the turn
-- was inserted with the caller's RLS client). p_bsb_refs lists every meeting note shown to the
-- model: [{"sourceId": uuid, "version": timestamptz, "revision": bigint}]. In one transaction:
--   1. lock the turn and every referenced note (FOR SHARE, in id order, so writers never
--      deadlock); a revoke or content change in flight either commits first or waits for us;
--   2. recheck each note: it still exists, is eligible, and is at the same revision and version;
--   3. set the turn's server columns and store either the answer or, if any check failed, the
--      redaction marker with the reason; record the refs.
-- Every BSB citation must name a note in p_bsb_refs at the same revision.
-- Returns stored = false with the reason when the marker was stored instead of the text.
CREATE FUNCTION public.persist_unified_turn_answer(
  p_turn_id uuid,
  p_intent text,
  p_status text,
  p_answer text,
  p_citations jsonb,
  p_model text,
  p_prompt_tokens integer DEFAULT NULL,
  p_completion_tokens integer DEFAULT NULL,
  p_bsb_refs jsonb DEFAULT '[]'::jsonb
)
RETURNS TABLE (stored boolean, purge_reason text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ref_count integer;
  v_distinct integer;
  v_reason text;
  v_now timestamptz;
BEGIN
  -- Validate everything a constraint would check, before any write, with fixed messages: a
  -- constraint violation's DETAIL echoes the failing row, which would put answer prose in error
  -- responses and logs.
  IF p_intent IS NULL OR p_intent NOT IN (
    'lookup', 'summarize', 'catalog', 'compare', 'performance', 'chitchat', 'out_of_scope'
  ) THEN
    RAISE EXCEPTION 'persist_unified_turn_answer: invalid intent' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('complete', 'aborted', 'error') THEN
    RAISE EXCEPTION 'persist_unified_turn_answer: invalid status' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_answer IS NULL OR char_length(p_answer) > 20000 THEN
    RAISE EXCEPTION 'persist_unified_turn_answer: answer is missing or too long'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_model IS NULL OR p_model !~ '^[A-Za-z0-9._:-]{1,100}$' THEN
    RAISE EXCEPTION 'persist_unified_turn_answer: invalid model' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF coalesce(p_prompt_tokens, 0) < 0 OR coalesce(p_completion_tokens, 0) < 0 THEN
    RAISE EXCEPTION 'persist_unified_turn_answer: invalid token counts' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_citations IS NULL OR NOT coalesce(public.unified_rag_citations_are_valid(p_citations), false) THEN
    RAISE EXCEPTION 'persist_unified_turn_answer: invalid citations' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_bsb_refs IS NULL OR jsonb_typeof(p_bsb_refs) <> 'array' OR jsonb_array_length(p_bsb_refs) > 50 THEN
    RAISE EXCEPTION 'persist_unified_turn_answer: bsb refs must be an array of at most 50'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  PERFORM 1 FROM public.unified_ai_turns t WHERE t.id = p_turn_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'persist_unified_turn_answer: turn not found' USING ERRCODE = 'no_data_found';
  END IF;

  -- Parse the refs strictly; a malformed element fails the cast and the call.
  CREATE TEMP TABLE IF NOT EXISTS pg_temp.persist_refs (
    source_id uuid, source_version timestamptz, source_revision bigint
  ) ON COMMIT DROP;
  TRUNCATE pg_temp.persist_refs;
  BEGIN
    INSERT INTO pg_temp.persist_refs (source_id, source_version, source_revision)
    SELECT (r ->> 'sourceId')::uuid, (r ->> 'version')::timestamptz, (r ->> 'revision')::bigint
    FROM jsonb_array_elements(p_bsb_refs) AS r;
  EXCEPTION WHEN others THEN
    -- A cast error names the bad value; keep messages fixed.
    RAISE EXCEPTION 'persist_unified_turn_answer: bsb refs are malformed'
      USING ERRCODE = 'invalid_parameter_value';
  END;

  SELECT count(*), count(DISTINCT source_id) INTO v_ref_count, v_distinct FROM pg_temp.persist_refs;
  IF v_ref_count <> v_distinct OR EXISTS (
    SELECT 1 FROM pg_temp.persist_refs
    WHERE source_id IS NULL OR source_version IS NULL OR source_revision IS NULL
       OR source_revision < 1
  ) THEN
    RAISE EXCEPTION 'persist_unified_turn_answer: bsb refs must be distinct and complete'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(coalesce(p_citations, '[]'::jsonb)) AS c
    WHERE jsonb_typeof(c) = 'object' AND c ->> 'kind' = 'bsb'
      AND NOT EXISTS (
        SELECT 1 FROM pg_temp.persist_refs r
        WHERE r.source_id::text = c ->> 'sourceId'
          AND r.source_revision::text = c ->> 'revision'
      )
  ) THEN
    RAISE EXCEPTION 'persist_unified_turn_answer: every bsb citation must be in the bsb refs'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Lock in id order, then recheck with a fresh snapshot (each statement in this volatile
  -- function sees rows committed while it waited) and a clock read AFTER the locks: now() is the
  -- transaction start, so a write that began before an expiry and got the lock after it would
  -- otherwise still see the note as live.
  PERFORM 1 FROM public.bsb_okf_sources s
  WHERE s.id IN (SELECT source_id FROM pg_temp.persist_refs)
  ORDER BY s.id
  FOR SHARE;
  v_now := clock_timestamp();

  SELECT CASE
    WHEN s.id IS NULL THEN 'bsb_source_deleted'
    WHEN NOT public.bsb_okf_eligibility(
      s.tenant_key, s.decision, s.revoked_at, s.source_owner_email, s.classification,
      s.processor, s.acl_checked_at, s.retention_rule, s.retention_until, s.expires_at, v_now
    ) THEN 'bsb_source_withdrawn'
    WHEN s.content_revision <> r.source_revision OR s.source_modified_at <> r.source_version
      THEN 'bsb_source_changed'
  END
  INTO v_reason
  FROM pg_temp.persist_refs r
  LEFT JOIN public.bsb_okf_sources s ON s.id = r.source_id
  ORDER BY CASE
    WHEN s.id IS NULL THEN 0
    WHEN NOT public.bsb_okf_eligibility(
      s.tenant_key, s.decision, s.revoked_at, s.source_owner_email, s.classification,
      s.processor, s.acl_checked_at, s.retention_rule, s.retention_until, s.expires_at, v_now
    ) THEN 1
    WHEN s.content_revision <> r.source_revision OR s.source_modified_at <> r.source_version THEN 2
    ELSE 3
  END
  LIMIT 1;

  UPDATE public.unified_ai_turns
     SET intent = p_intent, answer_version = 2, status = p_status, uses_bsb = v_ref_count > 0
   WHERE id = p_turn_id;

  IF v_reason IS NULL THEN
    INSERT INTO public.unified_ai_turn_answers
      (turn_id, answer, citations, model, prompt_tokens, completion_tokens)
    VALUES
      (p_turn_id, p_answer, coalesce(p_citations, '[]'::jsonb), p_model, p_prompt_tokens,
       p_completion_tokens);
  ELSE
    INSERT INTO public.unified_ai_turn_answers
      (turn_id, answer, citations, model, prompt_tokens, completion_tokens, purged_at, purge_reason)
    VALUES
      (p_turn_id, NULL, '[]'::jsonb, p_model, p_prompt_tokens, p_completion_tokens, now(), v_reason);
  END IF;

  INSERT INTO public.unified_ai_turn_answer_bsb_sources
    (turn_id, bsb_source_id, source_version, source_revision)
  SELECT p_turn_id, r.source_id, r.source_version, r.source_revision
  FROM pg_temp.persist_refs r
  WHERE EXISTS (SELECT 1 FROM public.bsb_okf_sources s WHERE s.id = r.source_id);

  RETURN QUERY SELECT v_reason IS NULL, v_reason;
END;
$$;

-- -----------------------------------------------------------------------------
-- 5. Checked answer read
-- -----------------------------------------------------------------------------
-- Called by the server after proving, through RLS, that the caller owns the turns, and after the
-- full caller gate (role, confirmed email, active) for any turn with uses_bsb. Returns the
-- redaction marker (answer and citations empty, redacted = true, a reason) for an answer that was
-- purged, or whose notes are no longer eligible or have moved past the revision the answer was
-- built from, or that used notes whose refs are gone. Nothing is written; the purge triggers and
-- the sweep make it permanent. bsb_refs (ids, versions and revisions, no text) lets the server run
-- the live Drive check before showing the answer.
CREATE FUNCTION public.read_unified_turn_answers(p_turn_ids uuid[])
RETURNS TABLE (
  turn_id uuid,
  answer text,
  citations jsonb,
  model text,
  created_at timestamptz,
  redacted boolean,
  redaction_reason text,
  bsb_refs jsonb
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  -- Wall clock, not the transaction start (contract point 1: judged at read time).
  v_now timestamptz := clock_timestamp();
BEGIN
  IF p_turn_ids IS NULL OR cardinality(p_turn_ids) > 200 THEN
    RAISE EXCEPTION 'read_unified_turn_answers: pass at most 200 turn ids'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  RETURN QUERY
  WITH checked AS (
    SELECT
      a.turn_id AS tid,
      a.answer AS a_answer,
      a.citations AS a_citations,
      a.model AS a_model,
      a.created_at AS a_created_at,
      CASE
        WHEN a.purged_at IS NOT NULL THEN a.purge_reason
        WHEN t.uses_bsb AND NOT EXISTS (
          SELECT 1 FROM public.unified_ai_turn_answer_bsb_sources r WHERE r.turn_id = a.turn_id
        ) THEN 'bsb_source_deleted'
        WHEN EXISTS (
          SELECT 1
          FROM public.unified_ai_turn_answer_bsb_sources r
          JOIN public.bsb_okf_sources s ON s.id = r.bsb_source_id
          WHERE r.turn_id = a.turn_id
            AND NOT public.bsb_okf_eligibility(
              s.tenant_key, s.decision, s.revoked_at, s.source_owner_email, s.classification,
              s.processor, s.acl_checked_at, s.retention_rule, s.retention_until, s.expires_at, v_now
            )
        ) THEN 'bsb_source_withdrawn'
        WHEN EXISTS (
          SELECT 1
          FROM public.unified_ai_turn_answer_bsb_sources r
          JOIN public.bsb_okf_sources s ON s.id = r.bsb_source_id
          WHERE r.turn_id = a.turn_id
            AND (s.content_revision <> r.source_revision OR s.source_modified_at <> r.source_version)
        ) THEN 'bsb_source_changed'
      END AS reason
    FROM public.unified_ai_turn_answers a
    JOIN public.unified_ai_turns t ON t.id = a.turn_id
    WHERE a.turn_id = ANY (p_turn_ids)
  )
  SELECT
    c.tid,
    CASE WHEN c.reason IS NULL THEN c.a_answer END,
    CASE WHEN c.reason IS NULL THEN c.a_citations ELSE '[]'::jsonb END,
    c.a_model,
    c.a_created_at,
    c.reason IS NOT NULL,
    c.reason,
    CASE WHEN c.reason IS NULL THEN coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'sourceId', r.bsb_source_id, 'version', r.source_version, 'revision', r.source_revision
      ) ORDER BY r.bsb_source_id)
      FROM public.unified_ai_turn_answer_bsb_sources r
      WHERE r.turn_id = c.tid
    ), '[]'::jsonb) ELSE '[]'::jsonb END
  FROM checked c
  ORDER BY c.tid;
END;
$$;

-- -----------------------------------------------------------------------------
-- 6. Purge triggers on bsb_okf_sources
-- -----------------------------------------------------------------------------
-- Shared purge step: clear the text and citations of every unpurged answer that used the note at
-- a revision up to p_max_revision (NULL: any revision). Scoping by revision means a purge for an
-- old revision can never touch an answer written for a newer one.
CREATE FUNCTION public.unified_rag_purge_answers_for_source(
  p_source_id uuid,
  p_reason text,
  p_max_revision bigint
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count integer;
BEGIN
  UPDATE public.unified_ai_turn_answers a
     SET answer = NULL, citations = '[]'::jsonb, purged_at = now(), purge_reason = p_reason
    FROM public.unified_ai_turn_answer_bsb_sources r
   WHERE r.turn_id = a.turn_id
     AND r.bsb_source_id = p_source_id
     AND (p_max_revision IS NULL OR r.source_revision <= p_max_revision)
     AND a.purged_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- UPDATE, whatever column changed:
--   * the note is no longer eligible (judged at the wall clock) -> purge every answer that used it;
--   * otherwise, its content_revision moved -> purge every answer built on an older revision.
--     The revision moves on a content change (owner decision: erase answers built on the old
--     version) and on an eligibility flip, so a renewal that takes the row lock after the
--     deadline erases older-revision answers, even if the sweep has not reached the note yet.
--     A renewal that takes the lock before the deadline is not a lapse for any lock holder:
--     the revision stays and the answers survive. Lock-free readers judge the committed row and
--     redact until that renewal commits, so no text is served while the committed row is
--     ineligible.
CREATE FUNCTION public.bsb_answers_invalidate_on_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT public.bsb_okf_eligibility(
    NEW.tenant_key, NEW.decision, NEW.revoked_at, NEW.source_owner_email, NEW.classification,
    NEW.processor, NEW.acl_checked_at, NEW.retention_rule, NEW.retention_until, NEW.expires_at,
    clock_timestamp()
  ) THEN
    PERFORM public.unified_rag_purge_answers_for_source(NEW.id, 'bsb_source_withdrawn', NULL);
  ELSIF NEW.content_revision <> OLD.content_revision THEN
    PERFORM public.unified_rag_purge_answers_for_source(
      NEW.id,
      CASE
        WHEN OLD.okf IS DISTINCT FROM NEW.okf
          OR OLD.drive_file_id IS DISTINCT FROM NEW.drive_file_id
          OR OLD.source_modified_at IS DISTINCT FROM NEW.source_modified_at
        THEN 'bsb_source_changed'
        ELSE 'bsb_source_ineligible'
      END,
      NEW.content_revision - 1
    );
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER bsb_answers_invalidate_on_update
  AFTER UPDATE ON public.bsb_okf_sources
  FOR EACH ROW EXECUTE FUNCTION public.bsb_answers_invalidate_on_update();

-- DELETE: BEFORE, because the ref rows cascade away with the note, and foreign-key cascades fire
-- ahead of user AFTER triggers ("RI_ConstraintTrigger..." sorts before lowercase names).
CREATE FUNCTION public.bsb_answers_invalidate_on_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM public.unified_rag_purge_answers_for_source(OLD.id, 'bsb_source_deleted', NULL);
  RETURN OLD;
END;
$$;

CREATE TRIGGER bsb_answers_invalidate_on_delete
  BEFORE DELETE ON public.bsb_okf_sources
  FOR EACH ROW EXECUTE FUNCTION public.bsb_answers_invalidate_on_delete();

-- -----------------------------------------------------------------------------
-- 7. Sweep for time-based ineligibility (daily reconcile, PR2)
-- -----------------------------------------------------------------------------
-- retention_until and expires_at pass without any row update, so no trigger fires. Reads never
-- depend on this (retrieval and read_unified_turn_answers judge eligibility live); it makes the
-- erasure permanent. For each candidate note, in its own subtransaction:
--   1. lock it FOR UPDATE. That conflicts with the FOR SHARE that persist and the write guards
--      hold, so the sweep waits for any in-flight writer to commit, and a renewal in flight
--      either commits first or waits for the sweep;
--   2. recheck eligibility at clock_timestamp() under the lock; a note renewed meanwhile is
--      skipped;
--   3. delete its chunks, mark its index stale and purge its answers, all scoped to revisions up
--      to the locked one, so nothing written for a newer revision is touched.
-- A note whose lock isn't granted within lock_timeout is counted in sources_skipped and left for
-- the next run; earlier purges in the same run are kept (only that note's subtransaction rolls
-- back). query_canceled is NOT caught: a cancel or statement timeout must stop the whole call.
-- Timing: the API's statement timeout is about 8 s, so each lock waits at most 2 s and no new
-- note is started after 4 s (worst case about 6 s); notes not reached wait for the next run.
-- Candidates: ineligible notes with stored text (chunks or unpurged answers) or a ready index
-- mark, plus notes whose deadline passed within the last day even with no visible dependents (an
-- answer whose persist passed its check just before the deadline can still be uncommitted,
-- invisible to this query). Notes with stored text go first, so notes with nothing to erase can't
-- take every slot. Up to p_limit notes per run; chunks left at a superseded revision are removed
-- too. Returns counts only.
CREATE FUNCTION public.sweep_ineligible_bsb_content(p_limit integer DEFAULT 200)
RETURNS TABLE (
  sources_swept integer,
  sources_skipped integer,
  chunks_deleted integer,
  answers_purged integer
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
    LIMIT least(greatest(coalesce(p_limit, 200), 1), 1000)
  LOOP
    EXIT WHEN clock_timestamp() - v_started > interval '4 seconds';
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

  RETURN QUERY SELECT v_sources, v_skipped, v_chunks, v_answers;
END;
$$;

-- -----------------------------------------------------------------------------
-- 8. Retention for answers in deleted threads (daily cron, PR2)
-- -----------------------------------------------------------------------------
-- The purge window starts at unified_ai_threads.deleted_at, which the owner writes through RLS
-- (the soft delete). So the database stamps it: on the null -> set transition by a browser role,
-- deleted_at := now(), whatever the client sent; any other browser change is refused, and a
-- thread can't be inserted already deleted. There is no restore today (the update policy only
-- matches live threads), so un-delete is refused too. SECURITY INVOKER: current_user is the
-- caller's role. The server's admin client is trusted and not stamped.
CREATE FUNCTION public.unified_ai_threads_deleted_at_stamp()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_user NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'unified_ai_threads: deleted_at is set by the database'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN
    NEW.deleted_at := now();
  ELSIF NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
    RAISE EXCEPTION 'unified_ai_threads: deleted_at is set by the database'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER unified_ai_threads_deleted_at_stamp
  BEFORE INSERT OR UPDATE ON public.unified_ai_threads
  FOR EACH ROW EXECUTE FUNCTION public.unified_ai_threads_deleted_at_stamp();

-- Purges answers in threads soft-deleted longer ago than unified_rag_deleted_thread_retention()
-- (7 days, owner decision 2026-12-11). Bounded per run; returns the number purged.
CREATE FUNCTION public.purge_deleted_thread_answers(p_limit integer DEFAULT 500)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count integer;
BEGIN
  UPDATE public.unified_ai_turn_answers a
     SET answer = NULL, citations = '[]'::jsonb, purged_at = now(),
         purge_reason = 'thread_retention'
   WHERE a.turn_id IN (
     SELECT t.id
     FROM public.unified_ai_turns t
     JOIN public.unified_ai_threads th ON th.id = t.thread_id
     JOIN public.unified_ai_turn_answers pa ON pa.turn_id = t.id AND pa.purged_at IS NULL
     WHERE th.deleted_at IS NOT NULL
       AND th.deleted_at < now() - public.unified_rag_deleted_thread_retention()
     ORDER BY t.id
     LIMIT least(greatest(coalesce(p_limit, 500), 1), 5000)
   )
   AND a.purged_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- -----------------------------------------------------------------------------
-- 9. Function privileges
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.persist_unified_turn_answer(uuid, text, text, text, jsonb, text, integer, integer, jsonb)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.read_unified_turn_answers(uuid[])
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sweep_ineligible_bsb_content(integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.purge_deleted_thread_answers(integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.unified_rag_purge_answers_for_source(uuid, text, bigint)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.unified_rag_deleted_thread_retention()
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.unified_rag_citations_are_valid(jsonb)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.unified_ai_turns_server_columns()
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.bsb_answers_invalidate_on_update()
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.bsb_answers_invalidate_on_delete()
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.unified_ai_threads_deleted_at_stamp()
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.persist_unified_turn_answer(uuid, text, text, text, jsonb, text, integer, integer, jsonb)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.read_unified_turn_answers(uuid[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.sweep_ineligible_bsb_content(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.purge_deleted_thread_answers(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.unified_rag_deleted_thread_retention() TO service_role;
