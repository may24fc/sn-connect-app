-- =============================================================================
-- Unified RAG assistant, PR4 review round 1
-- =============================================================================
-- B1  persist_unified_turn: ONE transaction inserts the turn and stores its answer. Ownership is
--     enforced inside from the caller's own session (auth.uid()): the thread must be the caller's
--     live thread. The turn id is the server-generated id announced in `meta`, and the call is
--     idempotent on it: a retry after a lost response returns the first result and never
--     duplicates or deletes anything. Any failure rolls back both the turn and the answer.
--     Granted to `authenticated` only (auth.uid() is null for every other role). A caller can
--     therefore store an answer of their own wording in their own thread, as v1's turn insert
--     policy already allows (knowledge_answer); it is read back only by them, and the checks
--     below keep the server-controlled guarantees (meeting-note refs only for admins and still
--     re-checked by persist_unified_turn_answer; a reflection pointer only to their own answer).
-- B4  unified_ai_turn_answers.knowledge_access: the highest knowledge access level among the
--     sources the answer was built from (cited or not). Reload redacts the whole answer for a
--     reader whose access is now lower. read_unified_turn_answers_v2 returns it.
-- S4  unified_ai_turns.performance_purged_at: set when the reflection answer a turn points at is
--     deleted (the insight erase), before the foreign key clears the pointer, so a reload can say
--     the answer was erased instead of showing a blank answer. Server-controlled like `status`.
--
-- Append-only: 20261211000003 and 20261212000001 are unchanged; the trigger function below is
-- replaced with every existing check kept.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.unified_ai_turn_answers
  ADD COLUMN knowledge_access text
    CONSTRAINT unified_ai_turn_answers_knowledge_access_check
    CHECK (knowledge_access IS NULL OR knowledge_access IN ('all', 'admin'));

COMMENT ON COLUMN public.unified_ai_turn_answers.knowledge_access IS
  'Highest knowledge access level among the sources the answer was built from. NULL: unknown (read as admin).';

ALTER TABLE public.unified_ai_turns
  ADD COLUMN performance_purged_at timestamptz;

COMMENT ON COLUMN public.unified_ai_turns.performance_purged_at IS
  'Set when the reflection answer this turn pointed at was erased. Server-controlled.';

-- -----------------------------------------------------------------------------
-- Server-controlled columns: the 20261211000003 checks plus performance_purged_at.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.unified_ai_turns_server_columns()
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
       OR NEW.uses_bsb OR NEW.performance_purged_at IS NOT NULL THEN
      RAISE EXCEPTION 'unified_ai_turns: intent, answer_version, status and uses_bsb are set by the server'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF NEW.intent IS DISTINCT FROM OLD.intent OR NEW.answer_version <> OLD.answer_version
     OR NEW.status <> OLD.status OR NEW.uses_bsb <> OLD.uses_bsb
     OR NEW.performance_purged_at IS DISTINCT FROM OLD.performance_purged_at THEN
    RAISE EXCEPTION 'unified_ai_turns: intent, answer_version, status and uses_bsb are set by the server'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

-- -----------------------------------------------------------------------------
-- S4: mark turns whose reflection answer is erased (runs before the FK clears the pointer).
-- -----------------------------------------------------------------------------
CREATE FUNCTION public.unified_ai_turns_mark_performance_purged()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.unified_ai_turns
     SET performance_purged_at = now()
   WHERE performance_message_id = OLD.id
     AND performance_purged_at IS NULL;
  RETURN OLD;
END;
$$;

CREATE TRIGGER unified_ai_turns_mark_performance_purged
  BEFORE DELETE ON public.performance_insight_messages
  FOR EACH ROW EXECUTE FUNCTION public.unified_ai_turns_mark_performance_purged();

