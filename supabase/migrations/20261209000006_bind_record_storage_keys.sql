-- =============================================================================
-- Bind stored file keys to their own record
-- =============================================================================
-- Tables: intern_daily_logs (attachments), project_documentations (content),
--   documents (file_path), expense_entries (receipt_document_id)
-- Buckets: associate-daily-log-attachments, project-documentations,
--   employee-documents, expense-receipts
--
-- Why: these columns hold storage keys (or a reference to a row that holds one)
--   that the server signs, downloads or removes with the service role. A key
--   written with a user session must sit in the folder of the row's own record,
--   and a referenced document must belong to the same employee.
--
-- Approach per table:
--   * intern_daily_logs: log creation still inserts with the user session, so
--     writes stay allowed but every attachment element is checked by a trigger.
--     The intern draft self-update policy is dropped: draft edits go through
--     the API with the service role.
--   * project_documentations: every write goes through the API with the
--     service role, so direct INSERT/UPDATE is removed. Direct object writes,
--     reads and removals in the bucket are removed too (the API signs URLs).
--     A trigger also checks file keys if a session write is ever re-granted.
--   * documents: metadata creation still inserts with the user session, so the
--     key is checked by a trigger against the row's employee and type folder.
--   * expense_entries: a trigger requires that a referenced receipt document
--     belongs to the entry's employee and sits in that employee's receipt folder.
--
-- Triggers apply to user sessions (JWT role authenticated or anon) only. Service
--   role writes are made by server code, which builds keys from the authorised
--   record and re-checks every stored key before signing or removing it.
--   Existing rows are not rewritten; the triggers run on new writes only, and
--   an UPDATE that leaves the checked columns unchanged is not re-checked.
--
-- Rollback (only if a legitimate session-scoped writer breaks): drop the four
--   triggers and functions below and re-create the dropped policies from
--   20260317000001 and 20260602000002.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

-- -----------------------------------------------------------------------------
-- Shared check: one safe file name segment, as issued by the API.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_safe_storage_key_segment(p_segment text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT p_segment IS NOT NULL
    AND length(p_segment) BETWEEN 1 AND 1024
    AND p_segment ~ '^[A-Za-z0-9._-]+$'
    AND p_segment !~ '^\.+$';
$$;

CREATE OR REPLACE FUNCTION public.is_user_session_write()
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT coalesce(auth.role(), '') IN ('authenticated', 'anon');
$$;

-- -----------------------------------------------------------------------------
-- 1) intern_daily_logs.attachments
--    Each element: { filePath } that is a link (has a URL scheme) or
--    <internship_id>/<log uuid>/<file>.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enforce_intern_daily_log_attachment_keys()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  attachment jsonb;
  file_path text;
BEGIN
  IF NOT public.is_user_session_write() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
    AND NEW.attachments IS NOT DISTINCT FROM OLD.attachments
    AND NEW.internship_id IS NOT DISTINCT FROM OLD.internship_id THEN
    RETURN NEW;
  END IF;

  IF NEW.attachments IS NULL THEN
    RETURN NEW;
  END IF;

  IF jsonb_typeof(NEW.attachments) <> 'array' THEN
    RAISE EXCEPTION 'attachments must be a list' USING ERRCODE = '22023';
  END IF;

  FOR attachment IN SELECT value FROM jsonb_array_elements(NEW.attachments) LOOP
    IF jsonb_typeof(attachment) <> 'object'
      OR jsonb_typeof(attachment -> 'filePath') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'attachment is missing its file path' USING ERRCODE = '22023';
    END IF;

    file_path := attachment ->> 'filePath';

    -- A value with a URL scheme is a link, never a storage key (':' is not a
    -- valid key character), so it cannot address an object.
    CONTINUE WHEN file_path ~ '^[A-Za-z][A-Za-z0-9+.-]*:';

    IF split_part(file_path, '/', 1) <> NEW.internship_id::text
      OR split_part(file_path, '/', 2)
        !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      OR NOT public.is_safe_storage_key_segment(split_part(file_path, '/', 3))
      OR split_part(file_path, '/', 4) <> '' THEN
      RAISE EXCEPTION 'attachment file is not in this internship''s folder'
        USING ERRCODE = '42501';
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS enforce_intern_daily_log_attachment_keys ON public.intern_daily_logs;
CREATE TRIGGER enforce_intern_daily_log_attachment_keys
  BEFORE INSERT OR UPDATE OF attachments, internship_id ON public.intern_daily_logs
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_intern_daily_log_attachment_keys();

DROP POLICY IF EXISTS intern_daily_logs_self_update_draft_policy ON public.intern_daily_logs;

