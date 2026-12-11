-- =============================================================================
-- Unified RAG assistant, PR2 follow-up review round 2: the server checks sets against the source
-- =============================================================================
-- 20261211000009 let the declared manifest decide whether a ready set was broken, so the worker
-- that declared last decided it. Review round 2 (three blockers, one root cause):
--
-- * Stage trusted the caller's text: the hash was recomputed, but nothing tied the text to the
--   note. A service-role caller could stage any text with a matching manifest.
-- * Two workers with different manifests displaced each other's valid ready set.
-- * An incomplete ready set was only found if some worker happened to declare again.
--
-- The server now decides alone:
--
-- 1. Stage refuses a chunk whose text is not the note's text at the chunk's offsets, for the
--    exact (source, revision, version) under the note's lock (BSB08). The sha256 recompute stays.
-- 2. bsb_index_set_is_valid() is true only for a ready set numbered 0..n-1, n = the chunk count
--    recorded at finalize (bsb_note_index_state.chunk_count), every chunk the source's slice at
--    its offsets, every hash the sha256 of its text. Internal: no API role can execute it.
-- 3. Declare on a ready revision: a valid set is 'already_ready' whatever the caller's manifest,
--    and is never deleted. Only an invalid set is unserved, deleted and rebuilt ('repair').
--    A deliberate re-index (a chunker format change) would be a future, explicit, versioned
--    migration; nothing here supports it.
-- 4. bsb_index_candidates() also returns ready notes whose stored chunk count differs from the
--    recorded one (a cheap check). bsb_note_index_verify_ready() runs the full validity check over
--    ready notes, a page at a time, for the backfill's --verify mode (service_role only).
-- 5. A redeclare with the same token and a different manifest is refused (BSB09): a manifest is
--    fixed per token.
-- 6. The write guards on chunks and on the ready mark raise BSB04 (not eligible at this revision
--    and version), the code the attempt functions already use, instead of 23514. A 23514 is then
--    always a CHECK constraint on the row itself.
--
-- Offsets. The TypeScript chunker slices `okf.sourceText` in UTF-16 code units; SQL substr()
-- counts code points. bsb_utf16_units() inserts U+FFFF after every astral code point, so code
-- point positions in its result are exactly UTF-16 positions in the original. For a slice
-- [s, e) and a chunk text t, the check is:
--   e - s = length(units(t)),
--   s = 0 or the code point at position s of units(source) is not astral, and
--   substr(units(source), s + 1, e - s) = units(t).
-- Why that is exact: units() maps every code point to a block (an astral code point followed by
-- the marker, or one BMP code point), so units(source) is a sequence of blocks. The second
-- condition says s is a block boundary (only an astral code point is followed by a non-boundary).
-- Reading blocks from a boundary is deterministic, and units(t) is itself whole blocks of the
-- same form, so the equality means the blocks of source from s are the blocks of t, ending at a
-- boundary: source.slice(s, e) === t in JavaScript, with neither end inside a surrogate pair. A
-- U+FFFF already in the text does not break this: it is a BMP block of its own and is compared
-- like any other code point. Text equality is byte equality (deterministic collation), so a
-- composed and a decomposed accent differ.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. UTF-16 offsets in SQL
-- -----------------------------------------------------------------------------
CREATE FUNCTION public.bsb_utf16_units(p_text text)
RETURNS text
LANGUAGE sql
IMMUTABLE
STRICT
PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT regexp_replace(p_text, '([\U00010000-\U0010FFFF])', '\1' || chr(65535), 'g')
$$;

