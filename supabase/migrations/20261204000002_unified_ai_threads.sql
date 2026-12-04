BEGIN;

CREATE TABLE public.unified_ai_threads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  title text NOT NULL DEFAULT 'New conversation' CHECK (char_length(title) BETWEEN 1 AND 255),
  knowledge_conversation_id uuid UNIQUE REFERENCES public.ai_conversations(id) ON DELETE SET NULL,
  performance_conversation_id uuid UNIQUE REFERENCES public.performance_insight_conversations(id) ON DELETE SET NULL,
  legacy_knowledge_cutoff_at timestamptz,
  legacy_performance_cutoff_at timestamptz,
  period_key text CHECK (period_key IS NULL OR period_key ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  months_back smallint CHECK (months_back IS NULL OR months_back BETWEEN 0 AND 6),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

CREATE INDEX unified_ai_threads_owner_recent
  ON public.unified_ai_threads(user_id, updated_at DESC) WHERE deleted_at IS NULL;

CREATE TABLE public.unified_ai_turns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id uuid NOT NULL REFERENCES public.unified_ai_threads(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  question text NOT NULL CHECK (char_length(question) BETWEEN 1 AND 2000),
  context_used text NOT NULL CHECK (context_used IN ('knowledge', 'bsb', 'performance', 'combined')),
  knowledge_answer text CHECK (knowledge_answer IS NULL OR char_length(knowledge_answer) <= 20000),
  knowledge_sources jsonb,
  performance_answer text CHECK (performance_answer IS NULL OR char_length(performance_answer) <= 20000),
  bsb_source_id uuid REFERENCES public.bsb_okf_sources(id) ON DELETE SET NULL,
  bsb_fact_id text,
  bsb_citation_number integer CHECK (bsb_citation_number IS NULL OR bsb_citation_number >= 1),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX unified_ai_turns_thread_chronological
  ON public.unified_ai_turns(thread_id, created_at, id);

ALTER TABLE public.unified_ai_threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.unified_ai_threads FORCE ROW LEVEL SECURITY;
ALTER TABLE public.unified_ai_turns ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.unified_ai_turns FORCE ROW LEVEL SECURITY;

CREATE POLICY unified_ai_threads_select_own ON public.unified_ai_threads
  FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY unified_ai_threads_insert_own ON public.unified_ai_threads
  FOR INSERT TO authenticated WITH CHECK (
    user_id = auth.uid()
    AND (knowledge_conversation_id IS NULL OR EXISTS (
      SELECT 1 FROM public.ai_conversations c
      WHERE c.id = knowledge_conversation_id AND c.user_id = auth.uid() AND c.deleted_at IS NULL
    ))
    AND (performance_conversation_id IS NULL OR (
      user_has_any_role(auth.uid(), ARRAY['admin', 'super_admin']::text[])
      AND EXISTS (
        SELECT 1 FROM public.performance_insight_conversations c
        WHERE c.id = performance_conversation_id AND c.user_id = auth.uid() AND c.deleted_at IS NULL
      )
    ))
  );
CREATE POLICY unified_ai_threads_update_own ON public.unified_ai_threads
  FOR UPDATE TO authenticated USING (user_id = auth.uid() AND deleted_at IS NULL)
  -- A soft delete skips link checks: linked conversations are deleted first, and USING blocks undeleting.
  WITH CHECK (
    user_id = auth.uid()
    AND (deleted_at IS NOT NULL OR (
      (knowledge_conversation_id IS NULL OR EXISTS (
        SELECT 1 FROM public.ai_conversations c
        WHERE c.id = knowledge_conversation_id AND c.user_id = auth.uid() AND c.deleted_at IS NULL
      ))
      AND (performance_conversation_id IS NULL OR (
        user_has_any_role(auth.uid(), ARRAY['admin', 'super_admin']::text[])
        AND EXISTS (
          SELECT 1 FROM public.performance_insight_conversations c
          WHERE c.id = performance_conversation_id AND c.user_id = auth.uid() AND c.deleted_at IS NULL
        )
      ))
    ))
  );

CREATE POLICY unified_ai_turns_select_own ON public.unified_ai_turns
  FOR SELECT TO authenticated USING (
    user_id = auth.uid()
    AND EXISTS (SELECT 1 FROM public.unified_ai_threads t WHERE t.id = thread_id AND t.user_id = auth.uid() AND t.deleted_at IS NULL)
    AND (performance_answer IS NULL OR user_has_any_role(auth.uid(), ARRAY['admin', 'super_admin']::text[]))
    AND (bsb_source_id IS NULL OR user_has_any_role(auth.uid(), ARRAY['admin', 'super_admin']::text[]))
  );
CREATE POLICY unified_ai_turns_insert_own ON public.unified_ai_turns
  FOR INSERT TO authenticated WITH CHECK (
    user_id = auth.uid()
    AND EXISTS (SELECT 1 FROM public.unified_ai_threads t WHERE t.id = thread_id AND t.user_id = auth.uid() AND t.deleted_at IS NULL)
    AND (performance_answer IS NULL OR user_has_any_role(auth.uid(), ARRAY['admin', 'super_admin']::text[]))
    AND (bsb_source_id IS NULL OR user_has_any_role(auth.uid(), ARRAY['admin', 'super_admin']::text[]))
  );

CREATE TRIGGER unified_ai_threads_updated_at
  BEFORE UPDATE ON public.unified_ai_threads
  FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

COMMIT;
