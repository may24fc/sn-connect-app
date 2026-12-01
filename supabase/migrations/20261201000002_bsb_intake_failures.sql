-- Operational metadata only: never store the failed document text or API error body.
CREATE TABLE public.bsb_intake_failures (
  drive_file_id text PRIMARY KEY,
  folder_root_id text NOT NULL,
  error_code text NOT NULL CHECK (error_code IN (
    'unsupported_content', 'google_access', 'source_changed', 'intake_error'
  )),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.bsb_intake_failures ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bsb_intake_failures FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.bsb_intake_failures FROM anon, authenticated;
