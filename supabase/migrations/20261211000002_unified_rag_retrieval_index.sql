-- =============================================================================
-- Unified RAG assistant, PR1 (1 of 2): retrieval index
-- =============================================================================
-- Knowledge chunks and meeting-note (BSB) chunks stay in separate tables because they live under
-- different security regimes: knowledge chunks are readable through RLS by access level, while
-- meeting-note content has no client policy anywhere. One service-only function fuses both with
-- reciprocal rank fusion (RRF) over a vector list and a full-text list per kind.
--
-- Objects:
--   * bsb_okf_sources.content_revision  snapshot identity, bumped by trigger (never by callers)
--   * bsb_okf_eligibility(...)          the eligibility rule over a note's columns
--   * bsb_source_is_eligible(uuid)      the same rule, by id
--   * knowledge_embeddings_fts_idx      GIN expression index, simple+english tsvector (bounded)
--   * bsb_note_chunks                   server-only chunks of one note revision (HNSW + GIN)
--   * bsb_note_index_state              server-only per-note index revision and readiness
--   * unified_rag_or_tsquery(text)      OR-of-lexemes tsquery builder (internal)
--   * guards                            chunks and the ready mark need an eligible note at the
--                                       same revision, checked under a share lock on the note
--   * bsb_note_index_invalidate()       drops chunks when the revision changes or the note is no
--                                       longer eligible (20261211000003 adds the answer purge)
--   * match_unified_chunks(...)         hybrid retrieval, service_role only
--   * list_eligible_bsb_sources(...)    catalog: titles, dates and aggregates only, service_role only
--   * resolve_bsb_source_titles(...)    title -> source id resolution, service_role only
--
-- -----------------------------------------------------------------------------
-- EMBEDDING DIMENSION: 1536 = OpenAI text-embedding-3-small (D11, confirmed 2026-12-11).
-- It is written exactly once in this file, on bsb_note_chunks.embedding (search for
-- "EMBEDDING_DIM"). Function arguments are declared as plain `vector` (Postgres ignores type
-- modifiers on arguments anyway). knowledge_embeddings.embedding is vector(1536) from
-- 20260221000011. Both tables are compared against ONE query vector, so they must always use the
-- same model and dimension: a mismatch fails loudly at query time ("different vector
-- dimensions"). Changing the model means re-embedding both tables (see the task tracker).
-- -----------------------------------------------------------------------------

SET LOCAL lock_timeout = '5s';
-- pgvector lives in `public` on the local stack and may live in `extensions` elsewhere.
SET LOCAL search_path = public, extensions;

-- SET LOCAL only takes effect inside a transaction. The CLI applies each migration file in one;
-- fail fast if that ever stops being true, rather than rewriting tables without a lock timeout.
DO $$
BEGIN
  IF current_setting('lock_timeout') <> '5s' THEN
    RAISE EXCEPTION 'lock_timeout is not in effect; refusing to alter tables';
  END IF;
END;
$$;

-- -----------------------------------------------------------------------------
-- 1. Eligibility rule
-- -----------------------------------------------------------------------------
-- The SQL form of `isPublishable` (apps/web/src/lib/bsb/okf.ts) plus approved, not revoked and the
-- sn-group tenant, over a note's columns. It is a NECESSARY filter, not the full check: the
-- TypeScript gate stays the authority before any text is read (PR3 runs both over the same
-- fixtures to keep them in parity). Not expressed here:
--   * OKF validity (`isOkfV02`): version, sourceText length 20..200,000, 1..300 facts, every fact's
--     exactQuote found in sourceText. Reading up to 200k characters per note on every query is too
--     costly. Any change to `okf` bumps content_revision, which invalidates chunks and readiness, so
--     a ready revision is always one the indexer validated in TypeScript.
--   * Lengths: JavaScript counts UTF-16 units and Postgres counts code points.
--   * "Not blank": `~ '\S'` uses Postgres whitespace classes; JavaScript trim() also strips some
--     Unicode spaces, so SQL may accept a value TypeScript rejects (never the reverse).
--   * The live Google Drive version (`readDocVersion`): needs a network call.
-- p_at is the moment expiry and retention are judged at. Readers pass now() (one stable snapshot
-- per statement: retrieval, catalog). Anything that decides whether to WRITE or PURGE passes
-- clock_timestamp() taken AFTER it holds the note's row lock: now() is the transaction start,
-- so a writer that began before a deadline and got the lock after it would still see the note
-- as live.
CREATE FUNCTION public.bsb_okf_eligibility(
  p_tenant_key text,
  p_decision text,
  p_revoked_at timestamptz,
  p_source_owner_email text,
  p_classification text,
  p_processor text,
  p_acl_checked_at timestamptz,
  p_retention_rule text,
  p_retention_until timestamptz,
  p_expires_at timestamptz,
  p_at timestamptz
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT coalesce(
    p_tenant_key = 'sn-group'
    AND p_decision = 'approved'
    AND p_revoked_at IS NULL
    AND p_source_owner_email ~ '\S'
    AND p_classification ~ '\S'
    AND p_processor = 'openai'
    AND p_acl_checked_at IS NOT NULL
    AND (
      p_retention_rule = 'never'
      OR (p_retention_rule = 'until' AND p_retention_until > p_at)
    )
    AND (p_expires_at IS NULL OR p_expires_at > p_at),
    false
  )
$$;

-- By id, for the retrieval functions and the server's use-time recheck. SECURITY INVOKER: callers
-- are SECURITY DEFINER functions and the service role, both of which bypass RLS.
-- Judged at clock_timestamp() (the server's use-time recheck wants the wall clock), hence VOLATILE.
CREATE FUNCTION public.bsb_source_is_eligible(p_source_id uuid)
RETURNS boolean
LANGUAGE sql
VOLATILE
SET search_path = public, pg_temp
AS $$
  SELECT coalesce((
    SELECT public.bsb_okf_eligibility(
      s.tenant_key, s.decision, s.revoked_at, s.source_owner_email, s.classification,
      s.processor, s.acl_checked_at, s.retention_rule, s.retention_until, s.expires_at,
      clock_timestamp()
    )
    FROM public.bsb_okf_sources s
    WHERE s.id = p_source_id
  ), false)
$$;

-- -----------------------------------------------------------------------------
-- 2. Full-text index on knowledge chunks (expression index, no table rewrite)
-- -----------------------------------------------------------------------------
-- Text-search configuration: 'simple' || 'english' in one tsvector. 'english' stems prose
-- ("onboarding" ~ "onboard") and drops stop words; 'simple' keeps every word as written, which is
-- what names, ids and titles need (the English stemmer can mangle a surname). Configs are spelled
-- as regconfig so the expression is IMMUTABLE, as index expressions require.
-- An expression index instead of a stored generated column: a generated column rewrites the whole
-- table under ACCESS EXCLUSIVE (blocking reads too) and rebuilds the HNSW index, for a production
-- row count we have not measured. CREATE INDEX holds only a SHARE lock (writes wait, reads keep
-- working) for the build. CONCURRENTLY is not possible because migrations run in a transaction
-- (asserted above). match_unified_chunks repeats the expression exactly, so the planner uses it.
-- Input is bounded to the first 50,000 characters: a tsvector is capped at 1 MB, and one
-- oversized legacy chunk would otherwise fail the whole build on production rows. Normal chunks
-- are about 3,000 characters, so nothing real is cut.
-- Built FIRST, before any statement that takes an ACCESS EXCLUSIVE lock on a BSB table: locks are
-- held to the end of the migration's transaction, so building it later would keep
-- bsb_okf_sources exclusively locked for the whole build. Knowledge writes (uploads, Drive sync)
-- still wait for the build and the rest of this migration; reads are not blocked.
CREATE INDEX knowledge_embeddings_fts_idx
  ON public.knowledge_embeddings USING gin (
    (to_tsvector('simple'::regconfig, left(chunk_text, 50000))
      || to_tsvector('english'::regconfig, left(chunk_text, 50000)))
  );

-- -----------------------------------------------------------------------------
-- 3. Content revision on bsb_okf_sources
-- -----------------------------------------------------------------------------
-- source_modified_at alone is not a safe snapshot identity: a content change can keep the
-- timestamp. content_revision is bumped by trigger (callers cannot set it) when the content
-- identity changes (okf, drive_file_id, source_modified_at) or when the note's eligibility flips
-- either way. Eligibility-column edits that don't flip eligibility (such as the daily
-- acl_checked_at refresh) do not bump it, so they don't force a re-embed; every writer rechecks
-- full eligibility under the share lock anyway, and time-based expiry is handled by
-- sweep_ineligible_bsb_content() (20261211000003).
-- A constant default makes this a metadata-only ALTER.
ALTER TABLE public.bsb_okf_sources
  ADD COLUMN content_revision bigint NOT NULL DEFAULT 1 CHECK (content_revision >= 1);

CREATE FUNCTION public.bsb_okf_sources_content_revision()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  -- Row-level BEFORE trigger: this row is already locked by the statement.
  v_now timestamptz := clock_timestamp();
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.content_revision := 1;
    RETURN NEW;
  END IF;

  NEW.content_revision := OLD.content_revision;
  IF OLD.okf IS DISTINCT FROM NEW.okf
     OR OLD.drive_file_id IS DISTINCT FROM NEW.drive_file_id
     OR OLD.source_modified_at IS DISTINCT FROM NEW.source_modified_at
     OR public.bsb_okf_eligibility(
          OLD.tenant_key, OLD.decision, OLD.revoked_at, OLD.source_owner_email, OLD.classification,
          OLD.processor, OLD.acl_checked_at, OLD.retention_rule, OLD.retention_until, OLD.expires_at, v_now
        ) IS DISTINCT FROM public.bsb_okf_eligibility(
          NEW.tenant_key, NEW.decision, NEW.revoked_at, NEW.source_owner_email, NEW.classification,
          NEW.processor, NEW.acl_checked_at, NEW.retention_rule, NEW.retention_until, NEW.expires_at, v_now
        ) THEN
    NEW.content_revision := OLD.content_revision + 1;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER bsb_okf_sources_content_revision
  BEFORE INSERT OR UPDATE ON public.bsb_okf_sources
  FOR EACH ROW EXECUTE FUNCTION public.bsb_okf_sources_content_revision();

-- -----------------------------------------------------------------------------
-- 4. Meeting-note chunks (server-only)
-- -----------------------------------------------------------------------------
-- One row per chunk of one note revision. chunk_text is a verbatim slice of okf.sourceText at
-- [start_offset, end_offset) in JavaScript string units (UTF-16), with its SHA-256 so a reload can
-- verify a rebuilt snippet. Offsets are not checked against char_length(chunk_text) because
-- Postgres counts code points, not UTF-16 units.
CREATE TABLE public.bsb_note_chunks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES public.bsb_okf_sources(id) ON DELETE CASCADE,
  source_revision bigint NOT NULL CHECK (source_revision >= 1),
  source_version timestamptz NOT NULL,
  chunk_index integer NOT NULL CHECK (chunk_index >= 0),
  start_offset integer NOT NULL CHECK (start_offset >= 0),
  end_offset integer NOT NULL CHECK (end_offset > start_offset AND end_offset <= 200000),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  chunk_text text NOT NULL CHECK (char_length(chunk_text) BETWEEN 1 AND 12000),
  embedding vector(1536) NOT NULL, -- EMBEDDING_DIM: text-embedding-3-small
  fts tsvector GENERATED ALWAYS AS (
    to_tsvector('simple'::regconfig, chunk_text) || to_tsvector('english'::regconfig, chunk_text)
  ) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bsb_note_chunks_revision_chunk_key UNIQUE (source_id, source_revision, chunk_index)
);

COMMENT ON TABLE public.bsb_note_chunks IS
  'Server-only chunks of eligible BSB meeting notes, one content revision at a time. No client grants or policies.';

-- The table is empty at creation, so building HNSW here costs nothing. Same parameters as
-- idx_knowledge_embeddings_embedding_hnsw.
CREATE INDEX bsb_note_chunks_embedding_hnsw
  ON public.bsb_note_chunks USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);
