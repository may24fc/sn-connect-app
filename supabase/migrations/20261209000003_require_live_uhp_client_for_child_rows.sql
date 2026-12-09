-- UHP Outreach Tracker: never attach a note, activity or screenshot to an archived client.
--
-- Clients are archived by setting deleted_at, so the foreign key alone still accepts children.
-- The FOR SHARE lock waits behind an undo or archive holding FOR UPDATE; under READ COMMITTED
-- it then re-checks the updated row, so an insert queued behind the archive fails. In the
-- other order, a child that commits first is seen by undo's under-lock check, which keeps the
-- client. All current writers are API routes that check the client first, so this only fires
-- inside that race.

CREATE OR REPLACE FUNCTION public.uhp_require_live_client()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  -- uhp_client_activities.client_id is nullable; with no client there is nothing to archive.
  IF NEW.client_id IS NULL THEN
    RETURN NEW;
  END IF;

  PERFORM 1
  FROM public.uhp_clients
  WHERE id = NEW.client_id AND deleted_at IS NULL
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'UHP client is not active' USING ERRCODE = 'P0002';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS uhp_require_live_client ON public.uhp_client_activities;
CREATE TRIGGER uhp_require_live_client
  BEFORE INSERT ON public.uhp_client_activities
  FOR EACH ROW EXECUTE FUNCTION public.uhp_require_live_client();

DROP TRIGGER IF EXISTS uhp_require_live_client ON public.uhp_client_notes;
CREATE TRIGGER uhp_require_live_client
  BEFORE INSERT ON public.uhp_client_notes
  FOR EACH ROW EXECUTE FUNCTION public.uhp_require_live_client();

DROP TRIGGER IF EXISTS uhp_require_live_client ON public.uhp_client_attachments;
CREATE TRIGGER uhp_require_live_client
  BEFORE INSERT ON public.uhp_client_attachments
  FOR EACH ROW EXECUTE FUNCTION public.uhp_require_live_client();

-- Same as 20261209000002, except the batch's clients are locked in id order, so two
-- concurrent undos of overlapping rows cannot deadlock.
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
  SELECT coalesce(array_agg(locked.id), '{}')
  INTO v_locked
  FROM (
    SELECT c.id
    FROM uhp_clients c
    WHERE c.import_batch_id = p_batch_id
      AND c.deleted_at IS NULL
      AND (p_is_admin OR c.created_by = p_actor_id)
    ORDER BY c.id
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

-- CREATE OR REPLACE keeps the existing grants; restate them so this file stands on its own.
REVOKE ALL ON FUNCTION public.uhp_undo_client_import(uuid, uuid, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.uhp_undo_client_import(uuid, uuid, boolean) TO service_role;
