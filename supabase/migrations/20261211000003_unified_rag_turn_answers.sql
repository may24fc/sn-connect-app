-- =============================================================================
-- Unified RAG assistant, PR1 (2 of 2): turn metadata and the server-only answer store
-- =============================================================================
-- unified_ai_turns is readable by its owner through the API. Prose generated from a meeting note
-- must not be: after a revoke, the owner could otherwise read the derived text directly and skip
-- the reload path that applies redaction. So v2 answers live in unified_ai_turn_answers, which no
-- client role can read. The route reads it with the service role only after proving, through RLS,
-- that the caller owns the turn.
--
-- context_refs lists EVERY source shown to the model (not only the cited ones), by kind and
-- lowercase UUID. When a note is revoked, changes or is deleted, bsb_note_index_invalidate()
-- (replaced below) purges every answer that references it: the text and citations are cleared and
-- purged_at / purge_reason are set, so a reload can show the redaction notice.

SET LOCAL lock_timeout = '5s';

-- -----------------------------------------------------------------------------
-- 1. Turn metadata
-- -----------------------------------------------------------------------------
-- Constant defaults make these metadata-only additions; the CHECKs scan the (small) table once.
-- Existing rows are v1 answers that completed.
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
    CONSTRAINT unified_ai_turns_status_check CHECK (status IN ('complete', 'aborted', 'error'));

-- -----------------------------------------------------------------------------
-- 2. Answer store (server-only)
-- -----------------------------------------------------------------------------
-- citations: [{n, kind, sourceId, version, chunkIndex, start, end, sha256}]. The CHECK allows only
--   those keys, and only numbers or short token strings (ids, timestamps, hashes) as values, so no
--   quoted text can be stored outside the purge path.
-- context_refs: [{kind, sourceId, version?}] with kind in knowledge|bsb|performance and sourceId a
--   lowercase UUID. The purge matches the exact sourceId string, so an uppercase or missing id
--   would silently escape it; the CHECK makes such a write fail instead.
CREATE TABLE public.unified_ai_turn_answers (
  turn_id uuid PRIMARY KEY REFERENCES public.unified_ai_turns(id) ON DELETE CASCADE,
  answer text CHECK (answer IS NULL OR char_length(answer) <= 20000),
  citations jsonb NOT NULL DEFAULT '[]'::jsonb,
  context_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  model text NOT NULL CHECK (model ~ '^[A-Za-z0-9._:-]{1,100}$'),
  prompt_tokens integer CHECK (prompt_tokens IS NULL OR prompt_tokens >= 0),
  completion_tokens integer CHECK (completion_tokens IS NULL OR completion_tokens >= 0),
  purged_at timestamptz,
  purge_reason text CHECK (
    purge_reason IS NULL
    OR purge_reason IN ('bsb_source_withdrawn', 'bsb_source_changed', 'bsb_source_deleted')
  ),
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT unified_ai_turn_answers_purge_check CHECK (
    (purged_at IS NULL AND purge_reason IS NULL AND answer IS NOT NULL)
    OR (purged_at IS NOT NULL AND purge_reason IS NOT NULL AND answer IS NULL
        AND citations = '[]'::jsonb)
  ),

  CONSTRAINT unified_ai_turn_answers_citations_check CHECK (
    jsonb_typeof(citations) = 'array'
    AND jsonb_array_length(citations) = jsonb_array_length(
      jsonb_path_query_array(citations, 'strict $[*] ? (@.type() == "object")', '{}', true)
    )
    AND NOT jsonb_path_exists(
      citations,
      'strict $[*].keyvalue() ? (!(@.key == "n" || @.key == "kind" || @.key == "sourceId"
        || @.key == "version" || @.key == "chunkIndex" || @.key == "start" || @.key == "end"
        || @.key == "sha256"))',
      '{}', true
    )
    AND NOT jsonb_path_exists(
      citations,
      'strict $[*].* ? (@.type() != "number"
        && !(@.type() == "string" && @ like_regex "^[0-9A-Za-z:.+_-]{1,64}$"))',
      '{}', true
    )
  ),

  CONSTRAINT unified_ai_turn_answers_context_refs_check CHECK (
    jsonb_typeof(context_refs) = 'array'
    AND jsonb_array_length(context_refs) = jsonb_array_length(
      jsonb_path_query_array(
        context_refs,
        'strict $[*] ? (@.type() == "object"
          && @.kind like_regex "^(knowledge|bsb|performance)$"
          && @.sourceId like_regex "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")',
        '{}', true
      )
    )
    AND NOT jsonb_path_exists(
      context_refs,
      'strict $[*].keyvalue() ? (!(@.key == "kind" || @.key == "sourceId" || @.key == "version"))',
      '{}', true
    )
    AND NOT jsonb_path_exists(
      context_refs,
      'strict $[*].version ? (!(@.type() == "string" && @ like_regex "^[0-9A-Za-z:.+_-]{1,64}$"))',
      '{}', true
    )
  )
);

