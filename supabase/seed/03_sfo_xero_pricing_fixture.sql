-- Synthetic SFO pricing lookup data. Apply manually to local Supabase only.
-- This file is intentionally excluded from supabase/config.toml db.seed.sql_paths.
BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.sfo_xero_sources
    WHERE tenant_id = 'fixture-sfo-pricing-trial' AND source_kind <> 'fixture'
  ) THEN
    RAISE EXCEPTION 'Refusing to replace a non-fixture SFO Xero source';
  END IF;
END $$;

-- A reload restores the exact synthetic dataset, including removed or changed lines.
-- The guard above prevents touching a real source with the same tenant identifier.
DELETE FROM public.sfo_xero_credit_effects WHERE tenant_id = 'fixture-sfo-pricing-trial';
DELETE FROM public.sfo_xero_invoice_lines WHERE tenant_id = 'fixture-sfo-pricing-trial';
DELETE FROM public.sfo_xero_invoices WHERE tenant_id = 'fixture-sfo-pricing-trial';
DELETE FROM public.sfo_xero_items WHERE tenant_id = 'fixture-sfo-pricing-trial';
DELETE FROM public.sfo_xero_contacts WHERE tenant_id = 'fixture-sfo-pricing-trial';

INSERT INTO public.sfo_xero_sources (
  tenant_id, source_kind, display_name, enabled, coverage_start, coverage_end,
  fixture_loaded_at, last_attempted_sync_at, last_error_code
) VALUES (
  'fixture-sfo-pricing-trial', 'fixture', 'Sample data', true, '2026-09-01', '2026-11-25',
  now(), NULL, NULL
)
ON CONFLICT (tenant_id) DO UPDATE SET
  display_name = EXCLUDED.display_name,
  enabled = EXCLUDED.enabled,
  coverage_start = EXCLUDED.coverage_start,
  coverage_end = EXCLUDED.coverage_end,
  fixture_loaded_at = EXCLUDED.fixture_loaded_at,
  last_attempted_sync_at = NULL,
  last_error_code = NULL;

INSERT INTO public.sfo_xero_contacts (tenant_id, contact_id, name) VALUES
  ('fixture-sfo-pricing-trial', 'sample-contact-a', 'Sample Customer A'),
  ('fixture-sfo-pricing-trial', 'sample-contact-b', 'Sample Customer B')
ON CONFLICT (tenant_id, contact_id) DO UPDATE SET name = EXCLUDED.name;

INSERT INTO public.sfo_xero_items (tenant_id, item_id, code, name, description) VALUES
  ('fixture-sfo-pricing-trial', 'sample-item-1', 'SAMPLE-ITEM-01', 'Sample Product One', 'Sample Product One'),
  ('fixture-sfo-pricing-trial', 'sample-item-2', 'SAMPLE-ITEM-02', 'Sample Product Two', 'Sample Product Two')
ON CONFLICT (tenant_id, item_id) DO UPDATE SET
  code = EXCLUDED.code,
  name = EXCLUDED.name,
  description = EXCLUDED.description;

INSERT INTO public.sfo_xero_invoices (
  tenant_id, invoice_id, contact_id, invoice_type, status, issue_date, currency_code, line_amount_type
) VALUES
  ('fixture-sfo-pricing-trial', 'sample-invoice-old', 'sample-contact-a', 'ACCREC', 'PAID', '2026-09-18', 'AUD', 'Exclusive'),
  ('fixture-sfo-pricing-trial', 'sample-invoice-new', 'sample-contact-a', 'ACCREC', 'PAID', '2026-11-20', 'AUD', 'Inclusive'),
  ('fixture-sfo-pricing-trial', 'sample-invoice-draft', 'sample-contact-a', 'ACCREC', 'DRAFT', '2026-11-25', 'AUD', 'Inclusive'),
  ('fixture-sfo-pricing-trial', 'sample-invoice-void', 'sample-contact-a', 'ACCREC', 'VOIDED', '2026-11-24', 'AUD', 'Inclusive'),
  ('fixture-sfo-pricing-trial', 'sample-invoice-other-item', 'sample-contact-a', 'ACCREC', 'AUTHORISED', '2026-10-07', 'AUD', 'Exclusive'),
  ('fixture-sfo-pricing-trial', 'sample-invoice-other-customer', 'sample-contact-b', 'ACCREC', 'AUTHORISED', '2026-11-15', 'USD', 'Exclusive')
