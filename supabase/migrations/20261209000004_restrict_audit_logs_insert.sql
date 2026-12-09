-- =============================================================================
-- Restrict audit_logs inserts to the caller's own actor
-- =============================================================================
-- Why: audit_logs_insert_policy (20260218100001) was
--   FOR INSERT TO authenticated WITH CHECK (true), so any signed-in user could
--   insert forged rows (any performed_by, backdated performed_at) via PostgREST.
--   The Supabase default grants also gave anon and authenticated UPDATE,
--   DELETE and TRUNCATE on the table, and RLS never governs TRUNCATE.
--
-- Impact research (docs/features/audit-logs-insert-policy/plan.md): all
--   non-self writers use service_role or SECURITY DEFINER functions owned by a
--   BYPASSRLS role, so none of them is affected by this policy.
--
-- Rollback (only if a legitimate authenticated writer breaks):
--   DROP POLICY IF EXISTS audit_logs_insert_own_actor_policy ON public.audit_logs;
--   CREATE POLICY audit_logs_insert_policy ON public.audit_logs
--     FOR INSERT TO authenticated WITH CHECK (true);
--   GRANT ALL ON public.audit_logs TO anon, authenticated;
-- =============================================================================

-- 1) Replace the open insert policy with an actor-pinned one
DROP POLICY IF EXISTS audit_logs_insert_policy ON public.audit_logs;

-- Authenticated users can only record entries attributed to themselves,
-- timestamped close to now
DROP POLICY IF EXISTS audit_logs_insert_own_actor_policy ON public.audit_logs;
CREATE POLICY audit_logs_insert_own_actor_policy ON public.audit_logs
  FOR INSERT TO authenticated
  WITH CHECK (
    performed_by = (select auth.uid())
    AND performed_at >= now() - interval '5 minutes'
    AND performed_at <= now() + interval '5 minutes'
  );

-- 2) Privileges: the audit log is append-only for client roles.
--    service_role and the table owner are intentionally untouched.
REVOKE ALL ON public.audit_logs FROM anon;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.audit_logs FROM authenticated;
