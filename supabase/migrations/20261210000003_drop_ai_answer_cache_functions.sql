-- Drop the AI answer-cache database functions.
--
-- match_query_cache and increment_cache_hit_count only served the semantic answer cache in
-- POST /api/ai/chat. No app code calls them since #69 removed the cache from that route.
--
-- Function-only: public.query_cache (the table, its trigger, policy and indexes) is not
-- touched. Dropping the table needs the product owner's approval and is not part of this
-- change; it stays frozen and unread.
--
-- Nothing else depends on either function: on the local stack there were no dependent
-- objects, views, policies or other functions that reference them. An older deployment that
-- still calls match_query_cache treats the resulting RPC error as a cache miss.

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = public, extensions;

DROP FUNCTION IF EXISTS public.match_query_cache(vector, double precision, integer);
DROP FUNCTION IF EXISTS public.increment_cache_hit_count(uuid);
