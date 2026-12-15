-- =============================================================================
-- Knowledge sources: version history for system writes, and content-free audit rows
-- =============================================================================
-- 1. Version history. snapshot_knowledge_source_version() (20260227000011) records the
--    previous title/content in knowledge_source_versions before an UPDATE changes them,
--    with changed_by = COALESCE(auth.uid(), NEW.created_by, OLD.created_by), and changed_by
--    was NOT NULL. Service-role writers have no auth.uid(), and the Google Drive doc sync
--    creates its sources with no created_by, so every re-sync of a changed Doc failed with
--    23502 (not_null_violation). changed_by is now nullable and the snapshot is always taken;
--    NULL means a system write with no attributable user.
--
-- 2. Audit rows. knowledge_sources used the generic handle_audit_log(), which copies the
--    whole OLD/NEW rows, including the document title and full text, into
--    audit_logs.old_values/new_values on every insert, sync and edit. The table now has its
--    own trigger function that writes the same audit row with `title` and `content` removed
--    (and `content_redacted: true` so readers know why). The generic function is unchanged
--    for every other table.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.knowledge_source_versions ALTER COLUMN changed_by DROP NOT NULL;

COMMENT ON COLUMN public.knowledge_source_versions.changed_by IS
  'User who made the change; NULL for system writes with no signed-in user (for example the Google Drive sync).';

CREATE OR REPLACE FUNCTION public.snapshot_knowledge_source_version()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.content IS DISTINCT FROM NEW.content
     OR OLD.title IS DISTINCT FROM NEW.title THEN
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

COMMENT ON FUNCTION public.snapshot_knowledge_source_version() IS
  'Snapshots the previous title/content before an edit. changed_by is NULL for system writes with no user.';

-- Same audit row as handle_audit_log(), without the document title and text.
CREATE OR REPLACE FUNCTION public.handle_knowledge_source_audit_log()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  old_data jsonb;
  new_data jsonb;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    old_data := (to_jsonb(OLD) - 'title' - 'content') || jsonb_build_object('content_redacted', true);
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    new_data := (to_jsonb(NEW) - 'title' - 'content') || jsonb_build_object('content_redacted', true);
  END IF;

  INSERT INTO public.audit_logs (
    table_name,
    record_id,
    operation,
    old_values,
    new_values,
    performed_by
  ) VALUES (
    TG_TABLE_NAME,
    (COALESCE(new_data, old_data) ->> 'id')::uuid,
    TG_OP,
    old_data,
    new_data,
    auth.uid()
  );

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.handle_knowledge_source_audit_log() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trigger_knowledge_sources_audit ON public.knowledge_sources;
CREATE TRIGGER trigger_knowledge_sources_audit
  AFTER INSERT OR DELETE OR UPDATE ON public.knowledge_sources
  FOR EACH ROW EXECUTE FUNCTION public.handle_knowledge_source_audit_log();
