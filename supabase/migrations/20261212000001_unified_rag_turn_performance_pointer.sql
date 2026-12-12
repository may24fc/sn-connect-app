-- =============================================================================
-- Unified RAG assistant, PR4: a v2 performance turn points at its insight answer
-- =============================================================================
-- D10: a performance turn runs alone through the Insights library and its answer is stored in
-- performance_insight_messages, so the existing 30-day purge of deleted insight conversations
-- applies to it. The unified turn stores only a pointer, never reflection-derived text (v1 stored
-- the text in unified_ai_turns.performance_answer, outside that purge).
--
-- * ON DELETE SET NULL: when the purge deletes the insight conversation (messages cascade), the
--   pointer clears and the reload shows that the answer is no longer available.
-- * The insert policy only accepts a pointer to one of the caller's own insight messages, checked
--   through the messages' own RLS (owner, admin role, conversation not deleted), so a turn can't
--   point at someone else's answer or probe whether a message id exists.
-- * The select policy hides a turn with a pointer from an owner who is no longer an admin, as it
--   already does for performance_answer, bsb_source_id and uses_bsb.
-- The policies are recreated with every existing clause unchanged (20261211000003) plus the new
-- one.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.unified_ai_turns
  ADD COLUMN performance_message_id uuid
    REFERENCES public.performance_insight_messages(id) ON DELETE SET NULL;

CREATE INDEX unified_ai_turns_performance_message_idx
  ON public.unified_ai_turns (performance_message_id)
  WHERE performance_message_id IS NOT NULL;

COMMENT ON COLUMN public.unified_ai_turns.performance_message_id IS
  'v2 performance turns: the insight answer (performance_insight_messages). Cleared by the insight purge.';

DROP POLICY unified_ai_turns_select_own ON public.unified_ai_turns;
CREATE POLICY unified_ai_turns_select_own ON public.unified_ai_turns
  FOR SELECT TO authenticated USING (
    user_id = auth.uid()
    AND EXISTS (SELECT 1 FROM public.unified_ai_threads t WHERE t.id = thread_id AND t.user_id = auth.uid() AND t.deleted_at IS NULL)
    AND (performance_answer IS NULL OR user_has_any_role(auth.uid(), ARRAY['admin', 'super_admin']::text[]))
    AND (bsb_source_id IS NULL OR user_has_any_role(auth.uid(), ARRAY['admin', 'super_admin']::text[]))
    AND (NOT uses_bsb OR user_has_any_role(auth.uid(), ARRAY['admin', 'super_admin']::text[]))
    AND (performance_message_id IS NULL OR user_has_any_role(auth.uid(), ARRAY['admin', 'super_admin']::text[]))
  );

DROP POLICY unified_ai_turns_insert_own ON public.unified_ai_turns;
CREATE POLICY unified_ai_turns_insert_own ON public.unified_ai_turns
  FOR INSERT TO authenticated WITH CHECK (
    user_id = auth.uid()
    AND EXISTS (SELECT 1 FROM public.unified_ai_threads t WHERE t.id = thread_id AND t.user_id = auth.uid() AND t.deleted_at IS NULL)
    AND (performance_answer IS NULL OR user_has_any_role(auth.uid(), ARRAY['admin', 'super_admin']::text[]))
    AND (bsb_source_id IS NULL OR user_has_any_role(auth.uid(), ARRAY['admin', 'super_admin']::text[]))
    AND (NOT uses_bsb OR user_has_any_role(auth.uid(), ARRAY['admin', 'super_admin']::text[]))
    -- Evaluated as the caller, so the messages' own RLS applies: only the caller's own answer.
    AND (performance_message_id IS NULL OR EXISTS (
      SELECT 1 FROM public.performance_insight_messages m
      WHERE m.id = performance_message_id AND m.user_id = auth.uid() AND m.role = 'assistant'
    ))
  );