-- True when p_text is exactly the source's UTF-16 slice [p_start, p_end). p_units is
-- bsb_utf16_units() of the source text, computed once per caller.
CREATE FUNCTION public.bsb_chunk_is_source_slice(
  p_units text,
  p_start integer,
  p_end integer,
  p_text text
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(
    p_start >= 0
      AND p_end > p_start
      AND length(public.bsb_utf16_units(p_text)) = p_end - p_start
      AND (p_start = 0 OR ascii(substr(p_units, p_start, 1)) <= 65535)
      AND substr(p_units, p_start + 1, p_end - p_start) = public.bsb_utf16_units(p_text),
    false
  )
$$;

-- -----------------------------------------------------------------------------
-- 2. The integrity of a ready set, decided by the server
-- -----------------------------------------------------------------------------
CREATE FUNCTION public.bsb_index_set_is_valid(
  p_source_id uuid,
  p_revision bigint,
  p_version timestamptz
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_units text;
  v_count integer;
BEGIN
  SELECT public.bsb_utf16_units(s.okf->>'sourceText') INTO v_units
    FROM public.bsb_okf_sources s
   WHERE s.id = p_source_id AND s.content_revision = p_revision
     AND s.source_modified_at = p_version;
  IF v_units IS NULL THEN
    RETURN false;
  END IF;

  SELECT st.chunk_count INTO v_count
    FROM public.bsb_note_index_state st
   WHERE st.source_id = p_source_id AND st.status = 'ready'
     AND st.indexed_revision = p_revision AND st.indexed_version = p_version;
  IF v_count IS NULL OR v_count < 1 THEN
    RETURN false;
  END IF;

  -- (source, revision, chunk_index) is unique, so n rows with indexes 0 and n-1 are 0..n-1.
  RETURN coalesce((
    SELECT count(*) = v_count
       AND min(c.chunk_index) = 0
       AND max(c.chunk_index) = v_count - 1
       AND bool_and(
         c.source_version = p_version
         AND c.content_sha256 = encode(sha256(convert_to(c.chunk_text, 'UTF8')), 'hex')
         AND public.bsb_chunk_is_source_slice(v_units, c.start_offset, c.end_offset, c.chunk_text)
       )
      FROM public.bsb_note_chunks c
     WHERE c.source_id = p_source_id AND c.source_revision = p_revision
  ), false);
END;
$$;

-- -----------------------------------------------------------------------------
-- 3. Declare: a valid ready set is never displaced; a manifest is fixed per token
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.bsb_note_index_declare(
  p_source_id uuid,
  p_revision bigint,
  p_version timestamptz,
  p_attempt uuid,
  p_hashes text[]
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_att public.bsb_note_index_attempts%ROWTYPE;
  v_ready boolean;
  v_result text := 'declared';
BEGIN
  IF p_source_id IS NULL OR p_revision IS NULL OR p_version IS NULL OR p_attempt IS NULL
     OR p_hashes IS NULL OR array_ndims(p_hashes) IS DISTINCT FROM 1
     OR cardinality(p_hashes) NOT BETWEEN 1 AND 1000
     OR EXISTS (SELECT 1 FROM unnest(p_hashes) h WHERE h IS NULL OR h !~ '^[0-9a-f]{64}$') THEN
    RAISE EXCEPTION 'bsb_note_index_declare: invalid input'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  PERFORM public.bsb_note_index_lock_snapshot(p_source_id, p_revision, p_version);

  -- A manifest is fixed per token: the same token may only repeat the same declaration.
  SELECT * INTO v_att FROM public.bsb_note_index_attempts a WHERE a.source_id = p_source_id;
  IF FOUND AND v_att.attempt_id = p_attempt
     AND (v_att.revision <> p_revision OR v_att.version <> p_version
          OR v_att.hashes IS DISTINCT FROM p_hashes) THEN
    RAISE EXCEPTION 'bsb_note_index_declare: this attempt already declared another manifest'
      USING ERRCODE = 'BSB09';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.bsb_note_index_state st
    WHERE st.source_id = p_source_id AND st.status = 'ready' AND st.indexed_revision = p_revision
  ) INTO v_ready;

  IF v_ready THEN
    -- The server alone decides: the caller's manifest plays no part here.
    IF public.bsb_index_set_is_valid(p_source_id, p_revision, p_version) THEN
      RETURN 'already_ready';
    END IF;
    DELETE FROM public.bsb_note_chunks
     WHERE source_id = p_source_id AND source_revision = p_revision;
    UPDATE public.bsb_note_index_state
       SET status = 'stale', indexed_revision = NULL, indexed_version = NULL, ready_at = NULL,
           chunk_count = 0
     WHERE source_id = p_source_id;
    v_result := 'repair';
  ELSE
    -- Rows of older attempts for this revision (never served: the revision is not ready).
    DELETE FROM public.bsb_note_chunks
     WHERE source_id = p_source_id AND source_revision = p_revision
       AND attempt_id IS DISTINCT FROM p_attempt;
  END IF;

  INSERT INTO public.bsb_note_index_attempts AS a (
    source_id, attempt_id, revision, version, hashes, declared_at, finalized_at
  )
  VALUES (p_source_id, p_attempt, p_revision, p_version, p_hashes, clock_timestamp(), NULL)
  ON CONFLICT (source_id) DO UPDATE
    SET attempt_id = EXCLUDED.attempt_id,
        revision = EXCLUDED.revision,
        version = EXCLUDED.version,
        hashes = EXCLUDED.hashes,
        declared_at = EXCLUDED.declared_at,
        finalized_at = NULL;

  RETURN v_result;
END;
$$;

-- -----------------------------------------------------------------------------
-- 4. Stage: every chunk must be the source's slice at its offsets
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.bsb_note_index_stage(
  p_source_id uuid,
  p_revision bigint,
  p_version timestamptz,
  p_attempt uuid,
  p_chunks jsonb
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_att public.bsb_note_index_attempts%ROWTYPE;
  v_units text;
  v_n integer;
BEGIN
  IF p_source_id IS NULL OR p_revision IS NULL OR p_version IS NULL OR p_attempt IS NULL
     OR p_chunks IS NULL OR jsonb_typeof(p_chunks) <> 'array'
     OR jsonb_array_length(p_chunks) NOT BETWEEN 1 AND 32 THEN
    RAISE EXCEPTION 'bsb_note_index_stage: invalid input' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  PERFORM public.bsb_note_index_lock_snapshot(p_source_id, p_revision, p_version);

  SELECT * INTO v_att FROM public.bsb_note_index_attempts a WHERE a.source_id = p_source_id;
  IF NOT FOUND OR v_att.attempt_id <> p_attempt OR v_att.revision <> p_revision
     OR v_att.version <> p_version OR v_att.finalized_at IS NOT NULL THEN
    RAISE EXCEPTION 'bsb_note_index_stage: attempt superseded' USING ERRCODE = 'BSB06';
  END IF;

  -- Each chunk must be the manifest's: its index in range, and the hash of its text (computed
  -- here, sha256 over UTF-8 like the TypeScript chunker) equal to the declared one.
  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_chunks) AS e
    WHERE jsonb_typeof(e->'chunk_index') IS DISTINCT FROM 'number'
       OR jsonb_typeof(e->'chunk_text') IS DISTINCT FROM 'string'
       OR (e->>'chunk_index')::numeric NOT BETWEEN 0 AND cardinality(v_att.hashes) - 1
       OR (e->>'chunk_index')::numeric <> trunc((e->>'chunk_index')::numeric)
       OR encode(sha256(convert_to(e->>'chunk_text', 'UTF8')), 'hex')
            IS DISTINCT FROM v_att.hashes[(e->>'chunk_index')::integer + 1]
       OR (e->>'content_sha256') IS DISTINCT FROM v_att.hashes[(e->>'chunk_index')::integer + 1]
  ) THEN
    RAISE EXCEPTION 'bsb_note_index_stage: chunk does not match the declared manifest'
      USING ERRCODE = 'BSB07';
  END IF;

  -- Each chunk must be the note's own text at its offsets (UTF-16 units, like the chunker), read
  -- here under the lock for exactly this revision and version.
  SELECT public.bsb_utf16_units(s.okf->>'sourceText') INTO v_units
    FROM public.bsb_okf_sources s WHERE s.id = p_source_id;
  IF v_units IS NULL OR EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_chunks) AS e
    WHERE CASE
      WHEN jsonb_typeof(e->'start_offset') = 'number'
       AND jsonb_typeof(e->'end_offset') = 'number'
       AND (e->>'start_offset')::numeric BETWEEN 0 AND 2147483647
       AND (e->>'end_offset')::numeric BETWEEN 0 AND 2147483647
       AND (e->>'start_offset')::numeric = trunc((e->>'start_offset')::numeric)
       AND (e->>'end_offset')::numeric = trunc((e->>'end_offset')::numeric)
      THEN NOT public.bsb_chunk_is_source_slice(
        v_units, (e->>'start_offset')::integer, (e->>'end_offset')::integer, e->>'chunk_text'
      )
      ELSE true
    END
  ) THEN
    RAISE EXCEPTION 'bsb_note_index_stage: chunk is not the source text at its offsets'
      USING ERRCODE = 'BSB08';
  END IF;

  INSERT INTO public.bsb_note_chunks (
    source_id, source_revision, source_version, chunk_index, start_offset, end_offset,
    content_sha256, chunk_text, embedding, attempt_id
  )
  SELECT
    p_source_id, p_revision, p_version,
    (e->>'chunk_index')::integer,
    (e->>'start_offset')::integer,
    (e->>'end_offset')::integer,
    e->>'content_sha256',
    e->>'chunk_text',
    (e->'embedding')::text::vector,
    p_attempt
  FROM jsonb_array_elements(p_chunks) AS e
  ON CONFLICT (source_id, source_revision, chunk_index) DO UPDATE
    SET source_version = EXCLUDED.source_version,
        start_offset = EXCLUDED.start_offset,
        end_offset = EXCLUDED.end_offset,
        content_sha256 = EXCLUDED.content_sha256,
        chunk_text = EXCLUDED.chunk_text,
        embedding = EXCLUDED.embedding,
        attempt_id = EXCLUDED.attempt_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

