-- =============================================================================
-- Google Drive knowledge sync: stage new chunks outside the serving table, fence revocation
-- =============================================================================
-- Before: the Drive sync updated the source, deleted its chunks, inserted the new chunks in
-- batches and then marked it ready, each committed on its own. A failure between those writes
-- left a source with no chunks, or with part of the new set served.
--
-- Staging: the worker writes the new chunks in batches to knowledge_embeddings_staging, a
-- service-role-only table with no vector index that no search, RLS policy or route reads. Every
-- row carries the run id of the sync that wrote it. publish_knowledge_staging() then, in one
-- transaction, locks the source and that run's staged rows, checks the fence, replaces the
-- source's rows in knowledge_embeddings with exactly that run (raising, and so rolling back the
-- delete, if the copied row count is not the expected one), deletes that run's staging rows and
-- stores the revision as 'ready'. A failure before publish leaves the served index untouched.
-- discard_knowledge_staging() removes only the caller's own run and runs abandoned for over an
-- hour, so a cleanup never removes rows another run is about to publish. Search functions,
-- knowledge_embeddings and its policies are unchanged.
--
-- Fencing: knowledge_sources.drive_sync_fence counts revocations. Before exporting the Doc, the
-- worker and the CLI call ensure_drive_knowledge_source(), which returns the source and its
-- fence, creating an inactive, empty placeholder ('drive_pending', status 'pending', no content
-- and no chunks) on the first sync, so a revocation always has a row to bump. Publish refuses
-- ('fenced') once the fence has moved, so a run that started before Google access was revoked
-- cannot reactivate the source. drive_inactive_reason records why
-- the pipeline switched a source off ('drive_pending' before its first publish,
-- 'drive_revoked' after a revocation); publish turns a source on only in those two cases, so
-- a source an admin switched off stays off. A source switched on by anyone clears the reason.
-- =============================================================================

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = public, extensions;

ALTER TABLE public.knowledge_sources
  ADD COLUMN drive_sync_fence integer NOT NULL DEFAULT 0 CHECK (drive_sync_fence >= 0),
  ADD COLUMN drive_inactive_reason text
    CHECK (drive_inactive_reason IS NULL OR drive_inactive_reason IN ('drive_pending', 'drive_revoked'));

COMMENT ON COLUMN public.knowledge_sources.drive_sync_fence IS
  'Google Drive sync: incremented on each access revocation; a sync that read an older value cannot publish.';
COMMENT ON COLUMN public.knowledge_sources.drive_inactive_reason IS
  'Google Drive sync: why the pipeline switched this source off (drive_pending, drive_revoked). NULL when an admin did, or when active.';

-- Switching a source on, by any path, ends the pipeline's reason for having it off: an admin
-- who later switches it off again is not overridden by a Drive publish.
CREATE FUNCTION public.clear_knowledge_source_drive_inactive_reason()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.is_active AND NEW.drive_inactive_reason IS NOT NULL THEN
    NEW.drive_inactive_reason := NULL;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.clear_knowledge_source_drive_inactive_reason() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER knowledge_sources_clear_drive_inactive_reason
  BEFORE INSERT OR UPDATE OF is_active, drive_inactive_reason ON public.knowledge_sources
  FOR EACH ROW EXECUTE FUNCTION public.clear_knowledge_source_drive_inactive_reason();

CREATE TABLE public.knowledge_embeddings_staging (
  source_id uuid NOT NULL REFERENCES public.knowledge_sources (id) ON DELETE CASCADE,
  run_id uuid NOT NULL,
  chunk_index integer NOT NULL CHECK (chunk_index >= 0),
  chunk_text text NOT NULL,
  embedding vector(1536) NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, run_id, chunk_index)
);

COMMENT ON TABLE public.knowledge_embeddings_staging IS
  'Service-role only. Chunks of a Drive sync run waiting for publish_knowledge_staging(); never searched.';

ALTER TABLE public.knowledge_embeddings_staging ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.knowledge_embeddings_staging FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.knowledge_embeddings_staging FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON TABLE public.knowledge_embeddings_staging TO service_role;

