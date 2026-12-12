-- =============================================================================
-- Unified RAG assistant, PR4 review round 2
-- =============================================================================
-- R2-1 persist_unified_turn is service-role only (reverses the round-1 grant to `authenticated`).
--      The route calls it after its full server-side gate and passes the verified user id; the
--      function re-checks that the thread is that user's, and re-checks the full BSB caller gate
--      (admin role, active account, confirmed email) before storing meeting-note refs.
--      Replay is bound to the payload: the first write stores a sha256 of the canonical payload;
--      a retry with the same turn id and the same payload returns the committed result, a retry
--      with a different payload raises UTR01.
-- R2-2 The thread row is locked FOR UPDATE up front (no FOR SHARE then upgrade, which deadlocks
--      two writers of different turns in the same thread when they both touch the thread).
-- R2-3 bsb_snapshot_set_verdicts: one statement returns a verdict per answer (per snapshot set),
--      so reload judges every answer on a page at the same moment, after all other async work.
-- R2-4 unified_ai_threads.closing_at + close_unified_thread: thread deletion first closes the
--      thread to new links and turns, then collects every linked conversation in the same
--      transaction. A closed thread never reopens.
-- R2-5 match_unified_chunks_v2: retrieval also returns each knowledge source's access level, so
--      the turn stamps knowledge_access from what it retrieved, not from a later re-lookup.
--
-- Append-only: 20261212000002 is unchanged; its persist_unified_turn is dropped and replaced.
-- =============================================================================

SET LOCAL lock_timeout = '5s';
-- pgvector lives in `public` on the local stack and may live in `extensions` elsewhere (as in
-- 20261211000002): the type is written unqualified and resolved through this path.
SET LOCAL search_path = public, extensions;

ALTER TABLE public.unified_ai_turn_answers
  ADD COLUMN payload_sha256 text
    CONSTRAINT unified_ai_turn_answers_payload_sha256_check
    CHECK (payload_sha256 IS NULL OR payload_sha256 ~ '^[0-9a-f]{64}$');

COMMENT ON COLUMN public.unified_ai_turn_answers.payload_sha256 IS
  'sha256 of the canonical persist payload; a replay must match it. Server-controlled.';

ALTER TABLE public.unified_ai_threads
  ADD COLUMN closing_at timestamptz;

COMMENT ON COLUMN public.unified_ai_threads.closing_at IS
  'Set when deletion starts: the thread takes no new links or turns. Never cleared.';

-- A closed thread stays closed, whoever writes the row.
CREATE FUNCTION public.unified_ai_threads_keep_closed()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.closing_at IS NOT NULL THEN
    NEW.closing_at := OLD.closing_at;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER unified_ai_threads_keep_closed
  BEFORE UPDATE ON public.unified_ai_threads
  FOR EACH ROW EXECUTE FUNCTION public.unified_ai_threads_keep_closed();

-- -----------------------------------------------------------------------------
-- R2-1, R2-2: service-role write for a server-verified user.
-- -----------------------------------------------------------------------------
DROP FUNCTION public.persist_unified_turn(
  uuid, uuid, text, text, uuid, text, text, text, jsonb, text, integer, integer, jsonb, text
);