-- -----------------------------------------------------------------------------
-- 2) project_documentations.content (file rows): <project_id>/<submitted_by>/<file>
-- -----------------------------------------------------------------------------
DROP POLICY IF EXISTS project_documentations_insert_policy ON public.project_documentations;
DROP POLICY IF EXISTS project_documentations_update_policy ON public.project_documentations;

REVOKE INSERT, UPDATE ON public.project_documentations FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.enforce_project_documentation_file_key()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NOT public.is_user_session_write() OR NEW.documentation_type <> 'file' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
    AND NEW.content IS NOT DISTINCT FROM OLD.content
    AND NEW.project_id IS NOT DISTINCT FROM OLD.project_id
    AND NEW.submitted_by IS NOT DISTINCT FROM OLD.submitted_by
    AND NEW.documentation_type IS NOT DISTINCT FROM OLD.documentation_type THEN
    RETURN NEW;
  END IF;

  IF NEW.content IS NULL
    OR split_part(NEW.content, '/', 1) <> NEW.project_id::text
    OR split_part(NEW.content, '/', 2) <> NEW.submitted_by::text
    OR NOT public.is_safe_storage_key_segment(split_part(NEW.content, '/', 3))
    OR split_part(NEW.content, '/', 4) <> '' THEN
    RAISE EXCEPTION 'documentation file is not in this project''s folder'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS enforce_project_documentation_file_key ON public.project_documentations;
CREATE TRIGGER enforce_project_documentation_file_key
  BEFORE INSERT OR UPDATE ON public.project_documentations
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_project_documentation_file_key();

DROP POLICY IF EXISTS project_documentations_storage_insert ON storage.objects;
DROP POLICY IF EXISTS project_documentations_storage_select ON storage.objects;
DROP POLICY IF EXISTS project_documentations_storage_delete ON storage.objects;

-- -----------------------------------------------------------------------------
-- 3) documents.file_path: <employee_id>/<document type>/<file>
--    New rows must use their own type folder; an update may keep a file in any
--    known type folder of the same employee (the type can change after upload).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enforce_document_file_key()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  folder text;
BEGIN
  IF NOT public.is_user_session_write() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
    AND NEW.file_path IS NOT DISTINCT FROM OLD.file_path
    AND NEW.employee_id IS NOT DISTINCT FROM OLD.employee_id THEN
    RETURN NEW;
  END IF;

  folder := split_part(coalesce(NEW.file_path, ''), '/', 2);

  IF NEW.file_path IS NULL
    OR NEW.employee_id IS NULL
    OR split_part(NEW.file_path, '/', 1) <> NEW.employee_id::text
    OR NOT public.is_safe_storage_key_segment(split_part(NEW.file_path, '/', 3))
    OR split_part(NEW.file_path, '/', 4) <> ''
    OR (TG_OP = 'INSERT' AND folder <> NEW.document_type::text)
    OR NOT (folder = ANY (enum_range(NULL::public.document_type)::text[])) THEN
    RAISE EXCEPTION 'document file is not in this employee''s folder'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS enforce_document_file_key ON public.documents;
CREATE TRIGGER enforce_document_file_key
  BEFORE INSERT OR UPDATE OF file_path, employee_id ON public.documents
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_document_file_key();

-- -----------------------------------------------------------------------------
-- 4) expense_entries.receipt_document_id: the document must belong to the
--    entry's employee and sit in <employee_id>/other/<file>.
--    SECURITY DEFINER so the check sees the document regardless of the caller's
--    read access; it returns only a yes/no.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enforce_expense_receipt_document_owner()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.is_user_session_write() OR NEW.receipt_document_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
    AND NEW.receipt_document_id IS NOT DISTINCT FROM OLD.receipt_document_id
    AND NEW.employee_id IS NOT DISTINCT FROM OLD.employee_id THEN
    RETURN NEW;
  END IF;

  IF NEW.employee_id IS NULL OR NOT EXISTS (
    SELECT 1
    FROM public.documents d
    WHERE d.id = NEW.receipt_document_id
      AND d.deleted_at IS NULL
      AND d.employee_id = NEW.employee_id
      AND split_part(d.file_path, '/', 1) = NEW.employee_id::text
      AND split_part(d.file_path, '/', 2) = 'other'
      AND public.is_safe_storage_key_segment(split_part(d.file_path, '/', 3))
      AND split_part(d.file_path, '/', 4) = ''
  ) THEN
    RAISE EXCEPTION 'receipt document does not belong to this expense''s employee'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_expense_receipt_document_owner() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS enforce_expense_receipt_document_owner ON public.expense_entries;
CREATE TRIGGER enforce_expense_receipt_document_owner
  BEFORE INSERT OR UPDATE OF receipt_document_id, employee_id ON public.expense_entries
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_expense_receipt_document_owner();
