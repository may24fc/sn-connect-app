-- Read-only checks for the manually loaded local SFO pricing fixtures.
DO $$
DECLARE
  latest record;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.sfo_xero_sources
    WHERE tenant_id = 'fixture-sfo-pricing-trial'
      AND source_kind = 'fixture' AND display_name = 'Sample data'
      AND enabled AND coverage_start = '2026-09-01' AND coverage_end = '2026-11-25'
      AND fixture_loaded_at IS NOT NULL AND last_successful_sync_at IS NULL
      AND last_error_code IS NULL
  ) THEN
    RAISE EXCEPTION 'Fixture source metadata is missing or implies a live sync';
  END IF;

  IF (SELECT count(*) FROM public.sfo_xero_contacts WHERE tenant_id = 'fixture-sfo-pricing-trial') <> 2
    OR (SELECT count(*) FROM public.sfo_xero_items WHERE tenant_id = 'fixture-sfo-pricing-trial') <> 2
    OR (SELECT count(*) FROM public.sfo_xero_invoices WHERE tenant_id = 'fixture-sfo-pricing-trial') <> 6
    OR (SELECT count(*) FROM public.sfo_xero_invoice_lines WHERE tenant_id = 'fixture-sfo-pricing-trial') <> 7
    OR (SELECT count(*) FROM public.sfo_xero_credit_effects WHERE tenant_id = 'fixture-sfo-pricing-trial') <> 1
  THEN
    RAISE EXCEPTION 'Fixture row counts do not match the approved source cases';
  END IF;

  SELECT i.invoice_id, i.currency_code, l.unit_amount, l.discount_rate, l.line_amount
    INTO latest
  FROM public.sfo_xero_invoices i
  JOIN public.sfo_xero_invoice_lines l
    ON l.tenant_id = i.tenant_id AND l.invoice_id = i.invoice_id
  WHERE i.tenant_id = 'fixture-sfo-pricing-trial'
    AND i.contact_id = 'sample-contact-a'
    AND i.invoice_type = 'ACCREC' AND i.status IN ('AUTHORISED', 'PAID')
    AND l.item_code = 'SAMPLE-ITEM-01'
  ORDER BY i.issue_date DESC, i.invoice_id DESC, l.line_item_id DESC
  LIMIT 1;

  IF latest.invoice_id IS DISTINCT FROM 'sample-invoice-new'
    OR latest.currency_code IS DISTINCT FROM 'AUD'
    OR latest.unit_amount IS DISTINCT FROM 55.00
    OR latest.discount_rate IS DISTINCT FROM 10.00
    OR latest.line_amount IS DISTINCT FROM 99.00
  THEN
    RAISE EXCEPTION 'Customer A historical unit price or discount context is wrong';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.sfo_xero_invoices i
    JOIN public.sfo_xero_invoice_lines l
      ON l.tenant_id = i.tenant_id AND l.invoice_id = i.invoice_id
    WHERE i.tenant_id = 'fixture-sfo-pricing-trial'
      AND i.contact_id = 'sample-contact-a' AND i.invoice_id = 'sample-invoice-old'
      AND i.status = 'PAID' AND l.item_code = 'SAMPLE-ITEM-01' AND l.unit_amount = 52.00
  ) OR NOT EXISTS (
    SELECT 1 FROM public.sfo_xero_invoices
    WHERE tenant_id = 'fixture-sfo-pricing-trial'
      AND invoice_id = 'sample-invoice-draft' AND status = 'DRAFT' AND issue_date = '2026-11-25'
  ) OR NOT EXISTS (
    SELECT 1 FROM public.sfo_xero_invoices
    WHERE tenant_id = 'fixture-sfo-pricing-trial'
      AND invoice_id = 'sample-invoice-void' AND status = 'VOIDED' AND issue_date = '2026-11-24'
  ) THEN
    RAISE EXCEPTION 'Older, draft, or voided fixture evidence is missing';
  END IF;

  SELECT i.invoice_id, i.currency_code, l.unit_amount
    INTO latest
  FROM public.sfo_xero_invoices i
  JOIN public.sfo_xero_invoice_lines l
    ON l.tenant_id = i.tenant_id AND l.invoice_id = i.invoice_id
  WHERE i.tenant_id = 'fixture-sfo-pricing-trial'
    AND i.contact_id = 'sample-contact-b'
    AND i.invoice_type = 'ACCREC' AND i.status IN ('AUTHORISED', 'PAID')
    AND l.item_code = 'SAMPLE-ITEM-01'
  ORDER BY i.issue_date DESC
  LIMIT 1;

  IF latest.invoice_id IS DISTINCT FROM 'sample-invoice-other-customer'
    OR latest.currency_code IS DISTINCT FROM 'USD'
    OR latest.unit_amount IS DISTINCT FROM 60.00
  THEN
    RAISE EXCEPTION 'Customer B price or original currency is wrong';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.sfo_xero_credit_effects
    WHERE tenant_id = 'fixture-sfo-pricing-trial' AND invoice_id = 'sample-invoice-old'
  ) THEN
    RAISE EXCEPTION 'Known credit effect is missing';
  END IF;

  IF (SELECT count(*) FROM public.sfo_xero_invoice_lines
      WHERE tenant_id = 'fixture-sfo-pricing-trial'
        AND invoice_id = 'sample-invoice-other-item'
        AND item_code = 'SAMPLE-ITEM-02') <> 2
  THEN
    RAISE EXCEPTION 'Repeated item lines were collapsed';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.sfo_xero_invoices i
    JOIN public.sfo_xero_invoice_lines l
      ON l.tenant_id = i.tenant_id AND l.invoice_id = i.invoice_id
    WHERE i.tenant_id = 'fixture-sfo-pricing-trial'
      AND i.contact_id = 'sample-contact-b' AND l.item_code = 'SAMPLE-ITEM-02'
  ) THEN
    RAISE EXCEPTION 'Fixture data leaks another customer''s item history';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.sfo_xero_contacts
    WHERE tenant_id = 'fixture-sfo-pricing-trial' AND lower(name) LIKE '%unknown customer%'
  ) THEN
    RAISE EXCEPTION 'Empty contact-search case is missing';
  END IF;

  RAISE NOTICE 'SFO pricing fixture reconciliation passed';
END $$;
