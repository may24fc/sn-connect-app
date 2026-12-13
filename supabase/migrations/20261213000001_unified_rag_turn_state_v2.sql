-- Unified RAG multi-turn PR4: equal follow-up treatment of documents and meeting notes
-- (docs/features/unified-rag-multiturn/plan.md section 13, owner decision 2026-12-13).
--
-- read_unified_turn_state (20261212000006) returns answer text only for knowledge-only turns, so
-- "tell me more about the second point" after a meeting-note answer can't be resolved. This adds
-- read_unified_turn_state_v2, which also returns the answer of a meeting-note (or mixed) turn.
-- Safety comes from re-gating, not exclusion: the server replays such an answer only after every
-- note it used passes the live gate for the caller at the exact snapshot returned in bsb_refs, and
-- every cited document is readable through the caller's RLS (apps/web/src/lib/ai/rag/turn.ts).
--
-- Additive: read_unified_turn_state is unchanged, so code that calls it keeps its knowledge-only
-- behaviour while this migration and the new code deploy (plan M2: new name, no overload).
--
-- Row visibility is exactly v1's (the turn select policy unified_ai_turns_select_own, latest
-- definition 20261212000001_unified_rag_turn_performance_pointer.sql lines 35-43, with auth.uid()
-- replaced by p_user_id, predicate for predicate, plus C4's closing-thread exclusion):
--   1. t.user_id = p_user_id
--   2. the thread: th.id = t.thread_id AND th.user_id = p_user_id AND th.deleted_at IS NULL
--   3. performance_answer IS NULL     OR the user holds admin or super_admin now
--   4. bsb_source_id IS NULL          OR the user holds admin or super_admin now
--   5. NOT uses_bsb                   OR the user holds admin or super_admin now
--   6. performance_message_id IS NULL OR the user holds admin or super_admin now
--   7. th.closing_at IS NULL
-- If the policy changes, this list must change with it; the rls parity test compares the two.
-- Redaction is read_unified_turn_answers' (purged, note ineligible, changed or gone, judged at the
-- wall clock); a redacted turn returns no state and no answer.
--
-- The return columns are exactly v1's, so the server parses both the same way (it falls back
-- to v1 on PGRST202 while this migration is not yet applied).
--
-- answer is returned only for a complete v2 answer of an answer-like shape, and only from the
-- positive list of contexts that are not staff reflections (the 5% data): no reflection pointer,
-- no stored reflection answer, and context_used one of knowledge, bsb, combined (the values the
-- route writes for document and note answers; 'performance' is the delegated reflection turn).
-- A meeting-note answer is returned only to a caller who passes the full meeting-note caller
-- gate that persist_unified_turn_v2 applies (20261212000006, the eligible-admin check): admin or
-- super_admin now, an active, undeleted user, and a confirmed email; and only with the snapshots
-- the server must re-gate (a meeting-note turn whose refs are gone is redacted anyway).

CREATE FUNCTION public.read_unified_turn_state_v2(p_user_id uuid, p_turn_ids uuid[])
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
  v_note_caller boolean;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'read_unified_turn_state_v2: user id is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_turn_ids IS NULL OR cardinality(p_turn_ids) > 200 THEN
    RAISE EXCEPTION 'read_unified_turn_state_v2: pass at most 200 turn ids'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  v_admin := public.user_has_any_role(p_user_id, ARRAY['admin', 'super_admin']::text[]);
  -- The full meeting-note caller gate, judged now (persist_unified_turn_v2's eligible admin).
  v_note_caller := v_admin
    AND EXISTS (
      SELECT 1 FROM public.users u
       WHERE u.id = p_user_id AND u.status::text = 'active' AND u.deleted_at IS NULL
    )
    AND EXISTS (
      SELECT 1 FROM auth.users au
       WHERE au.id = p_user_id AND au.email IS NOT NULL AND au.email_confirmed_at IS NOT NULL
    );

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
       AND a.turn_state ->> 'shape' IN ('answer', 'summary', 'compare')
       -- Positive list: documents, meeting notes or both; never staff reflections.
       AND t.performance_message_id IS NULL
       AND t.performance_answer IS NULL
       AND t.context_used IN ('knowledge', 'bsb', 'combined')
       -- A meeting-note answer only under the full caller gate, with snapshots to re-gate.
       AND (
         NOT t.uses_bsb
         OR (v_note_caller AND jsonb_array_length(r.bsb_refs) > 0)
       )
      THEN r.answer
    END
  FROM public.read_unified_turn_answers(v_ids) r
  JOIN public.unified_ai_turn_answers a ON a.turn_id = r.turn_id
  JOIN public.unified_ai_turns t ON t.id = r.turn_id
  ORDER BY r.turn_id;
END;
$$;

COMMENT ON FUNCTION public.read_unified_turn_state_v2(uuid, uuid[]) IS
  'Turn state for one user''s live threads (v1''s columns): masked when redacted; answer for complete v2 answers of an answer-like shape built from documents, meeting notes (full meeting-note caller gate only) or both, never staff reflections. The server re-gates every note at its bsb_refs snapshot before replaying. Service role only.';

REVOKE ALL ON FUNCTION public.read_unified_turn_state_v2(uuid, uuid[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.read_unified_turn_state_v2(uuid, uuid[]) TO service_role;
