-- =============================================================================
-- Unified RAG assistant, PR1 (1 of 2): retrieval index
-- =============================================================================
-- Knowledge chunks and meeting-note (BSB) chunks stay in separate tables because they live under
-- different security regimes: knowledge chunks are readable through RLS by access level, while
-- meeting-note content has no client policy anywhere. One service-only function fuses both with
-- reciprocal rank fusion (RRF) over a vector list and a full-text list per kind.
--
-- Objects:
--   * knowledge_embeddings.fts         generated tsvector + GIN index (rewrites a small table)
--   * bsb_note_chunks                  server-only chunks of one note version (HNSW + GIN)
--   * bsb_note_index_state             server-only per-note index version and readiness
--   * unified_rag_or_tsquery(text)     OR-of-lexemes tsquery builder (internal)
--   * bsb_source_is_eligible(uuid)     the single SQL eligibility predicate
--   * bsb_note_chunks_guard()          refuses chunks for a note that isn't approved at that version
--   * bsb_note_index_invalidate()      trigger on bsb_okf_sources: drops chunks on revoke or change
--                                      (the next migration extends it to purge stored answers)
--   * match_unified_chunks(...)        hybrid retrieval, service_role only
--   * list_eligible_bsb_sources(...)   catalog and title lookup for notes, service_role only
--
-- -----------------------------------------------------------------------------
-- EMBEDDING DIMENSION: 1536 = OpenAI text-embedding-3-small.
-- It is written exactly once in this file, on bsb_note_chunks.embedding (search for
-- "EMBEDDING_DIM"). Function arguments are declared as plain `vector` (Postgres ignores type
-- modifiers on arguments anyway), so match_unified_chunks accepts whatever the tables hold.
-- knowledge_embeddings.embedding is vector(1536) from 20260221000011. Both tables are compared
-- against ONE query vector, so they must always use the same model and dimension: a mismatch
-- fails loudly at query time ("different vector dimensions"). Changing the model means
-- re-embedding both tables (see docs/features/unified-rag-assistant/task-tracker.md).
-- -----------------------------------------------------------------------------

SET LOCAL lock_timeout = '5s';
-- pgvector lives in `public` on the local stack and may live in `extensions` elsewhere.
SET LOCAL search_path = public, extensions;

-- -----------------------------------------------------------------------------
-- 1. Full-text column on knowledge chunks
-- -----------------------------------------------------------------------------
-- A stored generated column fills itself during this ALTER (a table rewrite, which also rebuilds
-- the existing HNSW index). The table is small; lock_timeout makes the migration fail fast instead
-- of queueing behind live traffic. 'english' is spelled as a regconfig so the expression is
-- IMMUTABLE, which generated columns require.
ALTER TABLE public.knowledge_embeddings
  ADD COLUMN fts tsvector
  GENERATED ALWAYS AS (to_tsvector('english'::regconfig, chunk_text)) STORED;

CREATE INDEX knowledge_embeddings_fts_idx
  ON public.knowledge_embeddings USING gin (fts);

-- -----------------------------------------------------------------------------
-- 2. Meeting-note chunks (server-only)
-- -----------------------------------------------------------------------------
-- One row per chunk of one note version. chunk_text is a verbatim slice of okf.sourceText at
-- [start_offset, end_offset) in JavaScript string units (UTF-16), with its SHA-256 so a reload
-- can verify a rebuilt snippet. Offsets are not checked against char_length(chunk_text) because
-- Postgres counts code points, not UTF-16 units.
CREATE TABLE public.bsb_note_chunks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES public.bsb_okf_sources(id) ON DELETE CASCADE,
  source_version timestamptz NOT NULL,
  chunk_index integer NOT NULL CHECK (chunk_index >= 0),
  start_offset integer NOT NULL CHECK (start_offset >= 0),
  end_offset integer NOT NULL CHECK (end_offset > start_offset AND end_offset <= 200000),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  chunk_text text NOT NULL CHECK (char_length(chunk_text) BETWEEN 1 AND 12000),
  embedding vector(1536) NOT NULL, -- EMBEDDING_DIM: text-embedding-3-small
  fts tsvector GENERATED ALWAYS AS (to_tsvector('english'::regconfig, chunk_text)) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bsb_note_chunks_version_chunk_key UNIQUE (source_id, source_version, chunk_index)
);

COMMENT ON TABLE public.bsb_note_chunks IS
  'Server-only chunks of approved BSB meeting notes, one note version at a time. No client grants or policies.';

