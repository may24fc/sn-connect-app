-- Separate, server-owned historical invoice evidence for the SFO pricing lookup.
-- The first local trial uses a synthetic source; no Xero credentials or live records are stored here.
BEGIN;

CREATE TABLE public.sfo_xero_sources (
  tenant_id text PRIMARY KEY,
  source_kind text NOT NULL CHECK (source_kind IN ('fixture', 'xero')),
  display_name text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  coverage_start date,
  coverage_end date,
  fixture_loaded_at timestamptz,
  last_successful_sync_at timestamptz,
  last_attempted_sync_at timestamptz,
  last_error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (coverage_end IS NULL OR coverage_start IS NULL OR coverage_end >= coverage_start),
  CHECK (source_kind = 'xero' OR last_successful_sync_at IS NULL)
);

CREATE TABLE public.sfo_xero_contacts (
  tenant_id text NOT NULL REFERENCES public.sfo_xero_sources(tenant_id) ON DELETE CASCADE,
  contact_id text NOT NULL,
  name text NOT NULL,
  contact_number text,
  source_status text,
  source_updated_at timestamptz,
  PRIMARY KEY (tenant_id, contact_id)
);

CREATE INDEX sfo_xero_contacts_name_idx
  ON public.sfo_xero_contacts (tenant_id, lower(name));

CREATE TABLE public.sfo_xero_items (
  tenant_id text NOT NULL REFERENCES public.sfo_xero_sources(tenant_id) ON DELETE CASCADE,
  item_id text NOT NULL,
  code text NOT NULL,
  name text,
  description text,
  source_status text,
  source_updated_at timestamptz,
  PRIMARY KEY (tenant_id, item_id),
  UNIQUE (tenant_id, code)
);

CREATE INDEX sfo_xero_items_name_idx
  ON public.sfo_xero_items (tenant_id, lower(name));

CREATE TABLE public.sfo_xero_invoices (
  tenant_id text NOT NULL REFERENCES public.sfo_xero_sources(tenant_id) ON DELETE CASCADE,
  invoice_id text NOT NULL,
  contact_id text NOT NULL,
  invoice_number text,
  invoice_type text NOT NULL,
  status text NOT NULL,
  issue_date date NOT NULL,
  currency_code text NOT NULL CHECK (char_length(currency_code) = 3),
  line_amount_type text,
  source_updated_at timestamptz,
  PRIMARY KEY (tenant_id, invoice_id),
  FOREIGN KEY (tenant_id, contact_id)
    REFERENCES public.sfo_xero_contacts(tenant_id, contact_id)
);

CREATE INDEX sfo_xero_invoices_contact_date_idx
  ON public.sfo_xero_invoices (tenant_id, contact_id, issue_date DESC, invoice_id);

CREATE TABLE public.sfo_xero_invoice_lines (
  tenant_id text NOT NULL,
  invoice_id text NOT NULL,
  line_item_id text NOT NULL,
  item_id text,
  item_code text,
  description text,
  quantity numeric(20, 6),
  unit_amount numeric(20, 6),
  discount_rate numeric(12, 6),
  discount_amount numeric(20, 6),
  line_amount numeric(20, 6),
  tax_type text,
  tax_amount numeric(20, 6),
  source_updated_at timestamptz,
  PRIMARY KEY (tenant_id, invoice_id, line_item_id),
  FOREIGN KEY (tenant_id, invoice_id)
    REFERENCES public.sfo_xero_invoices(tenant_id, invoice_id) ON DELETE CASCADE
);

CREATE INDEX sfo_xero_invoice_lines_item_code_idx
  ON public.sfo_xero_invoice_lines (tenant_id, item_code, invoice_id);
CREATE INDEX sfo_xero_invoice_lines_item_id_idx
  ON public.sfo_xero_invoice_lines (tenant_id, item_id, invoice_id)
  WHERE item_id IS NOT NULL;

CREATE TABLE public.sfo_xero_credit_effects (
  tenant_id text NOT NULL,
  credit_id text NOT NULL,
  invoice_id text NOT NULL,
  status text NOT NULL,
  issue_date date,
  currency_code text CHECK (currency_code IS NULL OR char_length(currency_code) = 3),
  amount numeric(20, 6),
  source_updated_at timestamptz,
  PRIMARY KEY (tenant_id, credit_id),
  FOREIGN KEY (tenant_id, invoice_id)
    REFERENCES public.sfo_xero_invoices(tenant_id, invoice_id) ON DELETE CASCADE
);

CREATE INDEX sfo_xero_credit_effects_invoice_idx
  ON public.sfo_xero_credit_effects (tenant_id, invoice_id);

CREATE TABLE public.sfo_xero_sync_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL REFERENCES public.sfo_xero_sources(tenant_id) ON DELETE CASCADE,
  phase text NOT NULL,
  status text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  cursor_value text,
  pages_completed integer NOT NULL DEFAULT 0 CHECK (pages_completed >= 0),
  records_written integer NOT NULL DEFAULT 0 CHECK (records_written >= 0),
  error_code text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE INDEX sfo_xero_sync_runs_tenant_started_idx
  ON public.sfo_xero_sync_runs (tenant_id, started_at DESC);

-- Customer prices remain server-only until an explicit feature access API is built.
-- Service-role callers must still constrain every read and write by tenant_id.
ALTER TABLE public.sfo_xero_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sfo_xero_sources FORCE ROW LEVEL SECURITY;
ALTER TABLE public.sfo_xero_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sfo_xero_contacts FORCE ROW LEVEL SECURITY;
ALTER TABLE public.sfo_xero_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sfo_xero_items FORCE ROW LEVEL SECURITY;
ALTER TABLE public.sfo_xero_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sfo_xero_invoices FORCE ROW LEVEL SECURITY;
ALTER TABLE public.sfo_xero_invoice_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sfo_xero_invoice_lines FORCE ROW LEVEL SECURITY;
ALTER TABLE public.sfo_xero_credit_effects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sfo_xero_credit_effects FORCE ROW LEVEL SECURITY;
ALTER TABLE public.sfo_xero_sync_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sfo_xero_sync_runs FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.sfo_xero_sources, public.sfo_xero_contacts,
  public.sfo_xero_items, public.sfo_xero_invoices, public.sfo_xero_invoice_lines,
  public.sfo_xero_credit_effects, public.sfo_xero_sync_runs
  FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.sfo_xero_sources, public.sfo_xero_contacts,
  public.sfo_xero_items, public.sfo_xero_invoices, public.sfo_xero_invoice_lines,
  public.sfo_xero_credit_effects, public.sfo_xero_sync_runs
  TO service_role;

COMMENT ON TABLE public.sfo_xero_sources IS
  'Tenant-scoped source metadata. Fixture load time is distinct from a successful live Xero sync.';
COMMENT ON TABLE public.sfo_xero_invoice_lines IS
  'Historical Xero-shaped invoice lines, not Control Hub internal invoice_line_items or agreed prices.';

COMMIT;