CREATE INDEX bsb_note_chunks_fts_idx ON public.bsb_note_chunks USING gin (fts);

ALTER TABLE public.bsb_note_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bsb_note_chunks FORCE ROW LEVEL SECURITY;
-- Deliberately no client policies: only the server (service role) reads or writes note chunks.
REVOKE ALL ON public.bsb_note_chunks FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, DELETE ON public.bsb_note_chunks TO service_role;

-- -----------------------------------------------------------------------------
-- 5. Per-note index state (server-only)
-- -----------------------------------------------------------------------------
-- The indexer writes chunks first and sets status = 'ready' with indexed_revision last; the ready
-- guard below refuses the mark unless the note is eligible at that revision and every chunk is in.
-- Retrieval serves a note only when indexed_revision equals its current content_revision, so a
-- reader never sees a half-indexed or superseded revision. last_attempt_at survives invalidation
-- so the reconcile job can work oldest-attempt-first. last_error_code holds a fixed code, never
-- content.
CREATE TABLE public.bsb_note_index_state (
  source_id uuid PRIMARY KEY REFERENCES public.bsb_okf_sources(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'ready', 'failed', 'stale')),
  indexed_revision bigint CHECK (indexed_revision IS NULL OR indexed_revision >= 1),
  indexed_version timestamptz,
  ready_at timestamptz,
  chunk_count integer NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_attempt_at timestamptz,
  last_error_code text CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bsb_note_index_state_ready_check CHECK (
    (status = 'ready') = (
      indexed_revision IS NOT NULL AND indexed_version IS NOT NULL AND ready_at IS NOT NULL
    )
  )
);