-- The table is empty at creation, so building HNSW here costs nothing. Same parameters as
-- idx_knowledge_embeddings_embedding_hnsw.
CREATE INDEX bsb_note_chunks_embedding_hnsw
  ON public.bsb_note_chunks USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);
CREATE INDEX bsb_note_chunks_fts_idx ON public.bsb_note_chunks USING gin (fts);

ALTER TABLE public.bsb_note_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bsb_note_chunks FORCE ROW LEVEL SECURITY;
-- Deliberately no client policies: only the server (service role) reads or writes note chunks.
REVOKE ALL ON public.bsb_note_chunks FROM anon, authenticated;

-- -----------------------------------------------------------------------------
-- 3. Per-note index state (server-only)
-- -----------------------------------------------------------------------------
-- The indexer writes chunks first and sets status = 'ready' with indexed_version last. Retrieval
-- serves a note only when indexed_version equals the note's current source_modified_at, so a
-- reader never sees a half-indexed or superseded version. last_attempt_at survives invalidation
-- so the reconcile job can work oldest-attempt-first. last_error_code holds a fixed code, never
-- content.
CREATE TABLE public.bsb_note_index_state (
  source_id uuid PRIMARY KEY REFERENCES public.bsb_okf_sources(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'ready', 'failed', 'stale')),
  indexed_version timestamptz,
  ready_at timestamptz,
  chunk_count integer NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_attempt_at timestamptz,
  last_error_code text CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bsb_note_index_state_ready_check CHECK (
    (status = 'ready') = (indexed_version IS NOT NULL AND ready_at IS NOT NULL)
  )
);

COMMENT ON TABLE public.bsb_note_index_state IS
  'Server-only BSB note index bookkeeping. A note is served only when status = ready and indexed_version = source_modified_at.';

CREATE INDEX bsb_note_index_state_reconcile_idx
  ON public.bsb_note_index_state (last_attempt_at ASC NULLS FIRST);

ALTER TABLE public.bsb_note_index_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bsb_note_index_state FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.bsb_note_index_state FROM anon, authenticated;

CREATE TRIGGER bsb_note_index_state_updated_at
  BEFORE UPDATE ON public.bsb_note_index_state
  FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- -----------------------------------------------------------------------------
-- 4. Full-text query builder (internal)
-- -----------------------------------------------------------------------------
-- websearch_to_tsquery ANDs every word, and a natural-language question almost never matches a
-- chunk on every word. This ORs the question's normalized lexemes instead and leaves ordering to
-- ts_rank_cd. Lexemes are quoted for tsquery input (quotes doubled, backslashes escaped). Returns
-- NULL when the text has no lexemes (empty, or stop words only).
CREATE FUNCTION public.unified_rag_or_tsquery(p_text text)
RETURNS tsquery
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE WHEN count(*) = 0 THEN NULL ELSE
    string_agg(
      '''' || replace(replace(t.lexeme, '\', '\\'), '''', '''''') || '''',
      ' | ' ORDER BY t.lexeme
    )::tsquery
  END
  FROM unnest(to_tsvector('english'::regconfig, left(coalesce(p_text, ''), 2000))) AS t
$$;

-- -----------------------------------------------------------------------------
-- 5. Eligibility predicate
-- -----------------------------------------------------------------------------
-- The SQL form of `isPublishable` (apps/web/src/lib/bsb/okf.ts) plus approved, not revoked and the
-- sn-group tenant. Both retrieval functions use it, and the server may call it during its use-time
-- recheck. It is a NECESSARY filter, not the full check. These checks are NOT expressed here and
-- stay in TypeScript, which runs at index time and again at use time:
--   * OKF validity (`isOkfV02`): version '0.2', sourceText length 20..200,000, 1..300 facts, and
--     every fact's exactQuote found in sourceText. Reading up to 200k characters per note on every
--     query is too costly; instead any change to `okf` resets the note's index state through
--     bsb_note_index_invalidate(), so a ready version is always one the indexer validated.
--   * Lengths: JavaScript counts UTF-16 units and Postgres counts code points; limits differ for
--     astral characters.
--   * "Not blank": `~ '\S'` uses Postgres whitespace classes; JavaScript trim() also strips some
--     Unicode spaces, so SQL may accept a value TypeScript rejects (never the reverse).
--   * The live Google Drive version (`readDocVersion`): needs a network call.
-- SECURITY INVOKER: callers are the SECURITY DEFINER functions below and the service role, both
-- of which bypass RLS.
CREATE FUNCTION public.bsb_source_is_eligible(p_source_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.bsb_okf_sources s
    WHERE s.id = p_source_id
      AND s.tenant_key = 'sn-group'
      AND s.decision = 'approved'
      AND s.revoked_at IS NULL
      AND s.source_owner_email ~ '\S'
      AND s.classification ~ '\S'
      AND s.processor = 'openai'
      AND s.acl_checked_at IS NOT NULL
      AND (
        s.retention_rule = 'never'
        OR (s.retention_rule = 'until' AND s.retention_until > now())
      )
      AND (s.expires_at IS NULL OR s.expires_at > now())
  )
