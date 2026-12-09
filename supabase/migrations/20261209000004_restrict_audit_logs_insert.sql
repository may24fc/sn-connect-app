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
-- Known residual risk (tracked follow-up): a signed-in user can still write
--   self-attributed rows with free-form action, metadata and table_name; those
--   rows are attributable to that user, and pinning these columns would need
--   per-route allowlists.
--
-- Rollback (only if a legitimate authenticated writer breaks): revert the
--   insert policy alone to its prior permissive form. Keep the REVOKEs below in
--   place; do not re-grant UPDATE, DELETE or TRUNCATE.
--   BEGIN;
--   DROP POLICY IF EXISTS audit_logs_insert_own_actor_policy ON public.audit_logs;
--   CREATE POLICY audit_logs_insert_policy ON public.audit_logs
--     FOR INSERT TO authenticated WITH CHECK (true);
--   COMMIT;
-- =============================================================================

-- Fail fast on a production push instead of queueing reads and writes behind
-- the ACCESS EXCLUSIVE lock taken by DROP/CREATE POLICY.
SET LOCAL lock_timeout = '5s';

-- 1) Replace the open insert policy with an actor-pinned one
DROP POLICY IF EXISTS audit_logs_insert_policy ON public.audit_logs;

-- Authenticated users can only record entries attributed to themselves,
-- timestamped in the last 5 minutes and never in the future (the column
-- default now() is the transaction timestamp, so it passes exactly)
DROP POLICY IF EXISTS audit_logs_insert_own_actor_policy ON public.audit_logs;
CREATE POLICY audit_logs_insert_own_actor_policy ON public.audit_logs
  FOR INSERT TO authenticated
  WITH CHECK (
    performed_by = (select auth.uid())
    AND performed_at >= now() - interval '5 minutes'
    AND performed_at <= now()
  );

-- 2) Privileges: the audit log is append-only for client roles.
--    service_role and the table owner are intentionally untouched.
REVOKE ALL ON public.audit_logs FROM anon;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.audit_logs FROM authenticated;