-- Removes the caller's own run, and runs of this source abandoned for over an hour (a sync step
-- finishes well within that). Never a live run of another caller.
CREATE FUNCTION public.discard_knowledge_staging(p_source_id uuid, p_run_id uuid)
RETURNS integer
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted integer;
BEGIN
  IF p_source_id IS NULL OR p_run_id IS NULL THEN
    RAISE EXCEPTION 'invalid discard arguments' USING ERRCODE = '22023';
  END IF;
  DELETE FROM public.knowledge_embeddings_staging
   WHERE source_id = p_source_id
     AND (run_id = p_run_id OR created_at < now() - interval '1 hour');
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

-- Replaces a Drive source's served chunks with a fully staged run, in one transaction.
-- Returns 'published', or a refusal:
--   'missing'        no live source with this id and Drive file id;
--   'fenced'         access was revoked after the run read p_expected_fence;
--   'superseded'     a newer revision is already published;
--   'count_mismatch' the staged run is not exactly p_expected_chunks rows.
-- The staged rows of the run are locked before they are counted, so a concurrent discard waits
-- for this transaction (or, if it ran first, the count sees the loss). The copy's own row count
-- is checked as well; a difference raises, rolling back the delete of the served rows.
CREATE FUNCTION public.publish_knowledge_staging(
  p_source_id uuid,
  p_run_id uuid,
  p_expected_fence integer,
  p_expected_chunks integer,
  p_title text,
  p_content text,
  p_drive_file_id text,
  p_modified_time timestamptz,
  p_synced_at timestamptz
)
RETURNS text
LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_source public.knowledge_sources%ROWTYPE;
  v_stored_modified timestamptz;
  v_count integer;
  v_inserted integer;
