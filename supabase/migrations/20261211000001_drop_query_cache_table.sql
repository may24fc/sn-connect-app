-- Drop the AI answer-cache table.
--
-- public.query_cache stored generated answers for the semantic answer cache that #69 removed from
-- POST /api/ai/chat. Its two functions were dropped in 20261210000003. Nothing reads or writes the
-- table since then. The product owner approved deleting its rows (14 expired rows in production
-- at the time of writing, with no recorded reuse).
--
-- Dropping the table also removes its trigger (trigger_query_cache_updated_at), its policy
-- (query_cache_service_role_policy) and its indexes. The trigger's function, public.handle_updated_at(),
-- is shared with other tables and is kept.
--
-- No CASCADE: on the local stack nothing depends on this table (no views, foreign keys or function
-- bodies). If anything does in another environment, this migration fails instead of dropping it.

SET LOCAL lock_timeout = '5s';

DROP TABLE IF EXISTS public.query_cache;
