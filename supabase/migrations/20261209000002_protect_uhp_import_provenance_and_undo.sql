-- UHP Outreach Tracker bulk import, round-1 hardening.
--
-- 1. Import provenance (import_batch_id, import_source, import_row_key) and created_by decide
--    who may undo an import. Only the service role (the API) and migrations may set them; a
--    direct PostgREST call with a user JWT cannot forge or move them.
-- 2. Undo runs in one transaction that locks the batch's clients and re-checks "untouched"
--    under the lock, so a note, activity or screenshot added concurrently is never lost.

CREATE OR REPLACE FUNCTION public.protect_uhp_client_import_provenance()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF auth.role() IS DISTINCT FROM 'authenticated' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.import_batch_id IS NOT NULL
      OR NEW.import_source IS NOT NULL
      OR NEW.import_row_key IS NOT NULL THEN
      RAISE EXCEPTION 'Not allowed' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.import_batch_id IS DISTINCT FROM OLD.import_batch_id
    OR NEW.import_source IS DISTINCT FROM OLD.import_source
    OR NEW.import_row_key IS DISTINCT FROM OLD.import_row_key
    OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'Not allowed' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS protect_uhp_client_import_provenance ON public.uhp_clients;
CREATE TRIGGER protect_uhp_client_import_provenance
  BEFORE INSERT OR UPDATE ON public.uhp_clients
  FOR EACH ROW EXECUTE FUNCTION public.protect_uhp_client_import_provenance();

-- Returns { deleted, kept, attachments: [{ id, storage_path }] }. The caller removes the
-- returned storage objects after the transaction commits.
CREATE OR REPLACE FUNCTION public.uhp_undo_client_import(
  p_batch_id uuid,
  p_actor_id uuid,
  p_is_admin boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_now timestamptz := now();
  v_locked uuid[];
  v_untouched uuid[];
  v_deleted integer := 0;
  v_attachments jsonb;
BEGIN
  -- FOR UPDATE conflicts with the KEY SHARE lock that note, activity and attachment inserts
  -- take on their client row, so nothing can be attached while this runs.
  SELECT coalesce(array_agg(locked.id), '{}')
  INTO v_locked
  FROM (
    SELECT c.id
    FROM uhp_clients c
    WHERE c.import_batch_id = p_batch_id
      AND c.deleted_at IS NULL
      AND (p_is_admin OR c.created_by = p_actor_id)
    FOR UPDATE
  ) AS locked;

  SELECT coalesce(array_agg(c.id), '{}')
  INTO v_untouched
  FROM uhp_clients c
  WHERE c.id = ANY (v_locked)
    AND c.created_by IS NOT NULL
    AND abs(extract(epoch FROM (c.updated_at - c.created_at))) <= 1
    AND NOT EXISTS (
      SELECT 1 FROM uhp_client_notes n
      WHERE n.client_id = c.id AND n.deleted_at IS NULL
    )
    AND NOT EXISTS (
      SELECT 1 FROM uhp_client_activities a
      WHERE a.client_id = c.id
        AND a.deleted_at IS NULL
        AND NOT (a.title = 'Initial outreach' AND a.created_by IS NOT DISTINCT FROM c.created_by)
    )
    AND NOT EXISTS (
      SELECT 1 FROM uhp_client_attachments t
      WHERE t.client_id = c.id
        AND t.deleted_at IS NULL
        AND t.created_by IS DISTINCT FROM c.created_by
    );

  IF cardinality(v_untouched) > 0 THEN
    UPDATE uhp_clients
    SET deleted_at = v_now, updated_by = p_actor_id
    WHERE id = ANY (v_untouched) AND deleted_at IS NULL;
    GET DIAGNOSTICS v_deleted = ROW_COUNT;

    UPDATE uhp_client_activities
    SET deleted_at = v_now, updated_by = p_actor_id
    WHERE client_id = ANY (v_untouched)
      AND title = 'Initial outreach'
      AND deleted_at IS NULL;
  END IF;

  WITH removed AS (
    UPDATE uhp_client_attachments
    SET deleted_at = v_now
    WHERE client_id = ANY (v_untouched) AND deleted_at IS NULL
    RETURNING id, storage_path
  )
  SELECT coalesce(
    jsonb_agg(jsonb_build_object('id', removed.id, 'storage_path', removed.storage_path)),
    '[]'::jsonb
  )
  INTO v_attachments
  FROM removed;

  RETURN jsonb_build_object(
    'deleted', v_deleted,
    'kept', cardinality(v_locked) - v_deleted,
    'attachments', v_attachments
  );
END;
$$;

REVOKE ALL ON FUNCTION public.uhp_undo_client_import(uuid, uuid, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.uhp_undo_client_import(uuid, uuid, boolean) TO service_role;

COMMENT ON FUNCTION public.uhp_undo_client_import(uuid, uuid, boolean) IS
  'Service role only. Soft-deletes the untouched clients a UHP bulk import created, with their '
  'Initial outreach activities and screenshots, under a row lock. Returns deleted, kept and '
  'the removed attachments.';
