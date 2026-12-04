-- Scheduled BSB intake has no human actor. Keep manual import attribution intact.
ALTER TABLE public.bsb_okf_sources
  ALTER COLUMN imported_by DROP NOT NULL,
  ADD COLUMN import_source text NOT NULL DEFAULT 'manual'
    CHECK (import_source IN ('manual', 'auto'));

ALTER TABLE public.bsb_okf_sources
  ADD CONSTRAINT bsb_okf_import_actor_check CHECK (
    (import_source = 'manual' AND imported_by IS NOT NULL)
    OR (import_source = 'auto' AND imported_by IS NULL)
  );

-- Publication is now scoped to active app admins/super-admins. Google ACL still gates
-- import review and approval, while the service account must retain live source access.
ALTER TABLE public.bsb_okf_sources DROP CONSTRAINT bsb_okf_release_check;
ALTER TABLE public.bsb_okf_sources ADD CONSTRAINT bsb_okf_release_check CHECK (
  decision <> 'approved' OR (
    source_owner_email IS NOT NULL
    AND classification IS NOT NULL
    AND (retention_rule = 'never' OR (retention_rule = 'until' AND retention_until IS NOT NULL))
    AND processor = 'openai'
    AND acl_checked_at IS NOT NULL
    AND reviewer_id IS NOT NULL
    AND decided_at IS NOT NULL
  )
);