COMMENT ON TABLE public.unified_ai_turn_answers IS
  'Server-only v2 answers for unified_ai_turns. Purged (text and citations cleared) when a referenced BSB note is revoked, changed or deleted.';

-- jsonb_path_ops serves the purge's containment lookup (context_refs @> '[{"kind":"bsb","sourceId":...}]').
CREATE INDEX unified_ai_turn_answers_context_refs_idx
  ON public.unified_ai_turn_answers USING gin (context_refs jsonb_path_ops);

ALTER TABLE public.unified_ai_turn_answers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.unified_ai_turn_answers FORCE ROW LEVEL SECURITY;
-- Deliberately no client policies: only the server (service role) reads or writes answers.
REVOKE ALL ON public.unified_ai_turn_answers FROM anon, authenticated;

-- -----------------------------------------------------------------------------
-- 3. Invalidation now also purges stored answers
-- -----------------------------------------------------------------------------
-- Replaces the 20261211000002 body. Same chunk and state handling, plus:
--   * UPDATE that withdraws the note (not approved, or revoked) -> purge_reason bsb_source_withdrawn
--   * UPDATE that changes version, content or Drive file        -> purge_reason bsb_source_changed
--   * DELETE (chunks and state cascade by foreign key; answers reference the note through JSON,
--     which no cascade can reach)                               -> purge_reason bsb_source_deleted
CREATE OR REPLACE FUNCTION public.bsb_note_index_invalidate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_source_id uuid;
  v_reason text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_source_id := OLD.id;
    v_reason := 'bsb_source_deleted';
  ELSE
    v_source_id := NEW.id;
    IF NOT (NEW.decision = 'approved' AND NEW.revoked_at IS NULL) THEN
      v_reason := 'bsb_source_withdrawn';
    ELSIF OLD.source_modified_at IS DISTINCT FROM NEW.source_modified_at
       OR OLD.okf IS DISTINCT FROM NEW.okf
       OR OLD.drive_file_id IS DISTINCT FROM NEW.drive_file_id THEN
      v_reason := 'bsb_source_changed';
    ELSE
      RETURN NEW;
    END IF;

    DELETE FROM public.bsb_note_chunks WHERE source_id = v_source_id;
    UPDATE public.bsb_note_index_state
       SET status = 'stale', indexed_version = NULL, ready_at = NULL, chunk_count = 0
     WHERE source_id = v_source_id AND status <> 'stale';
  END IF;

  UPDATE public.unified_ai_turn_answers
     SET answer = NULL,
         citations = '[]'::jsonb,
         purged_at = now(),
         purge_reason = v_reason
   WHERE purged_at IS NULL
     AND context_refs @> jsonb_build_array(
           jsonb_build_object('kind', 'bsb', 'sourceId', v_source_id::text)
         );

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.bsb_note_index_invalidate() FROM PUBLIC, anon, authenticated;
