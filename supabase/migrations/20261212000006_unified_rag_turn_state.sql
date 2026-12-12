-- =============================================================================
-- Unified RAG multi-turn, PR1: text-free turn state
-- =============================================================================
-- Plan: docs/features/unified-rag-multiturn/plan.md, section 5 as amended by section 12 (C3, C4).
--
-- Each v2 answer may carry a small structured state that a later turn reads to resolve "Number 1",
-- "the follow-up one" or "who attended?": the options a turn listed (in display order), the
-- subject it summarized or compared, what picking an option does, and the turn whose question is
-- the pending request. The state holds enums and UUIDs only, so it can never carry text derived
-- from a meeting note or a document.
--
--   * unified_rag_turn_state_is_valid  the shape check (no free-text-capable string anywhere);
--   * unified_ai_turn_answers.turn_state  the column, NULL or valid, and always NULL once purged;
--   * unified_ai_turn_answers_clear_state_on_purge  BEFORE INSERT OR UPDATE: purged rows lose
--     their state, so every purge path (the note triggers, every sweep version, the thread
--     retention purge, a purged persist) clears it without the CHECK firing and echoing the row;
--   * persist_unified_turn_v2  persist_unified_turn plus p_turn_state: every meeting note in the
--     state must be in p_bsb_refs (so the note purges cover the state), origin must be a turn in
--     the same thread of the same user, and the state is part of the replay payload hash;
--   * read_unified_turn_state  the checked read for one user's live threads: state masked when
--     redacted; answer text only for a complete, knowledge-only v2 answer of an answer-like shape.
--
-- Additive: persist_unified_turn and read_unified_turn_answers(_v2) are unchanged, so running
-- code keeps working until the new code deploys. New names avoid PostgREST overload ambiguity.
-- Append-only: no earlier migration is edited.
-- =============================================================================

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = public, extensions;

DO $$
BEGIN
  IF current_setting('lock_timeout') <> '5s' THEN
    RAISE EXCEPTION 'lock_timeout is not in effect; refusing to alter tables';
  END IF;
END;
$$;

