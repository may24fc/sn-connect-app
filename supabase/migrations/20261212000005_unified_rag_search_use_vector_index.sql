-- Unified RAG: make the meeting-note search use its vector index (production timeout fix).
--
-- Incident (2026-12-12): after the v2 switch, chat answers failed with "The assistant is
-- unavailable right now". The new failure logging showed `RetrievalError 57014` (statement
-- timeout) from match_unified_chunks_v2. Timed on production: 9.4 s with meeting notes, even
-- with no query text; 0.8 s without them. Production holds 7,817 note chunks (119 MB).
--
-- Cause: b_vec and b_fts joined b_live (the eligible, current notes) BEFORE ordering by
-- distance or rank. The planner estimated b_live at ~8 rows (it is ~580), so it fetched every
-- chunk of every eligible note through the (source_id, revision) index and computed the vector
-- distance for all of them. The HNSW index was never used. Measured locally at production
-- scale: ~48,000 buffer pages (about 375 MB) and ~7,800 vector distances per search; production
-- serves almost all of it from cache (99.99% hit rate), so the 9 s is that work, not disk.
--
-- Fix: rank first, filter second. The HNSW index (vector) and the GIN index on the stored
-- tsvector (full text) each pick the top 100 chunks, and only then are those kept to b_live.
-- b_live is MATERIALIZED so it is computed once. Same signature and same result columns, so
-- grants and callers are unchanged. Measured locally at production scale: ~3,450 pages per
-- search (14x fewer), and the same results as before on exact-match probes.
--
-- Trade-off: a chunk is kept only if it is among the 100 nearest before the eligibility
-- filter. Chunks of ineligible notes are deleted by the erasure sweep (every 6 h) and stale
-- revisions are replaced at publish, so nearly every chunk is live and 100 leaves a 2.5x
-- margin over the 40 kept. Scoped searches (source_ids given) still scan their few notes
-- exactly.

-- The function's `SET hnsw.ef_search` needs pgvector's library loaded in this session first
-- (otherwise the parameter is an unknown placeholder the migration role may not set).
-- Unqualified `vector` with this search_path works wherever pgvector is installed.
SET LOCAL search_path = public, extensions;
SELECT '[1]'::vector;