BEGIN
  IF p_run_id IS NULL OR p_expected_fence IS NULL OR p_expected_chunks IS NULL
     OR p_expected_chunks < 0 OR p_drive_file_id IS NULL THEN
    RAISE EXCEPTION 'invalid publish arguments' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_source
    FROM public.knowledge_sources
   WHERE id = p_source_id
     AND deleted_at IS NULL
     AND metadata ->> 'google_drive_file_id' = p_drive_file_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'missing';
  END IF;
  IF v_source.drive_sync_fence <> p_expected_fence THEN
    RETURN 'fenced';
  END IF;

  v_stored_modified := CASE
    WHEN v_source.metadata ->> 'google_drive_modified_time' ~ '^\d{4}-\d{2}-\d{2}T'
    THEN (v_source.metadata ->> 'google_drive_modified_time')::timestamptz
  END;
  IF v_source.processing_status = 'ready'
     AND v_stored_modified IS NOT NULL
     AND v_stored_modified > p_modified_time THEN
    RETURN 'superseded';
  END IF;

  SELECT count(*) INTO v_count
    FROM (
      SELECT 1
        FROM public.knowledge_embeddings_staging
       WHERE source_id = p_source_id AND run_id = p_run_id
         FOR UPDATE
    ) AS staged;
  IF v_count <> p_expected_chunks THEN
    RETURN 'count_mismatch';
  END IF;

  DELETE FROM public.knowledge_embeddings WHERE source_id = p_source_id;

  INSERT INTO public.knowledge_embeddings (source_id, chunk_index, chunk_text, embedding, metadata)
  SELECT source_id, chunk_index, chunk_text, embedding, metadata
    FROM public.knowledge_embeddings_staging
   WHERE source_id = p_source_id AND run_id = p_run_id
   ORDER BY chunk_index;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted <> p_expected_chunks THEN
    RAISE EXCEPTION 'staged run changed during publish' USING ERRCODE = 'P0001';
  END IF;

  DELETE FROM public.knowledge_embeddings_staging
   WHERE source_id = p_source_id AND run_id = p_run_id;

  UPDATE public.knowledge_sources
     SET title = p_title,
         content = p_content,
         processing_status = 'ready',
         -- Only a first publish or access restored after a revocation turns the source on.
         -- (COALESCE: a NULL reason must leave is_active false, not NULL.)
         is_active = v_source.is_active
           OR COALESCE(v_source.drive_inactive_reason IN ('drive_pending', 'drive_revoked'), false),
         metadata = COALESCE(v_source.metadata, '{}'::jsonb)
           || jsonb_build_object(
                'google_drive_file_id', p_drive_file_id,
                'google_drive_modified_time',
                  to_char(p_modified_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                'google_drive_synced_at',
                  to_char(p_synced_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              )
   WHERE id = p_source_id;

  RETURN 'published';
END;
$$;

-- Google says the service account can no longer read the Doc: move the fence so in-flight runs
-- cannot publish, and take the source out of search. Only a source that was on is marked
-- 'drive_revoked'; one an admin switched off keeps a NULL reason and stays off.
CREATE FUNCTION public.revoke_drive_knowledge_source(p_drive_file_id text)
RETURNS integer
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_updated integer;
BEGIN
  UPDATE public.knowledge_sources
     SET drive_sync_fence = drive_sync_fence + 1,
         drive_inactive_reason = CASE WHEN is_active THEN 'drive_revoked' ELSE drive_inactive_reason END,
         is_active = false
   WHERE metadata ->> 'google_drive_file_id' = p_drive_file_id
     AND deleted_at IS NULL;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated;
END;
$$;

-- The Drive source for a file, created as an empty, inactive placeholder if there is none, with
-- its revocation fence. Read before the Doc is exported. A transaction-level advisory lock per
-- file serialises concurrent first syncs (worker and CLI), so only one placeholder is created.
CREATE FUNCTION public.ensure_drive_knowledge_source(p_drive_file_id text)
RETURNS TABLE (source_id uuid, fence integer)
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_drive_file_id IS NULL OR p_drive_file_id !~ '^[A-Za-z0-9_-]{10,128}$' THEN
    RAISE EXCEPTION 'invalid Drive file id' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('drive_knowledge_source:' || p_drive_file_id, 0));

  RETURN QUERY
    SELECT ks.id, ks.drive_sync_fence
      FROM public.knowledge_sources ks
     WHERE ks.metadata ->> 'google_drive_file_id' = p_drive_file_id
       AND ks.deleted_at IS NULL
     ORDER BY ks.created_at
     LIMIT 1;
  IF FOUND THEN
    RETURN;
  END IF;

  RETURN QUERY
    INSERT INTO public.knowledge_sources (
      title, source_type, url, content, is_active, drive_inactive_reason,
      processing_status, access_level, metadata
    ) VALUES (
      'Google Doc',
      'url',
      'https://docs.google.com/document/d/' || p_drive_file_id,
      NULL,
      false,
      'drive_pending',
      'pending',
      'all',
      jsonb_build_object('google_drive_file_id', p_drive_file_id)
    )
    RETURNING id, drive_sync_fence;
END;
$$;

-- Version history (as in 20261215200000), except that a placeholder's first publish is not
-- snapshotted: the placeholder has no content and nothing to restore.
CREATE OR REPLACE FUNCTION public.snapshot_knowledge_source_version()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF (OLD.content IS DISTINCT FROM NEW.content OR OLD.title IS DISTINCT FROM NEW.title)
     -- IS NOT DISTINCT FROM: a NULL reason must not make this NULL and skip ordinary sources.
     AND NOT (OLD.drive_inactive_reason IS NOT DISTINCT FROM 'drive_pending'
              AND OLD.content IS NULL) THEN
    INSERT INTO public.knowledge_source_versions (
      source_id,
      version_number,
      title,
      content,
      changed_by,
      change_summary,
      metadata
    ) VALUES (
      OLD.id,
      COALESCE(OLD.current_version, 1),
      OLD.title,
      COALESCE(OLD.content, ''),
      COALESCE(auth.uid(), NEW.created_by, OLD.created_by),
      NULL,
      jsonb_build_object(
        'source_type', OLD.source_type,
        'is_active', OLD.is_active,
        'snapshot_at', now()
      )
    );

    NEW.current_version := COALESCE(OLD.current_version, 1) + 1;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_drive_knowledge_source(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_drive_knowledge_source(text) TO service_role;
REVOKE ALL ON FUNCTION public.discard_knowledge_staging(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.publish_knowledge_staging(uuid, uuid, integer, integer, text, text, text, timestamptz, timestamptz)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.revoke_drive_knowledge_source(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.discard_knowledge_staging(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.publish_knowledge_staging(uuid, uuid, integer, integer, text, text, text, timestamptz, timestamptz)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.revoke_drive_knowledge_source(text) TO service_role;
