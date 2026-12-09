-- =============================================================================
-- Server-only access to the project-documentations storage bucket
-- =============================================================================
-- The bucket's storage.objects policies from 20260602000002 were scoped only by
-- bucket_id for the authenticated role. The only app user of the bucket,
-- apps/web/src/app/api/projects/[id]/documentation/route.ts, uses the
-- service-role client for every upload, signed URL and remove, and authorizes
-- the project first. Client roles get no direct storage access.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS project_documentations_storage_insert ON storage.objects;
DROP POLICY IF EXISTS project_documentations_storage_select ON storage.objects;
DROP POLICY IF EXISTS project_documentations_storage_delete ON storage.objects;