-- -----------------------------------------------------------------------------
-- 1. State shape
-- -----------------------------------------------------------------------------
-- {
--   "v": 1,
--   "shape": "options" | "topic" | "answer" | "summary" | "compare" | "fixed",
--   "pending": "summarize" | "lookup" | null,   -- what picking an option does
--   "options": [Ref, ...],                      -- at most 8, in displayed order
--   "subject": [Ref, ...],                      -- at most 4: summarized target, compared sides
--   "origin": "<turn uuid>"                     -- optional: the turn whose question is the request
-- }
-- Ref = {"kind": "knowledge" | "bsb", "sourceId": "<uuid>"}, exactly those two keys.
-- Only "options" and "topic" turns list options or carry a pending action.
-- Every string is an enum value or a lowercase UUID: nothing can hold quoted text.
CREATE FUNCTION public.unified_rag_turn_state_is_valid(p_state jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog
AS $$
DECLARE
  k text;
  arr text;
  e jsonb;
  uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
BEGIN
  -- Every test is written as "(condition) IS NOT TRUE -> invalid", so a NULL from a missing key
  -- or a JSON null can never let a value through. Types are checked in their own statements
  -- before any length or element access (SQL does not promise left-to-right OR evaluation, and
  -- jsonb_array_length raises on a non-array).
  IF (p_state IS NOT NULL AND jsonb_typeof(p_state) = 'object') IS NOT TRUE THEN
    RETURN false;
  END IF;

  FOR k IN SELECT jsonb_object_keys(p_state) LOOP
    IF (k IN ('v', 'shape', 'pending', 'options', 'subject', 'origin')) IS NOT TRUE THEN
      RETURN false;
    END IF;
  END LOOP;

  IF (p_state ? 'v' AND p_state ? 'shape' AND p_state ? 'pending' AND p_state ? 'options'
      AND p_state ? 'subject') IS NOT TRUE THEN
    RETURN false;
  END IF;

  IF (jsonb_typeof(p_state -> 'v') = 'number' AND (p_state ->> 'v') = '1') IS NOT TRUE THEN
    RETURN false;
  END IF;

  IF (jsonb_typeof(p_state -> 'shape') = 'string'
      AND (p_state ->> 'shape') IN ('options', 'topic', 'answer', 'summary', 'compare', 'fixed'))
     IS NOT TRUE THEN
    RETURN false;
  END IF;

  IF (jsonb_typeof(p_state -> 'pending') = 'null'
      OR (jsonb_typeof(p_state -> 'pending') = 'string'
          AND (p_state ->> 'pending') IN ('summarize', 'lookup')))
     IS NOT TRUE THEN
    RETURN false;
  END IF;

  IF p_state ? 'origin' THEN
    IF (jsonb_typeof(p_state -> 'origin') = 'string' AND (p_state ->> 'origin') ~ uuid_re)
       IS NOT TRUE THEN
      RETURN false;
    END IF;
  END IF;

  IF (jsonb_typeof(p_state -> 'options') = 'array' AND jsonb_typeof(p_state -> 'subject') = 'array')
     IS NOT TRUE THEN
    RETURN false;
  END IF;
  IF (jsonb_array_length(p_state -> 'options') <= 8 AND jsonb_array_length(p_state -> 'subject') <= 4)
     IS NOT TRUE THEN
    RETURN false;
  END IF;

  FOREACH arr IN ARRAY ARRAY['options', 'subject'] LOOP
    FOR e IN SELECT value FROM jsonb_array_elements(p_state -> arr) LOOP
      IF (jsonb_typeof(e) = 'object') IS NOT TRUE THEN
        RETURN false;
      END IF;
      -- Exactly {kind, sourceId}: both present, nothing else.
      IF (e ? 'kind' AND e ? 'sourceId') IS NOT TRUE THEN
        RETURN false;
      END IF;
      FOR k IN SELECT jsonb_object_keys(e) LOOP
        IF (k IN ('kind', 'sourceId')) IS NOT TRUE THEN
          RETURN false;
        END IF;
      END LOOP;
      IF (jsonb_typeof(e -> 'kind') = 'string' AND (e ->> 'kind') IN ('knowledge', 'bsb'))
         IS NOT TRUE THEN
        RETURN false;
      END IF;
      IF (jsonb_typeof(e -> 'sourceId') = 'string' AND (e ->> 'sourceId') ~ uuid_re)
         IS NOT TRUE THEN
        RETURN false;
      END IF;
    END LOOP;
  END LOOP;

  -- Options and a pending action belong to a list turn only.
  IF (p_state ->> 'shape') NOT IN ('options', 'topic') THEN
    IF (jsonb_typeof(p_state -> 'pending') = 'null'
        AND jsonb_array_length(p_state -> 'options') = 0) IS NOT TRUE THEN
      RETURN false;
    END IF;
  END IF;

  RETURN true;
END;
$$;

COMMENT ON FUNCTION public.unified_rag_turn_state_is_valid(jsonb) IS
  'Shape check for unified_ai_turn_answers.turn_state: whitelisted keys, enums, lowercase UUIDs, options <= 8, subject <= 4. No free text.';

-- -----------------------------------------------------------------------------
-- 2. Column and constraints
-- -----------------------------------------------------------------------------
-- Existing rows are NULL, so both checks hold; the table is scanned once.
ALTER TABLE public.unified_ai_turn_answers
  ADD COLUMN turn_state jsonb
    CONSTRAINT unified_ai_turn_answers_turn_state_check
    CHECK (turn_state IS NULL OR public.unified_rag_turn_state_is_valid(turn_state)),
  ADD CONSTRAINT unified_ai_turn_answers_turn_state_purge_check
    CHECK (purged_at IS NULL OR turn_state IS NULL);

COMMENT ON COLUMN public.unified_ai_turn_answers.turn_state IS
  'Text-free conversation state (option and subject refs, pending action, origin turn). Written only by persist_unified_turn_v2, read only through read_unified_turn_state, cleared on purge.';

-- -----------------------------------------------------------------------------
-- 3. Clear on purge
-- -----------------------------------------------------------------------------
-- Every purge sets purged_at on this table: unified_rag_purge_answers_for_source (the note
-- update and delete triggers, sweep_ineligible_bsb_content v1-v3), purge_deleted_thread_answers
-- (and its _v2 wrapper), and persist_unified_turn_answer when it stores the redaction marker.
-- BEFORE triggers run ahead of CHECK constraints, so the purge check above never fires.
-- SECURITY INVOKER on purpose: it only rewrites NEW.
CREATE FUNCTION public.unified_ai_turn_answers_clear_state_on_purge()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.purged_at IS NOT NULL THEN
    NEW.turn_state := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER unified_ai_turn_answers_clear_state_on_purge
  BEFORE INSERT OR UPDATE ON public.unified_ai_turn_answers
  FOR EACH ROW EXECUTE FUNCTION public.unified_ai_turn_answers_clear_state_on_purge();

-- -----------------------------------------------------------------------------
-- 4. Write: persist_unified_turn plus the state
-- -----------------------------------------------------------------------------
-- The body of persist_unified_turn (20261212000003) with p_turn_state added:
--   * the state is validated with fixed messages before anything is written;
--   * every meeting note named in the state must be in p_bsb_refs, so the note purges (which
--     join on the refs table) also clear the state; the caller filters the state first, so this
--     raising means a bug, not a lost answer;
--   * origin, when set, must be a turn in this thread owned by this user;
--   * the state joins the payload hash only when present, so a call with no state hashes the
--     same as persist_unified_turn and a retry through either function is recognised;
--   * the state is stored only when the answer is stored; a purged write keeps none (and the
--     trigger above would clear it anyway).
CREATE FUNCTION public.persist_unified_turn_v2(
  p_user_id uuid,
  p_turn_id uuid,
  p_thread_id uuid,
  p_question text,
  p_context_used text,
  p_performance_message_id uuid,
  p_intent text,
  p_status text,
  p_answer text,
  p_citations jsonb,
  p_model text,
  p_prompt_tokens integer,
  p_completion_tokens integer,
  p_bsb_refs jsonb,
  p_knowledge_access text,
  p_turn_state jsonb
)
RETURNS TABLE (stored boolean, purge_reason text, replayed boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_refs jsonb := coalesce(p_bsb_refs, '[]'::jsonb);
  -- A JSON null from the client means "no state".
  v_state jsonb := CASE WHEN jsonb_typeof(p_turn_state) = 'null' THEN NULL ELSE p_turn_state END;
  v_origin uuid;
  v_hash text;
  v_admin boolean;
  v_existing record;
  v_result record;
BEGIN
  -- Fixed messages only: a constraint error's DETAIL would echo the row (answer prose).
  IF p_user_id IS NULL OR p_turn_id IS NULL OR p_thread_id IS NULL THEN
    RAISE EXCEPTION 'persist_unified_turn_v2: ids are required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_question IS NULL OR char_length(p_question) < 1 OR char_length(p_question) > 2000 THEN
    RAISE EXCEPTION 'persist_unified_turn_v2: invalid question' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_context_used IS NULL OR p_context_used NOT IN ('knowledge', 'bsb', 'performance', 'combined') THEN
    RAISE EXCEPTION 'persist_unified_turn_v2: invalid context' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_knowledge_access IS NULL OR p_knowledge_access NOT IN ('all', 'admin') THEN
    RAISE EXCEPTION 'persist_unified_turn_v2: invalid access level' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF jsonb_typeof(v_refs) <> 'array' THEN
    RAISE EXCEPTION 'persist_unified_turn_v2: invalid meeting-note refs' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF v_state IS NOT NULL THEN
    IF NOT coalesce(public.unified_rag_turn_state_is_valid(v_state), false) THEN
      RAISE EXCEPTION 'persist_unified_turn_v2: invalid turn state' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    -- The validator proved every sourceId a lowercase UUID; refs are compared in the same form.
    IF EXISTS (
      SELECT 1
        FROM jsonb_array_elements((v_state -> 'options') || (v_state -> 'subject')) AS s
       WHERE s ->> 'kind' = 'bsb'
         AND NOT EXISTS (
           SELECT 1 FROM jsonb_array_elements(v_refs) AS r
            WHERE jsonb_typeof(r) = 'object' AND lower(r ->> 'sourceId') = s ->> 'sourceId'
         )
    ) THEN
      RAISE EXCEPTION 'persist_unified_turn_v2: every meeting note in the turn state must be in the meeting-note refs'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_origin := (v_state ->> 'origin')::uuid;
  END IF;

  -- jsonb text output is canonical (key order and spacing are fixed), so equal payloads hash equal.
  -- Without a state the object is exactly persist_unified_turn's.
  v_hash := encode(sha256(convert_to((
    jsonb_build_object(
      'user', p_user_id, 'turn', p_turn_id, 'thread', p_thread_id, 'question', p_question,
      'context', p_context_used, 'pointer', p_performance_message_id, 'intent', p_intent,
      'status', p_status, 'answer', p_answer, 'citations', p_citations, 'model', p_model,
      'prompt_tokens', p_prompt_tokens, 'completion_tokens', p_completion_tokens,
      'bsb_refs', v_refs, 'knowledge_access', p_knowledge_access
    )
    || CASE WHEN v_state IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('turn_state', v_state) END
  )::text, 'UTF8')), 'hex');

  -- One writer per turn id (the same key as persist_unified_turn): a concurrent retry through
  -- either function waits here and then sees the first write.
  PERFORM pg_advisory_xact_lock(hashtextextended('persist_unified_turn:' || p_turn_id::text, 0));

  SELECT t.user_id, t.thread_id, a.turn_id IS NOT NULL AS has_answer,
         a.purged_at IS NULL AS kept, a.purge_reason AS reason, a.payload_sha256 AS hash
    INTO v_existing
    FROM public.unified_ai_turns t
    LEFT JOIN public.unified_ai_turn_answers a ON a.turn_id = t.id
   WHERE t.id = p_turn_id;
  IF FOUND THEN
    IF v_existing.user_id <> p_user_id OR v_existing.thread_id <> p_thread_id OR NOT v_existing.has_answer THEN
      RAISE EXCEPTION 'persist_unified_turn_v2: turn id already used' USING ERRCODE = 'unique_violation';
    END IF;
    IF v_existing.hash IS DISTINCT FROM v_hash THEN
      RAISE EXCEPTION 'persist_unified_turn_v2: replay payload differs' USING ERRCODE = 'UTR01';
    END IF;
    -- A retry of a write that already committed: report it, change nothing.
    RETURN QUERY SELECT v_existing.kept, v_existing.reason, true;
    RETURN;
  END IF;

  -- Ownership: the user's live, open thread, locked for the whole write.
  PERFORM 1 FROM public.unified_ai_threads th
   WHERE th.id = p_thread_id AND th.user_id = p_user_id
     AND th.deleted_at IS NULL AND th.closing_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'persist_unified_turn_v2: thread not found' USING ERRCODE = 'no_data_found';
  END IF;

  -- The origin turn is an earlier turn of this thread, owned by this user (the thread lock above
  -- holds it against a concurrent thread delete).
  IF v_origin IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.unified_ai_turns t
     WHERE t.id = v_origin AND t.thread_id = p_thread_id AND t.user_id = p_user_id
  ) THEN
    RAISE EXCEPTION 'persist_unified_turn_v2: invalid origin turn' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  v_admin := public.user_has_any_role(p_user_id, ARRAY['admin', 'super_admin']::text[]);
  -- The full BSB caller gate, judged now: admin role, active account, confirmed email.
  IF jsonb_array_length(v_refs) > 0 AND NOT (
    v_admin
    AND EXISTS (
      SELECT 1 FROM public.users u
       WHERE u.id = p_user_id AND u.status::text = 'active' AND u.deleted_at IS NULL
    )
    AND EXISTS (
      SELECT 1 FROM auth.users au
       WHERE au.id = p_user_id AND au.email IS NOT NULL AND au.email_confirmed_at IS NOT NULL
    )
  ) THEN
    RAISE EXCEPTION 'persist_unified_turn_v2: meeting notes need an eligible admin' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_performance_message_id IS NOT NULL AND NOT (v_admin AND EXISTS (
    SELECT 1
      FROM public.performance_insight_messages m
      JOIN public.performance_insight_conversations c ON c.id = m.conversation_id
     WHERE m.id = p_performance_message_id AND m.user_id = p_user_id AND m.role = 'assistant'
       AND m.deleted_at IS NULL AND c.user_id = p_user_id AND c.deleted_at IS NULL
  )) THEN
    RAISE EXCEPTION 'persist_unified_turn_v2: invalid reflection answer' USING ERRCODE = 'insufficient_privilege';
  END IF;

  INSERT INTO public.unified_ai_turns
    (id, thread_id, user_id, question, context_used, performance_message_id)
  VALUES
    (p_turn_id, p_thread_id, p_user_id, p_question, p_context_used, p_performance_message_id);

  SELECT r.stored, r.purge_reason INTO v_result
    FROM public.persist_unified_turn_answer(
      p_turn_id, p_intent, p_status, p_answer, p_citations, p_model, p_prompt_tokens,
      p_completion_tokens, v_refs
    ) r;

  UPDATE public.unified_ai_turn_answers
     SET knowledge_access = p_knowledge_access,
         payload_sha256 = v_hash,
         turn_state = CASE WHEN v_result.stored THEN v_state END
   WHERE turn_id = p_turn_id;

  UPDATE public.unified_ai_threads
     SET updated_at = now()
   WHERE id = p_thread_id;

  RETURN QUERY SELECT v_result.stored, v_result.purge_reason, false;
END;
$$;

COMMENT ON FUNCTION public.persist_unified_turn_v2(uuid, uuid, uuid, text, text, uuid, text, text, text, jsonb, text, integer, integer, jsonb, text, jsonb) IS
  'persist_unified_turn plus a text-free turn state (validated, bound to the meeting-note refs and the payload hash). Service role only.';

-- -----------------------------------------------------------------------------
-- 5. Read: state and replayable answers for one user's live threads
-- -----------------------------------------------------------------------------
-- Called by the server for the verified user. Row visibility is exactly the turn select policy
-- unified_ai_turns_select_own (latest definition: 20261212000001_unified_rag_turn_performance_pointer.sql,
-- lines 35-43), with auth.uid() replaced by p_user_id and every predicate kept, in its order:
--   1. t.user_id = p_user_id
--   2. EXISTS the thread: th.id = t.thread_id AND th.user_id = p_user_id AND th.deleted_at IS NULL
--      (the threads select policy, user_id = auth.uid(), adds nothing beyond this)
--   3. performance_answer IS NULL     OR the user holds admin or super_admin now
--   4. bsb_source_id IS NULL          OR the user holds admin or super_admin now
--   5. NOT uses_bsb                   OR the user holds admin or super_admin now
--   6. performance_message_id IS NULL OR the user holds admin or super_admin now
-- plus one restriction the policy does not have (plan section 12, C4): the thread is not closing
-- (closing_at IS NULL), because a closing thread is being deleted and feeds no new turn.
-- If the policy changes, this list must change with it; the rls test compares the two.
-- Redaction is read_unified_turn_answers' (purged, note ineligible, changed or gone, judged at
-- the wall clock); a redacted turn returns no state and no answer.
-- answer is returned only for a complete v2 answer built from knowledge alone, with a stored
-- state of an answer-like shape: meeting-note prose is never loaded into the context path, and
-- answers written before the state existed are never replayed.
CREATE FUNCTION public.read_unified_turn_state(p_user_id uuid, p_turn_ids uuid[])
RETURNS TABLE (
  turn_id uuid,
  redacted boolean,
  citations jsonb,
  bsb_refs jsonb,
  knowledge_access text,
  turn_state jsonb,
  answer text
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ids uuid[];
  v_admin boolean;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'read_unified_turn_state: user id is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_turn_ids IS NULL OR cardinality(p_turn_ids) > 200 THEN
    RAISE EXCEPTION 'read_unified_turn_state: pass at most 200 turn ids'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  v_admin := public.user_has_any_role(p_user_id, ARRAY['admin', 'super_admin']::text[]);

  SELECT coalesce(array_agg(t.id), ARRAY[]::uuid[])
    INTO v_ids
    FROM public.unified_ai_turns t
    JOIN public.unified_ai_threads th ON th.id = t.thread_id
   WHERE t.id = ANY (p_turn_ids)
     -- The select policy, predicate for predicate.
     AND t.user_id = p_user_id
     AND th.user_id = p_user_id
     AND th.deleted_at IS NULL
     AND (t.performance_answer IS NULL OR v_admin)
     AND (t.bsb_source_id IS NULL OR v_admin)
     AND (NOT t.uses_bsb OR v_admin)
     AND (t.performance_message_id IS NULL OR v_admin)
     -- C4: no closing thread.
     AND th.closing_at IS NULL;

  RETURN QUERY
  SELECT
    r.turn_id,
    r.redacted,
    r.citations,
    r.bsb_refs,
    a.knowledge_access,
    CASE WHEN r.redacted THEN NULL ELSE a.turn_state END,
    CASE
      WHEN NOT r.redacted
       AND t.status = 'complete'
       AND t.answer_version = 2
       AND NOT t.uses_bsb
       AND t.context_used = 'knowledge'
       AND a.turn_state ->> 'shape' IN ('answer', 'summary', 'compare')
      THEN r.answer
    END
  FROM public.read_unified_turn_answers(v_ids) r
  JOIN public.unified_ai_turn_answers a ON a.turn_id = r.turn_id
  JOIN public.unified_ai_turns t ON t.id = r.turn_id
  ORDER BY r.turn_id;
END;
$$;

COMMENT ON FUNCTION public.read_unified_turn_state(uuid, uuid[]) IS
  'Turn state for one user''s live threads: masked when redacted; answer only for complete, knowledge-only v2 answers of an answer-like shape. Service role only.';

-- -----------------------------------------------------------------------------
-- 6. Function privileges
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.unified_rag_turn_state_is_valid(jsonb)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.unified_ai_turn_answers_clear_state_on_purge()
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.persist_unified_turn_v2(uuid, uuid, uuid, text, text, uuid, text, text, text, jsonb, text, integer, integer, jsonb, text, jsonb)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.read_unified_turn_state(uuid, uuid[])
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.persist_unified_turn_v2(uuid, uuid, uuid, text, text, uuid, text, text, text, jsonb, text, integer, integer, jsonb, text, jsonb)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.read_unified_turn_state(uuid, uuid[]) TO service_role;