-- -----------------------------------------------------------------------------
-- B1: atomic, idempotent turn + answer write, owned by the caller.
-- -----------------------------------------------------------------------------
CREATE FUNCTION public.persist_unified_turn(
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
  p_knowledge_access text
)
RETURNS TABLE (stored boolean, purge_reason text, replayed boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_admin boolean;
  v_existing record;
  v_result record;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'persist_unified_turn: no caller' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Fixed messages only: a constraint error's DETAIL would echo the row (answer prose).
  IF p_turn_id IS NULL OR p_thread_id IS NULL THEN
    RAISE EXCEPTION 'persist_unified_turn: ids are required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_question IS NULL OR char_length(p_question) < 1 OR char_length(p_question) > 2000 THEN
    RAISE EXCEPTION 'persist_unified_turn: invalid question' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_context_used IS NULL OR p_context_used NOT IN ('knowledge', 'bsb', 'performance', 'combined') THEN
    RAISE EXCEPTION 'persist_unified_turn: invalid context' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_knowledge_access IS NULL OR p_knowledge_access NOT IN ('all', 'admin') THEN
    RAISE EXCEPTION 'persist_unified_turn: invalid access level' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- One writer per turn id: a concurrent retry waits here and then sees the first write.
  PERFORM pg_advisory_xact_lock(hashtextextended('persist_unified_turn:' || p_turn_id::text, 0));

  SELECT t.user_id, t.thread_id, a.turn_id IS NOT NULL AS has_answer,
         a.purged_at IS NULL AS kept, a.purge_reason AS reason
    INTO v_existing
    FROM public.unified_ai_turns t
    LEFT JOIN public.unified_ai_turn_answers a ON a.turn_id = t.id
   WHERE t.id = p_turn_id;
  IF FOUND THEN
    IF v_existing.user_id <> v_uid OR v_existing.thread_id <> p_thread_id OR NOT v_existing.has_answer THEN
      RAISE EXCEPTION 'persist_unified_turn: turn id already used' USING ERRCODE = 'unique_violation';
    END IF;
    -- A retry of a write that already committed: report it, change nothing.
    RETURN QUERY SELECT v_existing.kept, v_existing.reason, true;
    RETURN;
  END IF;

  -- Ownership: the caller's live thread, held against a concurrent delete until commit.
  PERFORM 1 FROM public.unified_ai_threads th
   WHERE th.id = p_thread_id AND th.user_id = v_uid AND th.deleted_at IS NULL
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'persist_unified_turn: thread not found' USING ERRCODE = 'no_data_found';
  END IF;

  v_admin := public.user_has_any_role(v_uid, ARRAY['admin', 'super_admin']::text[]);
  IF jsonb_typeof(coalesce(p_bsb_refs, '[]'::jsonb)) = 'array'
     AND jsonb_array_length(coalesce(p_bsb_refs, '[]'::jsonb)) > 0 AND NOT v_admin THEN
    RAISE EXCEPTION 'persist_unified_turn: meeting notes need an admin' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Mirrors the turn insert policy: only the caller's own reflection answer, in a live
  -- conversation, and only while they hold an admin role.
  IF p_performance_message_id IS NOT NULL AND NOT (v_admin AND EXISTS (
    SELECT 1
      FROM public.performance_insight_messages m
      JOIN public.performance_insight_conversations c ON c.id = m.conversation_id
     WHERE m.id = p_performance_message_id AND m.user_id = v_uid AND m.role = 'assistant'
       AND m.deleted_at IS NULL AND c.user_id = v_uid AND c.deleted_at IS NULL
  )) THEN
    RAISE EXCEPTION 'persist_unified_turn: invalid reflection answer' USING ERRCODE = 'insufficient_privilege';
  END IF;

  INSERT INTO public.unified_ai_turns
    (id, thread_id, user_id, question, context_used, performance_message_id)
  VALUES
    (p_turn_id, p_thread_id, v_uid, p_question, p_context_used, p_performance_message_id);

  SELECT r.stored, r.purge_reason INTO v_result
    FROM public.persist_unified_turn_answer(
      p_turn_id, p_intent, p_status, p_answer, p_citations, p_model, p_prompt_tokens,
      p_completion_tokens, coalesce(p_bsb_refs, '[]'::jsonb)
    ) r;

  UPDATE public.unified_ai_turn_answers
     SET knowledge_access = p_knowledge_access
   WHERE turn_id = p_turn_id;

  UPDATE public.unified_ai_threads
     SET updated_at = now()
   WHERE id = p_thread_id;

  RETURN QUERY SELECT v_result.stored, v_result.purge_reason, false;
END;
$$;

-- -----------------------------------------------------------------------------
-- B4: the checked read, plus the access level.
-- -----------------------------------------------------------------------------
CREATE FUNCTION public.read_unified_turn_answers_v2(p_turn_ids uuid[])
RETURNS TABLE (
  turn_id uuid,
  answer text,
  citations jsonb,
  model text,
  created_at timestamptz,
  redacted boolean,
  redaction_reason text,
  bsb_refs jsonb,
  knowledge_access text
)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT r.turn_id, r.answer, r.citations, r.model, r.created_at, r.redacted,
         r.redaction_reason, r.bsb_refs, a.knowledge_access
    FROM public.read_unified_turn_answers(p_turn_ids) r
    JOIN public.unified_ai_turn_answers a ON a.turn_id = r.turn_id
   ORDER BY r.turn_id;
$$;

REVOKE ALL ON FUNCTION public.persist_unified_turn(uuid, uuid, text, text, uuid, text, text, text, jsonb, text, integer, integer, jsonb, text)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.persist_unified_turn(uuid, uuid, text, text, uuid, text, text, text, jsonb, text, integer, integer, jsonb, text)
  TO authenticated;
REVOKE ALL ON FUNCTION public.read_unified_turn_answers_v2(uuid[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.read_unified_turn_answers_v2(uuid[]) TO service_role;
REVOKE ALL ON FUNCTION public.unified_ai_turns_mark_performance_purged()
  FROM PUBLIC, anon, authenticated;
