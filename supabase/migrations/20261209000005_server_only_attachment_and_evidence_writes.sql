-- =============================================================================
-- Route attachment and evidence writes through the API only
-- =============================================================================
-- Tables: pa_task_attachments, kpi_evidence, okr_target_evidence
-- Buckets: pa-task-attachments, kpi-evidence, okr-target-evidence
--
-- Why: these rows hold storage keys that the server signs and removes with the
--   service role. Keys and parent ids are now written only by the API routes
--   (service role), which generate the key from the authorised record. Direct
--   client writes to the rows and to the bucket objects are no longer needed.
--
-- Impact research: every insert, update and storage upload/remove for these
--   tables and buckets in apps/web goes through the admin client in the API
--   routes; no browser code writes them with a user session. SELECT policies
--   and row DELETE policies are unchanged.
--
-- Rollback (only if a legitimate session-scoped writer breaks): re-create the
--   dropped policies from 20260322000002, 20260421000001, 20260813000004 and
--   20260813000005, adding WITH CHECK clauses that mirror their USING clauses.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

-- 1) Rows: no direct client INSERT or UPDATE
DROP POLICY IF EXISTS pa_task_attachments_insert_policy ON public.pa_task_attachments;

DROP POLICY IF EXISTS kpi_evidence_insert_policy ON public.kpi_evidence;
DROP POLICY IF EXISTS kpi_evidence_update_policy ON public.kpi_evidence;

DROP POLICY IF EXISTS okr_target_evidence_insert_policy ON public.okr_target_evidence;
DROP POLICY IF EXISTS okr_target_evidence_update_policy ON public.okr_target_evidence;

REVOKE INSERT, UPDATE ON public.pa_task_attachments FROM anon, authenticated;
REVOKE INSERT, UPDATE ON public.kpi_evidence FROM anon, authenticated;
REVOKE INSERT, UPDATE ON public.okr_target_evidence FROM anon, authenticated;

-- 2) Objects: uploads and removals in these buckets are server-only.
--    Read policies stay as they are.
DROP POLICY IF EXISTS pa_task_attachments_storage_insert_policy ON storage.objects;
DROP POLICY IF EXISTS pa_task_attachments_storage_delete_policy ON storage.objects;

DROP POLICY IF EXISTS kpi_evidence_storage_insert ON storage.objects;
DROP POLICY IF EXISTS kpi_evidence_storage_delete ON storage.objects;

DROP POLICY IF EXISTS okr_target_evidence_storage_insert ON storage.objects;
DROP POLICY IF EXISTS okr_target_evidence_storage_delete ON storage.objects;