CREATE OR REPLACE FUNCTION public.unified_rag_match_chunks_core(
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
  rrf_score double precision
)
LANGUAGE sql
STABLE
SET search_path = public, extensions
SET hnsw.ef_search = 100
AS $$
  WITH q AS MATERIALIZED (
    SELECT public.unified_rag_or_tsquery(unified_rag_match_chunks_core.query_text) AS tsq
  ),
  k_scope AS (
    SELECT ke.id, ke.embedding, ke.chunk_text
    FROM public.knowledge_embeddings ke
    JOIN public.knowledge_sources ks ON ks.id = ke.source_id
    WHERE ks.is_active = true
      AND ks.deleted_at IS NULL
      AND ks.access_level = ANY (unified_rag_match_chunks_core.allowed_access_levels)
      AND (unified_rag_match_chunks_core.source_ids IS NULL
           OR ke.source_id = ANY (unified_rag_match_chunks_core.source_ids))
  ),
  k_vec AS (
    SELECT v.id, row_number() OVER (ORDER BY v.dist, v.id) AS r
    FROM (
      (
        SELECT p.id, p.dist
        FROM (
          SELECT ke.id, ke.embedding <=> unified_rag_match_chunks_core.query_embedding AS dist
          FROM public.knowledge_embeddings ke
          JOIN public.knowledge_sources ks ON ks.id = ke.source_id
          WHERE unified_rag_match_chunks_core.query_embedding IS NOT NULL
            AND unified_rag_match_chunks_core.source_ids IS NULL
            AND ks.is_active = true
            AND ks.deleted_at IS NULL
            AND ks.access_level = ANY (unified_rag_match_chunks_core.allowed_access_levels)
            AND (ke.embedding <=> unified_rag_match_chunks_core.query_embedding)
                < 'Infinity'::double precision
          ORDER BY ke.embedding <=> unified_rag_match_chunks_core.query_embedding
          LIMIT 100
        ) p
        ORDER BY p.dist, p.id
        LIMIT 40
      )
      UNION ALL
      (
        SELECT s.id, s.embedding <=> unified_rag_match_chunks_core.query_embedding AS dist
        FROM k_scope s
        WHERE unified_rag_match_chunks_core.query_embedding IS NOT NULL
          AND unified_rag_match_chunks_core.source_ids IS NOT NULL
          AND (s.embedding <=> unified_rag_match_chunks_core.query_embedding)
              < 'Infinity'::double precision
        ORDER BY s.embedding <=> unified_rag_match_chunks_core.query_embedding, s.id
        LIMIT 40
      )
    ) v
  ),
  k_fts AS (
    SELECT f.id, row_number() OVER (ORDER BY f.rank DESC, f.id) AS r
    FROM (
      SELECT ke.id, ts_rank_cd(
        (to_tsvector('simple'::regconfig, left(ke.chunk_text, 50000))
          || to_tsvector('english'::regconfig, left(ke.chunk_text, 50000))),
        q.tsq
      ) AS rank
      FROM public.knowledge_embeddings ke
      JOIN public.knowledge_sources ks ON ks.id = ke.source_id
      CROSS JOIN q
      WHERE q.tsq IS NOT NULL
        AND (to_tsvector('simple'::regconfig, left(ke.chunk_text, 50000))
              || to_tsvector('english'::regconfig, left(ke.chunk_text, 50000))) @@ q.tsq
        AND ks.is_active = true
        AND ks.deleted_at IS NULL
        AND ks.access_level = ANY (unified_rag_match_chunks_core.allowed_access_levels)
        AND (unified_rag_match_chunks_core.source_ids IS NULL
             OR ke.source_id = ANY (unified_rag_match_chunks_core.source_ids))
      ORDER BY rank DESC, ke.id
      LIMIT 40
    ) f
  ),
  -- The eligible, current notes, computed once. MATERIALIZED keeps the planner from
  -- re-running the eligibility check per chunk.
  b_live AS MATERIALIZED (
    SELECT s.id, s.content_revision
    FROM public.bsb_okf_sources s
    JOIN public.bsb_note_index_state st ON st.source_id = s.id
    WHERE unified_rag_match_chunks_core.include_bsb IS TRUE
      AND s.decision = 'approved'
      AND s.revoked_at IS NULL
      AND st.status = 'ready'
      AND st.indexed_revision = s.content_revision
      AND st.indexed_version = s.source_modified_at
      AND (unified_rag_match_chunks_core.source_ids IS NULL
           OR s.id = ANY (unified_rag_match_chunks_core.source_ids))
      AND public.bsb_okf_eligibility(
        s.tenant_key, s.decision, s.revoked_at, s.source_owner_email, s.classification,
        s.processor, s.acl_checked_at, s.retention_rule, s.retention_until, s.expires_at, now()
      )
  ),
  -- Vector: the HNSW index picks the nearest 100 chunks first; only then are they kept to
  -- eligible, current notes (b_live). Joining b_live before the ORDER BY made the planner skip
  -- the index and compute the distance for every chunk of every note.
  b_vec AS (
    SELECT v.id, row_number() OVER (ORDER BY v.dist, v.id) AS r
    FROM (
      (
        SELECT p.id, p.dist
        FROM (
          SELECT c.id, c.source_id, c.source_revision,
                 c.embedding <=> unified_rag_match_chunks_core.query_embedding AS dist
          FROM public.bsb_note_chunks c
          WHERE unified_rag_match_chunks_core.include_bsb IS TRUE
            AND unified_rag_match_chunks_core.query_embedding IS NOT NULL
            AND unified_rag_match_chunks_core.source_ids IS NULL
          ORDER BY c.embedding <=> unified_rag_match_chunks_core.query_embedding
          LIMIT 100
        ) p
        JOIN b_live e ON e.id = p.source_id AND p.source_revision = e.content_revision
        WHERE p.dist < 'Infinity'::double precision
        ORDER BY p.dist, p.id
        LIMIT 40
      )
      UNION ALL
      (
        -- Scoped to named notes: a handful of sources, so an exact scan is cheap and complete.
        SELECT c.id, c.embedding <=> unified_rag_match_chunks_core.query_embedding AS dist
        FROM public.bsb_note_chunks c
        JOIN b_live e ON e.id = c.source_id AND c.source_revision = e.content_revision
        WHERE unified_rag_match_chunks_core.query_embedding IS NOT NULL
          AND unified_rag_match_chunks_core.source_ids IS NOT NULL
          AND (c.embedding <=> unified_rag_match_chunks_core.query_embedding) < 'Infinity'::double precision
        ORDER BY c.embedding <=> unified_rag_match_chunks_core.query_embedding, c.id
        LIMIT 40
      )
    ) v
  ),
  -- Full text: the GIN index finds matching chunks and the stored tsvector ranks them; the top
  -- 100 are then kept to eligible, current notes.
  b_fts AS (
    SELECT f.id, row_number() OVER (ORDER BY f.rank DESC, f.id) AS r
    FROM (
      SELECT p.id, p.rank
      FROM (
        SELECT c.id, c.source_id, c.source_revision, ts_rank_cd(c.fts, q.tsq) AS rank
        FROM public.bsb_note_chunks c
        CROSS JOIN q
        WHERE unified_rag_match_chunks_core.include_bsb IS TRUE
          AND q.tsq IS NOT NULL
          AND c.fts @@ q.tsq
          AND (unified_rag_match_chunks_core.source_ids IS NULL
               OR c.source_id = ANY (unified_rag_match_chunks_core.source_ids))
        ORDER BY rank DESC, c.id
        LIMIT 100
      ) p
      JOIN b_live e ON e.id = p.source_id AND p.source_revision = e.content_revision
      ORDER BY p.rank DESC, p.id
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
      NULL::bigint AS source_revision,
      ke.chunk_index,
      ke.chunk_text,
      ke.metadata,
      NULL::integer AS start_offset,
      NULL::integer AS end_offset,
      NULL::text AS content_sha256,
      (1 - (ke.embedding <=> unified_rag_match_chunks_core.query_embedding))::double precision AS similarity,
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
      c.source_revision,
      c.chunk_index,
      c.chunk_text,
      NULL::jsonb,
      c.start_offset,
      c.end_offset,
      c.content_sha256,
      (1 - (c.embedding <=> unified_rag_match_chunks_core.query_embedding))::double precision,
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
    c.source_revision,
    c.chunk_index,
    c.chunk_text,
    c.metadata,
    c.start_offset,
    c.end_offset,
    c.content_sha256,
    CASE WHEN c.similarity > '-Infinity'::double precision
              AND c.similarity < 'Infinity'::double precision
         THEN c.similarity END AS similarity,
    c.vr::integer AS vector_rank,
    c.fr::integer AS fts_rank,
    (coalesce(1.0::double precision / (60 + c.vr), 0)
      + coalesce(1.0::double precision / (60 + c.fr), 0)) AS rrf_score
  FROM candidates c
  WHERE c.fr IS NOT NULL
     OR (c.similarity >= 0.25 AND c.similarity < 'Infinity'::double precision)
  ORDER BY rrf_score DESC,
    (CASE WHEN c.similarity < 'Infinity'::double precision THEN c.similarity END) DESC NULLS LAST,
    c.chunk_id
  LIMIT 24
$$;


-- The granted entry point: validates the query vector, then runs the core as this function's
-- owner. The core is a separate SQL function so the embedding reaches it as a parameter, which
