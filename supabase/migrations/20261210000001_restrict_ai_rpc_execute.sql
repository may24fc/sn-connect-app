-- The knowledge-retrieval and answer-cache functions run as SECURITY DEFINER, so
-- they bypass row-level security. Only the server calls them, through the service
-- role. Remove the default EXECUTE grants that let browser roles call them, and
-- pin their search_path.

SET LOCAL lock_timeout = '5s';

-- The original three-argument overload has no access filter and is unreachable through
-- the API (its call is ambiguous with the four-argument version); the app never uses it.
DROP FUNCTION IF EXISTS public.match_knowledge_embeddings(vector, double precision, integer);

REVOKE EXECUTE ON FUNCTION public.match_knowledge_embeddings(vector, double precision, integer, text[])
  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.match_query_cache(vector, double precision, integer)
  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.increment_cache_hit_count(uuid)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.match_knowledge_embeddings(vector, double precision, integer, text[])
  TO service_role;
GRANT EXECUTE ON FUNCTION public.match_query_cache(vector, double precision, integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.increment_cache_hit_count(uuid)
  TO service_role;

ALTER FUNCTION public.match_knowledge_embeddings(vector, double precision, integer, text[])
  SET search_path = public, extensions;
ALTER FUNCTION public.match_query_cache(vector, double precision, integer)
  SET search_path = public, extensions;
ALTER FUNCTION public.increment_cache_hit_count(uuid)
  SET search_path = public, extensions;