ON CONFLICT (tenant_id, invoice_id) DO UPDATE SET
  contact_id = EXCLUDED.contact_id,
  invoice_type = EXCLUDED.invoice_type,
  status = EXCLUDED.status,
  issue_date = EXCLUDED.issue_date,
  currency_code = EXCLUDED.currency_code,
  line_amount_type = EXCLUDED.line_amount_type;

INSERT INTO public.sfo_xero_invoice_lines (
  tenant_id, invoice_id, line_item_id, item_id, item_code, description,
  quantity, unit_amount, discount_rate, line_amount, tax_type, tax_amount
) VALUES
  ('fixture-sfo-pricing-trial', 'sample-invoice-old', 'sample-line-old', 'sample-item-1', 'SAMPLE-ITEM-01', 'Sample Product One', 2, 52.00, NULL, 104.00, 'GST Free Income', 0.00),
  ('fixture-sfo-pricing-trial', 'sample-invoice-new', 'sample-line-new', 'sample-item-1', 'SAMPLE-ITEM-01', 'Sample Product One', 2, 55.00, 10.00, 99.00, 'GST Free Income', 0.00),
  ('fixture-sfo-pricing-trial', 'sample-invoice-draft', 'sample-line-draft', 'sample-item-1', 'SAMPLE-ITEM-01', 'Sample Product One', 1, 72.00, NULL, 72.00, 'GST Free Income', 0.00),
  ('fixture-sfo-pricing-trial', 'sample-invoice-void', 'sample-line-void', 'sample-item-1', 'SAMPLE-ITEM-01', 'Sample Product One', 1, 70.00, NULL, 70.00, 'GST Free Income', 0.00),
  ('fixture-sfo-pricing-trial', 'sample-invoice-other-item', 'sample-line-other-item', 'sample-item-2', 'SAMPLE-ITEM-02', 'Sample Product Two', 3, 22.00, NULL, 66.00, 'GST Free Income', 0.00),
  ('fixture-sfo-pricing-trial', 'sample-invoice-other-item', 'sample-line-other-item-second', 'sample-item-2', 'SAMPLE-ITEM-02', 'Sample Product Two', 1, 24.00, NULL, 24.00, 'GST Free Income', 0.00),
  ('fixture-sfo-pricing-trial', 'sample-invoice-other-customer', 'sample-line-other-customer', 'sample-item-1', 'SAMPLE-ITEM-01', 'Sample Product One', 1, 60.00, NULL, 60.00, 'Zero Rated', 0.00)
ON CONFLICT (tenant_id, invoice_id, line_item_id) DO UPDATE SET
  item_id = EXCLUDED.item_id,
  item_code = EXCLUDED.item_code,
  description = EXCLUDED.description,
  quantity = EXCLUDED.quantity,
  unit_amount = EXCLUDED.unit_amount,
  discount_rate = EXCLUDED.discount_rate,
  line_amount = EXCLUDED.line_amount,
  tax_type = EXCLUDED.tax_type,
  tax_amount = EXCLUDED.tax_amount;

INSERT INTO public.sfo_xero_credit_effects (
  tenant_id, credit_id, invoice_id, status, issue_date, currency_code, amount
) VALUES (
  'fixture-sfo-pricing-trial', 'sample-credit-old', 'sample-invoice-old',
  'AUTHORISED', '2026-09-20', 'AUD', 10.00
)
ON CONFLICT (tenant_id, credit_id) DO UPDATE SET
  invoice_id = EXCLUDED.invoice_id,
  status = EXCLUDED.status,
  issue_date = EXCLUDED.issue_date,
  currency_code = EXCLUDED.currency_code,
  amount = EXCLUDED.amount;

COMMIT;