$$;

-- -----------------------------------------------------------------------------
-- 6. Chunk insert guard
-- -----------------------------------------------------------------------------
-- A chunk may only exist for the current version of an approved, unrevoked note. FOR SHARE makes
-- an indexer that races a revoke either commit first (and the revoke's trigger then deletes its
-- chunks) or wait and then fail here, after re-reading the updated row. A plain foreign key takes
-- only FOR KEY SHARE, which does not conflict with a non-key UPDATE such as a revoke.
CREATE FUNCTION public.bsb_note_chunks_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM 1
  FROM public.bsb_okf_sources s
  WHERE s.id = NEW.source_id
    AND s.decision = 'approved'
    AND s.revoked_at IS NULL
    AND s.source_modified_at = NEW.source_version
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'bsb_note_chunks: source is not approved at this version'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER bsb_note_chunks_guard
  BEFORE INSERT OR UPDATE OF source_id, source_version ON public.bsb_note_chunks
  FOR EACH ROW EXECUTE FUNCTION public.bsb_note_chunks_guard();

-- -----------------------------------------------------------------------------
-- 7. Invalidation trigger on bsb_okf_sources
-- -----------------------------------------------------------------------------
-- In the same transaction as the change: when a note is not approved-and-unrevoked after an
-- update, or its version, content or Drive file changes, delete its chunks and mark its index
-- state stale (keeping attempt bookkeeping). Deleting the note cascades to chunks and state.
-- 20261211000003 replaces this function to also purge stored answers, including on DELETE.
CREATE FUNCTION public.bsb_note_index_invalidate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  IF (NEW.decision = 'approved' AND NEW.revoked_at IS NULL)
     AND OLD.source_modified_at IS NOT DISTINCT FROM NEW.source_modified_at
     AND OLD.okf IS NOT DISTINCT FROM NEW.okf
     AND OLD.drive_file_id IS NOT DISTINCT FROM NEW.drive_file_id THEN
    RETURN NEW;
  END IF;

  DELETE FROM public.bsb_note_chunks WHERE source_id = NEW.id;
  UPDATE public.bsb_note_index_state
     SET status = 'stale', indexed_version = NULL, ready_at = NULL, chunk_count = 0
   WHERE source_id = NEW.id AND status <> 'stale';
  RETURN NEW;
END;
$$;

CREATE TRIGGER bsb_note_index_invalidate
  AFTER UPDATE OR DELETE ON public.bsb_okf_sources
  FOR EACH ROW EXECUTE FUNCTION public.bsb_note_index_invalidate();