COMMENT ON TABLE public.bsb_note_index_state IS
  'Server-only BSB note index bookkeeping. A note is served only when status = ready and indexed_revision = content_revision.';

CREATE INDEX bsb_note_index_state_reconcile_idx
  ON public.bsb_note_index_state (last_attempt_at ASC NULLS FIRST);

ALTER TABLE public.bsb_note_index_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bsb_note_index_state FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.bsb_note_index_state FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.bsb_note_index_state TO service_role;

CREATE TRIGGER bsb_note_index_state_updated_at
  BEFORE UPDATE ON public.bsb_note_index_state
  FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- -----------------------------------------------------------------------------
-- 6. Write guards: chunks and the ready mark
-- -----------------------------------------------------------------------------
-- Both lock the note row FOR SHARE, then require full DB eligibility (judged at clock_timestamp()
-- read after the lock) at the same content_revision and source_modified_at. A writer that races a revoke or a content change either commits first
-- (and the change's trigger then removes its rows) or waits and then fails here: under READ
-- COMMITTED the locked row is re-read after the wait and the conditions are re-evaluated. A plain
-- foreign key takes only FOR KEY SHARE, which does not conflict with a non-key UPDATE.
CREATE FUNCTION public.bsb_note_chunks_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_src public.bsb_okf_sources%ROWTYPE;
BEGIN
  SELECT * INTO v_src FROM public.bsb_okf_sources s WHERE s.id = NEW.source_id FOR SHARE;

  IF NOT FOUND
     OR v_src.content_revision <> NEW.source_revision
     OR v_src.source_modified_at <> NEW.source_version
     OR NOT public.bsb_okf_eligibility(
       v_src.tenant_key, v_src.decision, v_src.revoked_at, v_src.source_owner_email,
       v_src.classification, v_src.processor, v_src.acl_checked_at, v_src.retention_rule,
       v_src.retention_until, v_src.expires_at, clock_timestamp()
     ) THEN
    RAISE EXCEPTION 'bsb_note_chunks: source is not eligible at this revision'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER bsb_note_chunks_guard
  BEFORE INSERT OR UPDATE ON public.bsb_note_chunks
  FOR EACH ROW EXECUTE FUNCTION public.bsb_note_chunks_guard();

CREATE FUNCTION public.bsb_note_index_state_ready_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_src public.bsb_okf_sources%ROWTYPE;
BEGIN
  IF NEW.status <> 'ready' THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_src FROM public.bsb_okf_sources s WHERE s.id = NEW.source_id FOR SHARE;

  IF NOT FOUND
     OR v_src.content_revision <> NEW.indexed_revision
     OR v_src.source_modified_at <> NEW.indexed_version
     OR NOT public.bsb_okf_eligibility(
       v_src.tenant_key, v_src.decision, v_src.revoked_at, v_src.source_owner_email,
       v_src.classification, v_src.processor, v_src.acl_checked_at, v_src.retention_rule,
       v_src.retention_until, v_src.expires_at, clock_timestamp()
     ) THEN
    RAISE EXCEPTION 'bsb_note_index_state: source is not eligible at this revision'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.chunk_count < 1 OR NEW.chunk_count <> (
    SELECT count(*) FROM public.bsb_note_chunks c
    WHERE c.source_id = NEW.source_id AND c.source_revision = NEW.indexed_revision
  ) THEN
    RAISE EXCEPTION 'bsb_note_index_state: chunk_count does not match the stored chunks'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER bsb_note_index_state_ready_guard
  BEFORE INSERT OR UPDATE ON public.bsb_note_index_state
  FOR EACH ROW EXECUTE FUNCTION public.bsb_note_index_state_ready_guard();

-- -----------------------------------------------------------------------------
-- 7. Chunk invalidation on bsb_okf_sources
-- -----------------------------------------------------------------------------
-- In the same transaction as the change: when the revision changes or the note is no longer
-- eligible (whatever column changed), delete its chunks and mark its index state stale (keeping
-- attempt bookkeeping). Deleting the note cascades to chunks and state by foreign key.
-- 20261211000003 adds the stored-answer purge as separate triggers.
CREATE FUNCTION public.bsb_note_index_invalidate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.content_revision = OLD.content_revision
     AND public.bsb_okf_eligibility(
       NEW.tenant_key, NEW.decision, NEW.revoked_at, NEW.source_owner_email, NEW.classification,
       NEW.processor, NEW.acl_checked_at, NEW.retention_rule, NEW.retention_until, NEW.expires_at, clock_timestamp()
     ) THEN
    RETURN NEW;
  END IF;

  DELETE FROM public.bsb_note_chunks WHERE source_id = NEW.id;
  UPDATE public.bsb_note_index_state
     SET status = 'stale', indexed_revision = NULL, indexed_version = NULL, ready_at = NULL,
         chunk_count = 0
   WHERE source_id = NEW.id AND status <> 'stale';
  RETURN NEW;
END;
$$;

CREATE TRIGGER bsb_note_index_invalidate
  AFTER UPDATE ON public.bsb_okf_sources
  FOR EACH ROW EXECUTE FUNCTION public.bsb_note_index_invalidate();

-- -----------------------------------------------------------------------------
-- 8. Full-text query builder (internal)
-- -----------------------------------------------------------------------------
-- websearch_to_tsquery ANDs every word, and a natural-language question almost never matches a
-- chunk on every word. This ORs the question's lexemes instead and leaves ordering to
-- ts_rank_cd: the 'english' lexemes plus the 'simple' lexemes of words English keeps (so stop
-- words like "the" never become query terms). Lexemes are quoted for tsquery input (quotes
-- doubled, backslashes escaped). Returns NULL when the text has no lexemes.
CREATE FUNCTION public.unified_rag_or_tsquery(p_text text)
RETURNS tsquery
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog, public
AS $$
  WITH input AS (
    SELECT left(coalesce(p_text, ''), 2000) AS t
  ),
  lexemes AS (
    SELECT e.lexeme
    FROM input, unnest(to_tsvector('english'::regconfig, input.t)) AS e
    UNION
    SELECT s.lexeme
    FROM input, unnest(to_tsvector('simple'::regconfig, input.t)) AS s
    WHERE to_tsvector('english'::regconfig, s.lexeme) <> ''::tsvector
  )
  SELECT CASE WHEN count(*) = 0 THEN NULL ELSE
    string_agg(
      '''' || replace(replace(l.lexeme, '\', '\\'), '''', '''''') || '''',
      ' | ' ORDER BY l.lexeme
    )::tsquery
  END
  FROM lexemes l
$$;

-- -----------------------------------------------------------------------------
-- 9. Hybrid retrieval
-- -----------------------------------------------------------------------------
-- A zero-norm query vector has no direction: cosine distance is NaN, which Postgres sorts above
-- every number and compares equal to itself, so it would poison ranking and the 0.25 floor.
-- Reject it loudly. NULL passes through and means "full-text only".
CREATE FUNCTION public.unified_rag_checked_query_vector(p_embedding vector)
RETURNS vector
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, extensions
AS $$
BEGIN
  IF p_embedding IS NOT NULL AND NOT (vector_norm(p_embedding) > 0
       AND vector_norm(p_embedding) < 'Infinity'::double precision) THEN
    RAISE EXCEPTION 'match_unified_chunks: query embedding must have a finite, non-zero norm'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN p_embedding;
END;
$$;

-- Inputs come from the server only:
--   allowed_access_levels  from getAllowedKnowledgeAccessLevels; NULL or empty returns no knowledge
--   include_bsb            from resolveRetrievalScope (active, confirmed AI admins); default false
--   source_ids             optional restriction to specific sources of either kind
-- Four candidate lists (knowledge/bsb x vector/full-text), top 40 each, fused with RRF (k = 60):
-- score = sum of 1 / (60 + rank) over the lists a chunk appears in. A chunk without a full-text hit
-- needs cosine similarity >= 0.25. Non-finite distances (a stored zero vector) never rank.
-- Returns the top 24, ordered by score, then similarity, then chunk id.
--
-- Vector candidates, two paths:
--   * source_ids NULL (broad search): an approximate (HNSW) candidate pool of 100 by distance
--     (ef_search is 100 too), then ordered by (distance, id) and cut to 40. Determinism is
--     relative to that pool: ties at the 40th place are broken by id, but which rows enter the
--     pool is up to the ANN scan. Filters apply during the scan (access level, eligibility);
--     pgvector 0.7 has no iterative scan, so under a very selective filter the list can hold
--     fewer than 40: that recall tradeoff is accepted for broad questions.
--   * source_ids given (summarize, title-resolved and follow-up lookups): exact top 40 ordered by
--     (distance, id), with no index, so a selective filter can never underfill the list.
-- Ranks inside every list are assigned by (distance or full-text rank, then id), so equal scores
-- always rank the same way.
--
-- Notes are served only when eligible and indexed-ready at their current content_revision, and
-- only chunks of that revision. source_version is the note version for BSB rows and
-- knowledge_sources.updated_at for knowledge; source_revision is NULL for knowledge.
CREATE FUNCTION public.unified_rag_match_chunks_core(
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
  b_live AS (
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
  b_vec AS (
    SELECT v.id, row_number() OVER (ORDER BY v.dist, v.id) AS r
    FROM (
      (
        SELECT p.id, p.dist
        FROM (
          SELECT c.id, c.embedding <=> unified_rag_match_chunks_core.query_embedding AS dist
          FROM public.bsb_note_chunks c
          JOIN b_live e ON e.id = c.source_id AND c.source_revision = e.content_revision
          WHERE unified_rag_match_chunks_core.query_embedding IS NOT NULL
            AND unified_rag_match_chunks_core.source_ids IS NULL
            AND (c.embedding <=> unified_rag_match_chunks_core.query_embedding)
                < 'Infinity'::double precision
          ORDER BY c.embedding <=> unified_rag_match_chunks_core.query_embedding
          LIMIT 100
        ) p
        ORDER BY p.dist, p.id
        LIMIT 40
      )
      UNION ALL
      (
        SELECT c.id, c.embedding <=> unified_rag_match_chunks_core.query_embedding AS dist
        FROM public.bsb_note_chunks c
        JOIN b_live e ON e.id = c.source_id AND c.source_revision = e.content_revision
        WHERE unified_rag_match_chunks_core.query_embedding IS NOT NULL
          AND unified_rag_match_chunks_core.source_ids IS NOT NULL
          AND (c.embedding <=> unified_rag_match_chunks_core.query_embedding)
              < 'Infinity'::double precision
        ORDER BY c.embedding <=> unified_rag_match_chunks_core.query_embedding, c.id
        LIMIT 40
      )
    ) v
  ),
  b_fts AS (
    SELECT f.id, row_number() OVER (ORDER BY f.rank DESC, f.id) AS r
    FROM (
      SELECT c.id, ts_rank_cd(c.fts, q.tsq) AS rank
      FROM public.bsb_note_chunks c
      JOIN b_live e ON e.id = c.source_id AND c.source_revision = e.content_revision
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
-- the HNSW index needs for ORDER BY; it is granted to nobody.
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
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
BEGIN
  RETURN QUERY
  SELECT *
  FROM public.unified_rag_match_chunks_core(
    public.unified_rag_checked_query_vector(match_unified_chunks.query_embedding),
    match_unified_chunks.query_text,
    match_unified_chunks.allowed_access_levels,
    match_unified_chunks.include_bsb,
    match_unified_chunks.source_ids
  );
END;
$$;

COMMENT ON FUNCTION public.match_unified_chunks(vector, text, text[], boolean, uuid[]) IS
  'Hybrid (vector + full-text, RRF k=60) retrieval over knowledge and eligible, ready BSB note chunks. Service role only; the server supplies access levels and include_bsb.';

-- -----------------------------------------------------------------------------
-- 10. Catalog and title resolution for meeting notes
-- -----------------------------------------------------------------------------
-- Two functions so that what may reach a prompt or a response is fixed in SQL:
--   * list_eligible_bsb_sources: the catalog. Titles, dates and the documented aggregates only;
--     no ids, no ranks. Whether titles may be listed without a per-note Drive check (D8) is
--     pending the owner's answer.
--   * resolve_bsb_source_titles: server-side target resolution for summarize. Returns ids and
--     ranks; the server uses them to load content, which then passes the full TypeScript gate.
-- Both filter titles with the same OR-of-lexemes query (a p_query with no lexemes matches
-- nothing) and cap the limit at 1..50. Aggregates are over the matched set, before the limit.
-- A seq scan over titles is fine at the expected few hundred notes.
CREATE FUNCTION public.list_eligible_bsb_sources(
  p_query text DEFAULT NULL,
  p_limit integer DEFAULT 15
)
RETURNS TABLE (
  title text,
  source_modified_at timestamptz,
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
    SELECT s.id, s.title, s.source_modified_at
    FROM public.bsb_okf_sources s
    CROSS JOIN q
    WHERE s.decision = 'approved'
      AND s.revoked_at IS NULL
      AND public.bsb_okf_eligibility(
        s.tenant_key, s.decision, s.revoked_at, s.source_owner_email, s.classification,
        s.processor, s.acl_checked_at, s.retention_rule, s.retention_until, s.expires_at, now()
      )
      AND (
        NOT q.filtered
        OR (q.tsq IS NOT NULL AND (
          to_tsvector('simple'::regconfig, s.title) || to_tsvector('english'::regconfig, s.title)
        ) @@ q.tsq)
      )
  )
  SELECT
    m.title,
    m.source_modified_at,
    count(*) OVER (),
    min(m.source_modified_at) OVER (),
    max(m.source_modified_at) OVER ()
  FROM matched m
  ORDER BY m.source_modified_at DESC, m.id
  LIMIT least(greatest(coalesce(p_limit, 15), 1), 50)
$$;

COMMENT ON FUNCTION public.list_eligible_bsb_sources(text, integer) IS
  'Catalog of eligible BSB notes: titles, dates and aggregates only. Service role only.';

CREATE FUNCTION public.resolve_bsb_source_titles(
  p_query text,
  p_limit integer DEFAULT 5
)
RETURNS TABLE (
  source_id uuid,
  title text,
  source_modified_at timestamptz,
  content_revision bigint,
  title_rank real
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
  WITH q AS MATERIALIZED (
    SELECT public.unified_rag_or_tsquery(p_query) AS tsq
  ),
  matched AS (
    SELECT
      s.id,
      s.title,
      s.source_modified_at,
      s.content_revision,
      ts_rank_cd(
        to_tsvector('simple'::regconfig, s.title) || to_tsvector('english'::regconfig, s.title),
        q.tsq
      ) AS rank
    FROM public.bsb_okf_sources s
    CROSS JOIN q
    WHERE q.tsq IS NOT NULL
      AND s.decision = 'approved'
      AND s.revoked_at IS NULL
      AND public.bsb_okf_eligibility(
        s.tenant_key, s.decision, s.revoked_at, s.source_owner_email, s.classification,
        s.processor, s.acl_checked_at, s.retention_rule, s.retention_until, s.expires_at, now()
      )
      AND (
        to_tsvector('simple'::regconfig, s.title) || to_tsvector('english'::regconfig, s.title)
      ) @@ q.tsq
  )
  SELECT m.id, m.title, m.source_modified_at, m.content_revision, m.rank::real
  FROM matched m
  ORDER BY m.rank DESC, m.source_modified_at DESC, m.id
  LIMIT least(greatest(coalesce(p_limit, 5), 1), 50)
$$;

COMMENT ON FUNCTION public.resolve_bsb_source_titles(text, integer) IS
  'Server-side title -> BSB source resolution (ids and ranks) for summarize. Service role only.';

-- -----------------------------------------------------------------------------
-- 11. Function privileges (same treatment as 20261210000001)
-- -----------------------------------------------------------------------------
-- Supabase's default privileges grant EXECUTE to anon and authenticated explicitly, so revoking
-- from PUBLIC alone is not enough.
REVOKE ALL ON FUNCTION public.match_unified_chunks(vector, text, text[], boolean, uuid[])
  FROM PUBLIC, anon, authenticated;
-- Internal: reachable only through match_unified_chunks (which runs as its owner).
REVOKE ALL ON FUNCTION public.unified_rag_match_chunks_core(vector, text, text[], boolean, uuid[])
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.unified_rag_checked_query_vector(vector)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.list_eligible_bsb_sources(text, integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.resolve_bsb_source_titles(text, integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.bsb_source_is_eligible(uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.bsb_okf_eligibility(
  text, text, timestamptz, text, text, text, timestamptz, text, timestamptz, timestamptz, timestamptz
) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.unified_rag_or_tsquery(text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.bsb_okf_sources_content_revision()
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.bsb_note_chunks_guard()
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.bsb_note_index_state_ready_guard()
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.bsb_note_index_invalidate()
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.match_unified_chunks(vector, text, text[], boolean, uuid[])
  TO service_role;
GRANT EXECUTE ON FUNCTION public.list_eligible_bsb_sources(text, integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.resolve_bsb_source_titles(text, integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.bsb_source_is_eligible(uuid)
  TO service_role;
-- bsb_source_is_eligible runs as its caller (service_role), so service_role needs the rule too.
GRANT EXECUTE ON FUNCTION public.bsb_okf_eligibility(
  text, text, timestamptz, text, text, text, timestamptz, text, timestamptz, timestamptz, timestamptz
) TO service_role;