-- -----------------------------------------------------------------------------
-- 5. Repair discovery
-- -----------------------------------------------------------------------------
-- The shared selector (reconcile and backfill): a ready note whose stored chunk count differs
-- from the recorded one is selected like a stale note. Same signature, so grants are unchanged.
CREATE OR REPLACE FUNCTION public.bsb_index_candidates(
  p_limit integer DEFAULT 200,
  p_source_ids uuid[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH eligible AS (
    SELECT s.id, s.content_revision, st.status, st.indexed_revision, st.last_attempt_at,
           st.chunk_count
    FROM public.bsb_okf_sources s
    LEFT JOIN public.bsb_note_index_state st ON st.source_id = s.id
    WHERE (p_source_ids IS NULL OR s.id = ANY (p_source_ids))
      AND public.bsb_okf_eligibility(
        s.tenant_key, s.decision, s.revoked_at, s.source_owner_email, s.classification,
        s.processor, s.acl_checked_at, s.retention_rule, s.retention_until, s.expires_at,
        clock_timestamp()
      )
  ),
  stale AS (
    SELECT e.id, e.last_attempt_at FROM eligible e
    WHERE NOT (
      e.status IS NOT DISTINCT FROM 'ready'
      AND e.indexed_revision = e.content_revision
      AND e.chunk_count = (
        SELECT count(*) FROM public.bsb_note_chunks c
        WHERE c.source_id = e.id AND c.source_revision = e.indexed_revision
      )
    )
  ),
  picked AS (
    SELECT id, last_attempt_at FROM stale
    ORDER BY last_attempt_at ASC NULLS FIRST, id
    LIMIT least(greatest(coalesce(p_limit, 200), 1), 1000)
  )
  SELECT jsonb_build_object(
    'eligible', (SELECT count(*) FROM eligible),
    'stale', (SELECT count(*) FROM stale),
    'ids', coalesce(
      (SELECT jsonb_agg(id ORDER BY last_attempt_at ASC NULLS FIRST, id) FROM picked),
      '[]'::jsonb
    )
  )
$$;

-- The full check over ready notes at their current revision, one page (by id) at a time.
-- Returns {checked, invalid: [ids], next}; `next` is null after the last page. Read-only and
-- lock-free: a note that changes meanwhile is re-checked under its lock by the repair's declare.
CREATE FUNCTION public.bsb_note_index_verify_ready(
  p_after uuid DEFAULT NULL,
  p_limit integer DEFAULT 25,
  p_source_ids uuid[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH page AS (
    SELECT s.id, s.content_revision, s.source_modified_at
    FROM public.bsb_okf_sources s
    JOIN public.bsb_note_index_state st ON st.source_id = s.id
    WHERE st.status = 'ready' AND st.indexed_revision = s.content_revision
      AND (p_after IS NULL OR s.id > p_after)
      AND (p_source_ids IS NULL OR s.id = ANY (p_source_ids))
      AND public.bsb_okf_eligibility(
        s.tenant_key, s.decision, s.revoked_at, s.source_owner_email, s.classification,
        s.processor, s.acl_checked_at, s.retention_rule, s.retention_until, s.expires_at,
        clock_timestamp()
      )
    ORDER BY s.id
    LIMIT least(greatest(coalesce(p_limit, 25), 1), 100)
  ),
  checked AS (
    SELECT id,
           public.bsb_index_set_is_valid(id, content_revision, source_modified_at) AS valid
    FROM page
  )
  SELECT jsonb_build_object(
    'checked', (SELECT count(*) FROM checked),
    'invalid', coalesce(
      (SELECT jsonb_agg(id ORDER BY id) FROM checked WHERE NOT valid), '[]'::jsonb
    ),
    'next', CASE
      WHEN (SELECT count(*) FROM page) = least(greatest(coalesce(p_limit, 25), 1), 100)
      THEN (SELECT to_jsonb(p.id) FROM page p ORDER BY p.id DESC LIMIT 1)
      ELSE 'null'::jsonb
    END
  )
$$;

-- -----------------------------------------------------------------------------
-- 6. Write guards: not eligible at this revision is BSB04, not 23514
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.bsb_note_chunks_guard()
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
      USING ERRCODE = 'BSB04';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.bsb_note_index_state_ready_guard()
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
      USING ERRCODE = 'BSB04';
  END IF;

  IF NEW.chunk_count < 1 OR NEW.chunk_count <> (
    SELECT count(*) FROM public.bsb_note_chunks c
    WHERE c.source_id = NEW.source_id AND c.source_revision = NEW.indexed_revision
  ) THEN
    RAISE EXCEPTION 'bsb_note_index_state: chunk_count does not match the stored chunks'
      USING ERRCODE = 'BSB01';
  END IF;
  RETURN NEW;
END;
$$;

-- -----------------------------------------------------------------------------
-- 7. Privileges
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.bsb_utf16_units(text)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.bsb_chunk_is_source_slice(text, integer, integer, text)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.bsb_index_set_is_valid(uuid, bigint, timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.bsb_note_index_verify_ready(uuid, integer, uuid[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bsb_note_index_verify_ready(uuid, integer, uuid[])
  TO service_role;