-- -----------------------------------------------------------------------------
-- 8. Hybrid retrieval
-- -----------------------------------------------------------------------------
-- Inputs come from the server only:
--   allowed_access_levels  from getAllowedKnowledgeAccessLevels; NULL or empty returns no knowledge
--   include_bsb            from resolveRetrievalScope (active, confirmed AI admins); default false
--   source_ids             optional restriction to specific sources of either kind
-- Four candidate lists (knowledge/bsb x vector/full-text), top 40 each, fused with RRF (k = 60):
-- score = sum of 1 / (60 + rank) over the lists a chunk appears in. A chunk found only by vector
-- search needs cosine similarity >= 0.25; a full-text hit needs no floor. Returns the top 24.
-- Notes are served only when eligible, indexed and ready at their current version, and only
-- chunks of that version. A NULL query_embedding gives full-text-only results.
-- source_version is the note version for BSB rows and knowledge_sources.updated_at for knowledge.
CREATE FUNCTION public.match_unified_chunks(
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
  chunk_index integer,
  chunk_text text,
  metadata jsonb,
  start_offset integer,
  end_offset integer,
  content_sha256 text,
  similarity double precision,
  vector_rank integer,
  fts_rank integer,
  rrf_score double precision
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
  WITH q AS MATERIALIZED (
    SELECT public.unified_rag_or_tsquery(match_unified_chunks.query_text) AS tsq
  ),
  k_vec AS (
    SELECT v.id, row_number() OVER (ORDER BY v.dist, v.id) AS r
    FROM (
      SELECT ke.id, ke.embedding <=> match_unified_chunks.query_embedding AS dist
      FROM public.knowledge_embeddings ke
      JOIN public.knowledge_sources ks ON ks.id = ke.source_id
      WHERE match_unified_chunks.query_embedding IS NOT NULL
        AND ks.is_active = true
        AND ks.deleted_at IS NULL
        AND ks.access_level = ANY (match_unified_chunks.allowed_access_levels)
        AND (match_unified_chunks.source_ids IS NULL
             OR ke.source_id = ANY (match_unified_chunks.source_ids))
      ORDER BY ke.embedding <=> match_unified_chunks.query_embedding
      LIMIT 40
    ) v
  ),
  k_fts AS (
    SELECT f.id, row_number() OVER (ORDER BY f.rank DESC, f.id) AS r
    FROM (
      SELECT ke.id, ts_rank_cd(ke.fts, q.tsq) AS rank
      FROM public.knowledge_embeddings ke
      JOIN public.knowledge_sources ks ON ks.id = ke.source_id
      CROSS JOIN q
      WHERE q.tsq IS NOT NULL
        AND ke.fts @@ q.tsq
        AND ks.is_active = true
        AND ks.deleted_at IS NULL
        AND ks.access_level = ANY (match_unified_chunks.allowed_access_levels)
        AND (match_unified_chunks.source_ids IS NULL
             OR ke.source_id = ANY (match_unified_chunks.source_ids))
      ORDER BY rank DESC, ke.id
      LIMIT 40
    ) f
  ),
  b_live AS (
    SELECT s.id, s.source_modified_at
    FROM public.bsb_okf_sources s
    JOIN public.bsb_note_index_state st ON st.source_id = s.id
    WHERE match_unified_chunks.include_bsb IS TRUE
      AND s.decision = 'approved'
      AND s.revoked_at IS NULL
      AND st.status = 'ready'
      AND st.indexed_version = s.source_modified_at
      AND (match_unified_chunks.source_ids IS NULL
           OR s.id = ANY (match_unified_chunks.source_ids))
      AND public.bsb_source_is_eligible(s.id)
  ),
  b_vec AS (
    SELECT v.id, row_number() OVER (ORDER BY v.dist, v.id) AS r
    FROM (
      SELECT c.id, c.embedding <=> match_unified_chunks.query_embedding AS dist
      FROM public.bsb_note_chunks c
      JOIN b_live e ON e.id = c.source_id AND c.source_version = e.source_modified_at
      WHERE match_unified_chunks.query_embedding IS NOT NULL
      ORDER BY c.embedding <=> match_unified_chunks.query_embedding
      LIMIT 40
    ) v
  ),
  b_fts AS (
    SELECT f.id, row_number() OVER (ORDER BY f.rank DESC, f.id) AS r
    FROM (
      SELECT c.id, ts_rank_cd(c.fts, q.tsq) AS rank
      FROM public.bsb_note_chunks c
      JOIN b_live e ON e.id = c.source_id AND c.source_version = e.source_modified_at
      CROSS JOIN q
      WHERE q.tsq IS NOT NULL
        AND c.fts @@ q.tsq
      ORDER BY rank DESC, c.id
      LIMIT 40
    ) f
  ),
  fused AS (
    SELECT 'knowledge'::text AS kind, coalesce(v.id, f.id) AS id, v.r AS vr, f.r AS fr
    FROM k_vec v FULL JOIN k_fts f ON f.id = v.id
    UNION ALL
    SELECT 'bsb'::text, coalesce(v.id, f.id), v.r, f.r
    FROM b_vec v FULL JOIN b_fts f ON f.id = v.id
  ),
  candidates AS (
    SELECT
      'knowledge'::text AS kind,
      ke.id AS chunk_id,
      ke.source_id,
      ks.title AS source_title,
      ks.updated_at AS source_version,
      ke.chunk_index,
      ke.chunk_text,
      ke.metadata,
      NULL::integer AS start_offset,
      NULL::integer AS end_offset,
      NULL::text AS content_sha256,
      (1 - (ke.embedding <=> match_unified_chunks.query_embedding))::double precision AS similarity,
      fu.vr,
      fu.fr
    FROM fused fu
    JOIN public.knowledge_embeddings ke ON fu.kind = 'knowledge' AND ke.id = fu.id
    JOIN public.knowledge_sources ks ON ks.id = ke.source_id
    UNION ALL
    SELECT
      'bsb'::text,
      c.id,
      c.source_id,
      s.title,
      c.source_version,
      c.chunk_index,
      c.chunk_text,
      NULL::jsonb,
      c.start_offset,
      c.end_offset,
      c.content_sha256,
      (1 - (c.embedding <=> match_unified_chunks.query_embedding))::double precision,
      fu.vr,
      fu.fr
    FROM fused fu
    JOIN public.bsb_note_chunks c ON fu.kind = 'bsb' AND c.id = fu.id
    JOIN public.bsb_okf_sources s ON s.id = c.source_id
  )
  SELECT
    c.kind,
    c.chunk_id,
    c.source_id,
    c.source_title,
    c.source_version,
    c.chunk_index,
    c.chunk_text,
    c.metadata,
    c.start_offset,
    c.end_offset,
    c.content_sha256,
    c.similarity,
    c.vr::integer AS vector_rank,
    c.fr::integer AS fts_rank,
    (coalesce(1.0::double precision / (60 + c.vr), 0)
      + coalesce(1.0::double precision / (60 + c.fr), 0)) AS rrf_score
  FROM candidates c
  WHERE c.fr IS NOT NULL OR c.similarity >= 0.25
  ORDER BY rrf_score DESC, c.similarity DESC NULLS LAST, c.chunk_id
  LIMIT 24
$$;

COMMENT ON FUNCTION public.match_unified_chunks(vector, text, text[], boolean, uuid[]) IS
  'Hybrid (vector + full-text, RRF k=60) retrieval over knowledge and eligible, ready BSB note chunks. Service role only; the server supplies access levels and include_bsb.';

-- -----------------------------------------------------------------------------
-- 9. Catalog and title lookup for meeting notes
-- -----------------------------------------------------------------------------
-- Eligible notes by title and Drive modification time only (no content, no Drive check; content
-- and snippets get the live check elsewhere). With p_query, titles are filtered by the same
-- OR-of-lexemes full-text query and ranked; a p_query with no lexemes matches nothing. Totals and
-- the date range are over the matched set, before the limit (1..50, default 15). A seq scan over
-- titles is fine at the expected few hundred notes; add a title index if that changes.
CREATE FUNCTION public.list_eligible_bsb_sources(
  p_query text DEFAULT NULL,
  p_limit integer DEFAULT 15
)
RETURNS TABLE (
  source_id uuid,
  title text,
  source_modified_at timestamptz,
  title_rank real,
  total_count bigint,
  oldest_modified_at timestamptz,
  newest_modified_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
  WITH q AS MATERIALIZED (
    SELECT
      coalesce(btrim(p_query), '') <> '' AS filtered,
      public.unified_rag_or_tsquery(p_query) AS tsq
  ),
  matched AS (
    SELECT
      s.id,
      s.title,
      s.source_modified_at,
      CASE WHEN q.filtered
        THEN ts_rank_cd(to_tsvector('english'::regconfig, s.title), q.tsq)
      END AS rank
    FROM public.bsb_okf_sources s
    CROSS JOIN q
    WHERE s.decision = 'approved'
      AND s.revoked_at IS NULL
      AND public.bsb_source_is_eligible(s.id)
      AND (
        NOT q.filtered
        OR (q.tsq IS NOT NULL AND to_tsvector('english'::regconfig, s.title) @@ q.tsq)
      )
  )
  SELECT
    m.id,
    m.title,
    m.source_modified_at,
    m.rank::real,
    count(*) OVER (),
    min(m.source_modified_at) OVER (),
    max(m.source_modified_at) OVER ()
  FROM matched m
  ORDER BY m.rank DESC NULLS LAST, m.source_modified_at DESC, m.id
  LIMIT least(greatest(coalesce(p_limit, 15), 1), 50)
$$;

COMMENT ON FUNCTION public.list_eligible_bsb_sources(text, integer) IS
  'Eligible BSB notes by title and date (catalog and title resolution). Service role only.';

-- -----------------------------------------------------------------------------
-- 10. Function privileges (same treatment as 20261210000001)
-- -----------------------------------------------------------------------------
-- Supabase's default privileges grant EXECUTE to anon and authenticated explicitly, so revoking
-- from PUBLIC alone is not enough.
REVOKE ALL ON FUNCTION public.match_unified_chunks(vector, text, text[], boolean, uuid[])
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.list_eligible_bsb_sources(text, integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.bsb_source_is_eligible(uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.unified_rag_or_tsquery(text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.bsb_note_chunks_guard()
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.bsb_note_index_invalidate()
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.match_unified_chunks(vector, text, text[], boolean, uuid[])
  TO service_role;
GRANT EXECUTE ON FUNCTION public.list_eligible_bsb_sources(text, integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.bsb_source_is_eligible(uuid)
  TO service_role;
