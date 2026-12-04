-- Prevent self-service privilege escalation on public.users.
--
-- users_update_self_policy allowed any authenticated user to UPDATE every column of
-- their own row (WITH CHECK id = auth.uid()), and `authenticated` holds UPDATE on all
-- columns. A signed-in employee could therefore set their own role to super_admin,
-- or change status/account_kind, with a direct PostgREST call. Server routes and RLS
-- helpers trust public.users.role, so this granted full privileged access.
--
-- No application path relies on this policy: self-service updates (avatar, onboarding
-- status) use the service-role client after server-side checks, and admin edits use
-- users_update_admin_policy. Regression test: tests/rls/identity.rls.test.ts.

BEGIN;

DROP POLICY IF EXISTS users_update_self_policy ON public.users;

COMMIT;
