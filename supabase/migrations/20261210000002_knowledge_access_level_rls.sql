-- =============================================================================
-- Enforce knowledge source access_level in RLS
-- =============================================================================
-- access_level 'admin' sources are for the admin and super_admin roles. The
-- authenticated SELECT policies on knowledge_sources and knowledge_embeddings
-- did not check access_level, and the ai-knowledge bucket SELECT policy was
-- scoped only by bucket_id.
--
-- Non-admin roles now read only active, non-deleted 'all' sources and their
-- chunks. Admin and super_admin keep full read access through the unchanged
-- *_select_admin_all_policy policies (user_has_any_role), which combine with
-- these permissive policies by OR.
--
-- The app writes and removes ai-knowledge objects only from the upload route,
-- through the service-role client, and processes the uploaded bytes directly;
-- no user-session code reads the bucket. Client roles get no direct read
-- access to its objects. The admin insert and delete policies are kept.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS knowledge_sources_select_authenticated_policy ON public.knowledge_sources;
CREATE POLICY knowledge_sources_select_authenticated_policy
  ON public.knowledge_sources
  FOR SELECT
  TO authenticated
  USING (
    deleted_at IS NULL
    AND is_active = true
    AND access_level = 'all'
  );

DROP POLICY IF EXISTS knowledge_embeddings_select_authenticated_policy ON public.knowledge_embeddings;
CREATE POLICY knowledge_embeddings_select_authenticated_policy
  ON public.knowledge_embeddings
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.knowledge_sources ks
      WHERE ks.id = source_id
        AND ks.is_active = true
        AND ks.deleted_at IS NULL
        AND ks.access_level = 'all'
    )
  );

DROP POLICY IF EXISTS "ai_knowledge_authenticated_select" ON storage.objects;
