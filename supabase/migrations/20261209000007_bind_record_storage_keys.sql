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
--     The intern self-write policies (draft self-update, and the older own-row
--     FOR ALL policy) are dropped: draft edits go through the API with the
--     service role; own reads and inserts stay covered by the select and
--     insert policies.
--   * project_documentations: every write goes through the API with the
--     service role, so direct INSERT/UPDATE is removed. (Bucket object
--     policies are handled by 20261209000006.) A trigger also checks file
--     keys if a session write is ever re-granted.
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
--   20260218100001, 20260317000001 and 20260602000002.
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

-- Whole-key check, same rule as isRecordStorageKey in the app: the key splits on
-- '/' into exactly the prefix segments followed by one safe file segment. Empty
-- segments (from '//' or a trailing '/') never match.
CREATE OR REPLACE FUNCTION public.is_record_storage_key(p_key text, p_prefix text[])
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT coalesce(
    p_key IS NOT NULL
      AND cardinality(p_prefix) > 0
      AND cardinality(string_to_array(p_key, '/')) = cardinality(p_prefix) + 1
      AND (string_to_array(p_key, '/'))[1:cardinality(p_prefix)] = p_prefix
      AND NOT EXISTS (
        SELECT 1 FROM unnest(p_prefix) AS segment
        WHERE NOT public.is_safe_storage_key_segment(segment)
      )
      AND public.is_safe_storage_key_segment(
        (string_to_array(p_key, '/'))[cardinality(p_prefix) + 1]
      ),
    false
  );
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
--    Each element: { filePath } that is an http(s) link or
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
  log_folder text;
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

    -- An http(s) link is never a storage key (':' is not a valid key character).
    CONTINUE WHEN file_path ~* '^https?://';

    log_folder := split_part(file_path, '/', 2);

    IF log_folder
        !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      OR NOT public.is_record_storage_key(
        file_path, ARRAY[NEW.internship_id::text, log_folder]
      ) THEN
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
DROP POLICY IF EXISTS intern_daily_logs_own_policy ON public.intern_daily_logs;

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

  IF NOT public.is_record_storage_key(
    NEW.content, ARRAY[NEW.project_id::text, NEW.submitted_by::text]
  ) THEN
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

  IF NEW.employee_id IS NULL
    OR NOT public.is_record_storage_key(NEW.file_path, ARRAY[NEW.employee_id::text, folder])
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
      AND public.is_record_storage_key(d.file_path, ARRAY[NEW.employee_id::text, 'other'])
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
