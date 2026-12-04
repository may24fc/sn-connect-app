-- Folder membership plus the service account's direct Google access authorizes
-- automatic publication. No human reviewer is impersonated by the worker.
ALTER TABLE public.bsb_okf_sources
  ADD COLUMN approval_origin text NOT NULL DEFAULT 'manual'
    CHECK (approval_origin IN ('manual', 'auto'));

ALTER TABLE public.bsb_okf_sources DROP CONSTRAINT bsb_okf_release_check;
ALTER TABLE public.bsb_okf_sources ADD CONSTRAINT bsb_okf_release_check CHECK (
  decision <> 'approved' OR (
    source_owner_email IS NOT NULL
    AND classification IS NOT NULL
    AND (retention_rule = 'never' OR (retention_rule = 'until' AND retention_until IS NOT NULL))
    AND processor = 'openai'
    AND acl_checked_at IS NOT NULL
    AND decided_at IS NOT NULL
    AND (
      (approval_origin = 'manual' AND reviewer_id IS NOT NULL)
      OR (approval_origin = 'auto' AND import_source = 'auto' AND reviewer_id IS NULL)
    )
  )
);

-- Audit only metadata; the OKF snapshot must never be copied into audit_logs.
CREATE OR REPLACE FUNCTION public.audit_bsb_auto_approval()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.decision = 'approved' AND NEW.approval_origin = 'auto' THEN
    IF TG_OP = 'INSERT' THEN
      INSERT INTO public.audit_logs (table_name, record_id, operation, action, metadata)
      VALUES ('bsb_okf_sources', NEW.id, TG_OP, 'bsb_source_auto_approved',
        jsonb_build_object('import_source', NEW.import_source));
    ELSIF OLD.decision IS DISTINCT FROM 'approved'
      OR OLD.source_modified_at IS DISTINCT FROM NEW.source_modified_at THEN
      INSERT INTO public.audit_logs (table_name, record_id, operation, action, metadata)
      VALUES ('bsb_okf_sources', NEW.id, TG_OP, 'bsb_source_auto_approved',
        jsonb_build_object('import_source', NEW.import_source));
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER bsb_auto_approval_audit
  AFTER INSERT OR UPDATE ON public.bsb_okf_sources
  FOR EACH ROW EXECUTE FUNCTION public.audit_bsb_auto_approval();