CREATE FUNCTION public.persist_unified_turn(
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
  p_knowledge_access text
)
RETURNS TABLE (stored boolean, purge_reason text, replayed boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_refs jsonb := coalesce(p_bsb_refs, '[]'::jsonb);
  v_hash text;
  v_admin boolean;
  v_existing record;
  v_result record;
BEGIN
  -- Fixed messages only: a constraint error's DETAIL would echo the row (answer prose).
  IF p_user_id IS NULL OR p_turn_id IS NULL OR p_thread_id IS NULL THEN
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
  IF jsonb_typeof(v_refs) <> 'array' THEN
    RAISE EXCEPTION 'persist_unified_turn: invalid meeting-note refs' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- jsonb text output is canonical (key order and spacing are fixed), so equal payloads hash equal.
  v_hash := encode(sha256(convert_to(jsonb_build_object(
    'user', p_user_id, 'turn', p_turn_id, 'thread', p_thread_id, 'question', p_question,
    'context', p_context_used, 'pointer', p_performance_message_id, 'intent', p_intent,
    'status', p_status, 'answer', p_answer, 'citations', p_citations, 'model', p_model,
    'prompt_tokens', p_prompt_tokens, 'completion_tokens', p_completion_tokens,
    'bsb_refs', v_refs, 'knowledge_access', p_knowledge_access
  )::text, 'UTF8')), 'hex');

  -- One writer per turn id: a concurrent retry waits here and then sees the first write.
  PERFORM pg_advisory_xact_lock(hashtextextended('persist_unified_turn:' || p_turn_id::text, 0));

  SELECT t.user_id, t.thread_id, a.turn_id IS NOT NULL AS has_answer,
         a.purged_at IS NULL AS kept, a.purge_reason AS reason, a.payload_sha256 AS hash
    INTO v_existing
    FROM public.unified_ai_turns t
    LEFT JOIN public.unified_ai_turn_answers a ON a.turn_id = t.id
   WHERE t.id = p_turn_id;
  IF FOUND THEN
    IF v_existing.user_id <> p_user_id OR v_existing.thread_id <> p_thread_id OR NOT v_existing.has_answer THEN
      RAISE EXCEPTION 'persist_unified_turn: turn id already used' USING ERRCODE = 'unique_violation';
    END IF;
    IF v_existing.hash IS DISTINCT FROM v_hash THEN
      RAISE EXCEPTION 'persist_unified_turn: replay payload differs' USING ERRCODE = 'UTR01';
    END IF;
    -- A retry of a write that already committed: report it, change nothing.
    RETURN QUERY SELECT v_existing.kept, v_existing.reason, true;
    RETURN;
  END IF;

  -- Ownership: the user's live, open thread, locked for the whole write. FOR UPDATE up front:
  -- the touch below updates this row, and a shared lock upgraded later deadlocks two writers.
  PERFORM 1 FROM public.unified_ai_threads th
   WHERE th.id = p_thread_id AND th.user_id = p_user_id
     AND th.deleted_at IS NULL AND th.closing_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'persist_unified_turn: thread not found' USING ERRCODE = 'no_data_found';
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
    RAISE EXCEPTION 'persist_unified_turn: meeting notes need an eligible admin' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Mirrors the turn insert policy: only the user's own reflection answer, in a live
  -- conversation, and only while they hold an admin role.
  IF p_performance_message_id IS NOT NULL AND NOT (v_admin AND EXISTS (
    SELECT 1
      FROM public.performance_insight_messages m
      JOIN public.performance_insight_conversations c ON c.id = m.conversation_id
     WHERE m.id = p_performance_message_id AND m.user_id = p_user_id AND m.role = 'assistant'
       AND m.deleted_at IS NULL AND c.user_id = p_user_id AND c.deleted_at IS NULL
  )) THEN
    RAISE EXCEPTION 'persist_unified_turn: invalid reflection answer' USING ERRCODE = 'insufficient_privilege';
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
         payload_sha256 = v_hash
   WHERE turn_id = p_turn_id;

  UPDATE public.unified_ai_threads
     SET updated_at = now()
   WHERE id = p_thread_id;

  RETURN QUERY SELECT v_result.stored, v_result.purge_reason, false;
END;
$$;

REVOKE ALL ON FUNCTION public.persist_unified_turn(uuid, uuid, uuid, text, text, uuid, text, text, text, jsonb, text, integer, integer, jsonb, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.persist_unified_turn(uuid, uuid, uuid, text, text, uuid, text, text, text, jsonb, text, integer, integer, jsonb, text)
  TO service_role;

-- -----------------------------------------------------------------------------
-- R2-4: close the thread, then collect its conversations, in one transaction.
-- -----------------------------------------------------------------------------
CREATE FUNCTION public.close_unified_thread(p_thread_id uuid)
RETURNS uuid[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_linked uuid;
  v_ids uuid[];
BEGIN
  IF v_uid IS NULL OR p_thread_id IS NULL THEN
    RETURN NULL;
  END IF;
  -- Waits for an in-flight link or turn write on this row, then sees its result.
  UPDATE public.unified_ai_threads
     SET closing_at = coalesce(closing_at, now())
   WHERE id = p_thread_id AND user_id = v_uid AND deleted_at IS NULL
  RETURNING performance_conversation_id INTO v_linked;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT coalesce(array_agg(DISTINCT x.id), ARRAY[]::uuid[]) INTO v_ids
    FROM (
      SELECT v_linked AS id WHERE v_linked IS NOT NULL
      UNION
      SELECT m.conversation_id
        FROM public.unified_ai_turns t
        JOIN public.performance_insight_messages m ON m.id = t.performance_message_id
       WHERE t.thread_id = p_thread_id AND t.user_id = v_uid AND m.user_id = v_uid
    ) x;
  RETURN v_ids;
END;
$$;

REVOKE ALL ON FUNCTION public.close_unified_thread(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.close_unified_thread(uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.unified_ai_threads_keep_closed() FROM PUBLIC, anon, authenticated;

-- -----------------------------------------------------------------------------
-- R2-3: one statement, one verdict per snapshot set.
-- Input: [{"key": text, "snapshots": [{"id", "revision", "version"}, ...]}, ...]
-- A set is eligible only when it is non-empty and every snapshot is still the same revision and
-- still eligible now. Same rule and snapshot pin as bsb_sources_snapshot_eligible.
-- -----------------------------------------------------------------------------
CREATE FUNCTION public.bsb_snapshot_set_verdicts(p_sets jsonb)
RETURNS TABLE (set_key text, eligible boolean)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF jsonb_typeof(p_sets) IS DISTINCT FROM 'array' OR jsonb_array_length(p_sets) > 200
     OR EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_sets) e
        WHERE jsonb_typeof(e -> 'key') IS DISTINCT FROM 'string'
           OR jsonb_typeof(e -> 'snapshots') IS DISTINCT FROM 'array'
           OR jsonb_array_length(e -> 'snapshots') > 50
     )
     OR (SELECT coalesce(sum(jsonb_array_length(e -> 'snapshots')), 0)
           FROM jsonb_array_elements(p_sets) e) > 5000 THEN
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
  per_snapshot AS (
    SELECT w.k, coalesce((
      SELECT public.bsb_okf_eligibility(
        o.tenant_key, o.decision, o.revoked_at, o.source_owner_email, o.classification,
        o.processor, o.acl_checked_at, o.retention_rule, o.retention_until, o.expires_at,
        clock_timestamp()
      )
        FROM public.bsb_okf_sources o
       WHERE o.id = w.id AND o.content_revision = w.revision AND o.source_modified_at = w.version
    ), false) AS ok
      FROM wanted w
  )
  SELECT s.k,
         jsonb_array_length(s.snaps) > 0
           AND coalesce((SELECT bool_and(p.ok) FROM per_snapshot p WHERE p.k = s.k), false)
    FROM sets s;
END;
$$;

REVOKE ALL ON FUNCTION public.bsb_snapshot_set_verdicts(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bsb_snapshot_set_verdicts(jsonb) TO service_role;

-- -----------------------------------------------------------------------------
-- R2-5: retrieval with each knowledge source's access level.
-- -----------------------------------------------------------------------------
CREATE FUNCTION public.match_unified_chunks_v2(
  query_embedding vector,
  query_text text,
  allowed_access_levels text[],
  include_bsb boolean DEFAULT false,
  source_ids uuid[] DEFAULT NULL
)
RETURNS TABLE (
  kind text,
  chunk_id uuid,
  source_id uuid,
  source_title text,
  source_version timestamptz,
  source_revision bigint,
  chunk_index integer,
  chunk_text text,
  metadata jsonb,
  start_offset integer,
  end_offset integer,
  content_sha256 text,
  similarity double precision,
  vector_rank integer,
  fts_rank integer,
  rrf_score double precision,
  source_access_level text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
  SELECT m.kind, m.chunk_id, m.source_id, m.source_title, m.source_version, m.source_revision,
         m.chunk_index, m.chunk_text, m.metadata, m.start_offset, m.end_offset, m.content_sha256,
         m.similarity, m.vector_rank, m.fts_rank, m.rrf_score,
         CASE WHEN m.kind = 'knowledge' THEN k.access_level::text END
    FROM public.match_unified_chunks(query_embedding, query_text, allowed_access_levels, include_bsb, source_ids) m
    LEFT JOIN public.knowledge_sources k ON m.kind = 'knowledge' AND k.id = m.source_id;
$$;

REVOKE ALL ON FUNCTION public.match_unified_chunks_v2(vector, text, text[], boolean, uuid[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.match_unified_chunks_v2(vector, text, text[], boolean, uuid[])
  TO service_role;
