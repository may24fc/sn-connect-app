-- Read-only Xero import for the SFO pricing lookup.
-- The import requires an explicit history start date; moving it later deletes older invoices (retention).
-- At most one Xero source can feed the lookup; the fixture source is used when none is enabled.
BEGIN;

CREATE UNIQUE INDEX sfo_xero_sources_one_enabled_xero_idx
  ON public.sfo_xero_sources ((source_kind))
  WHERE enabled AND source_kind = 'xero';

CREATE INDEX sfo_xero_invoices_tenant_date_idx
  ON public.sfo_xero_invoices (tenant_id, issue_date);

-- Starts one import per tenant. Returns the run id, the history start, and the incremental watermark.
CREATE FUNCTION public.sfo_xero_begin_sync(p_tenant_id text, p_history_start date)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_source public.sfo_xero_sources%ROWTYPE;
  v_run_id uuid;
BEGIN
  SELECT * INTO v_source FROM public.sfo_xero_sources
  WHERE tenant_id = p_tenant_id AND source_kind = 'xero'
  FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (
    SELECT 1 FROM public.sfo_xero_tenant_connections c WHERE c.tenant_id = p_tenant_id
  ) THEN
    RAISE EXCEPTION 'not_connected';
  END IF;

  UPDATE public.sfo_xero_sync_runs
  SET status = 'failed', error_code = 'abandoned', finished_at = now()
  WHERE tenant_id = p_tenant_id AND status = 'running' AND started_at < now() - interval '15 minutes';
  IF EXISTS (
    SELECT 1 FROM public.sfo_xero_sync_runs r WHERE r.tenant_id = p_tenant_id AND r.status = 'running'
  ) THEN
    RAISE EXCEPTION 'sync_in_progress';
  END IF;

  IF p_history_start IS NULL AND v_source.coverage_start IS NULL THEN
    RAISE EXCEPTION 'history_start_required';
  END IF;

  IF p_history_start IS NOT NULL AND p_history_start IS DISTINCT FROM v_source.coverage_start THEN
    -- Retention: invoices before the approved start are removed; a new start forces a full re-import.
    DELETE FROM public.sfo_xero_invoices i
    WHERE i.tenant_id = p_tenant_id AND i.issue_date < p_history_start;
    UPDATE public.sfo_xero_sources
    SET coverage_start = p_history_start, last_successful_sync_at = NULL
    WHERE tenant_id = p_tenant_id
    RETURNING * INTO v_source;
  END IF;

  UPDATE public.sfo_xero_sources SET last_attempted_sync_at = now() WHERE tenant_id = p_tenant_id;
  INSERT INTO public.sfo_xero_sync_runs (tenant_id, phase, status)
  VALUES (p_tenant_id, 'contacts', 'running')
  RETURNING id INTO v_run_id;

  RETURN jsonb_build_object(
    'runId', v_run_id,
    'startedAt', now(),
    'historyStart', v_source.coverage_start,
    'modifiedSince', v_source.last_successful_sync_at
  );
END;
$$;

CREATE FUNCTION public.sfo_xero_upsert_contacts(p_tenant_id text, p_contacts jsonb)
RETURNS integer
LANGUAGE sql
SET search_path = ''
AS $$
  WITH rows AS (
    INSERT INTO public.sfo_xero_contacts (tenant_id, contact_id, name, contact_number, source_status, source_updated_at)
    SELECT p_tenant_id, c->>'contactId', c->>'name', c->>'contactNumber', c->>'status',
      (c->>'updatedAt')::timestamptz
    FROM jsonb_array_elements(p_contacts) AS c
    ON CONFLICT (tenant_id, contact_id) DO UPDATE
      SET name = EXCLUDED.name,
          contact_number = EXCLUDED.contact_number,
          source_status = EXCLUDED.source_status,
          source_updated_at = EXCLUDED.source_updated_at
    RETURNING 1
  )
  SELECT count(*)::integer FROM rows;
$$;

CREATE FUNCTION public.sfo_xero_upsert_items(p_tenant_id text, p_items jsonb)
RETURNS integer
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_count integer;
BEGIN
  -- Xero item codes are unique per organisation, but a deleted item's code can be reused.
  DELETE FROM public.sfo_xero_items i
  USING jsonb_array_elements(p_items) AS n
  WHERE i.tenant_id = p_tenant_id AND i.code = n->>'code' AND i.item_id <> n->>'itemId';

  INSERT INTO public.sfo_xero_items (tenant_id, item_id, code, name, description, source_status, source_updated_at)
  SELECT p_tenant_id, n->>'itemId', n->>'code', n->>'name', n->>'description', NULL,
    (n->>'updatedAt')::timestamptz
  FROM jsonb_array_elements(p_items) AS n
  ON CONFLICT (tenant_id, item_id) DO UPDATE
    SET code = EXCLUDED.code,
        name = EXCLUDED.name,
        description = EXCLUDED.description,
        source_updated_at = EXCLUDED.source_updated_at;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- Upserts one page of sales invoices and replaces each invoice's lines in the same transaction,
-- so a replayed page is idempotent and lines removed in Xero do not linger.
CREATE FUNCTION public.sfo_xero_import_invoice_page(p_tenant_id text, p_invoices jsonb)
RETURNS integer
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_invoice jsonb;
  v_lines integer := 0;
  v_count integer;
BEGIN
  FOR v_invoice IN SELECT value FROM jsonb_array_elements(p_invoices) LOOP
    INSERT INTO public.sfo_xero_contacts (tenant_id, contact_id, name)
    VALUES (p_tenant_id, v_invoice->>'contactId', coalesce(nullif(v_invoice->>'contactName', ''), 'Unknown contact'))
    ON CONFLICT (tenant_id, contact_id) DO NOTHING;

    INSERT INTO public.sfo_xero_invoices (
      tenant_id, invoice_id, contact_id, invoice_number, invoice_type, status, issue_date,
      currency_code, line_amount_type, source_updated_at
    ) VALUES (
      p_tenant_id, v_invoice->>'invoiceId', v_invoice->>'contactId', v_invoice->>'invoiceNumber',
      v_invoice->>'type', v_invoice->>'status', (v_invoice->>'issueDate')::date,
      v_invoice->>'currencyCode', v_invoice->>'lineAmountType', (v_invoice->>'updatedAt')::timestamptz
    )
    ON CONFLICT (tenant_id, invoice_id) DO UPDATE
      SET contact_id = EXCLUDED.contact_id,
          invoice_number = EXCLUDED.invoice_number,
          invoice_type = EXCLUDED.invoice_type,
          status = EXCLUDED.status,
          issue_date = EXCLUDED.issue_date,
          currency_code = EXCLUDED.currency_code,
          line_amount_type = EXCLUDED.line_amount_type,
          source_updated_at = EXCLUDED.source_updated_at;

    DELETE FROM public.sfo_xero_invoice_lines l
    WHERE l.tenant_id = p_tenant_id AND l.invoice_id = v_invoice->>'invoiceId';

    INSERT INTO public.sfo_xero_invoice_lines (
      tenant_id, invoice_id, line_item_id, item_id, item_code, description, quantity, unit_amount,
      discount_rate, discount_amount, line_amount, tax_type, tax_amount, source_updated_at
    )
    SELECT p_tenant_id, v_invoice->>'invoiceId',
      coalesce(nullif(l.value->>'lineItemId', ''), (v_invoice->>'invoiceId') || ':' || l.ordinality),
      nullif(l.value->>'itemId', ''), nullif(l.value->>'itemCode', ''), l.value->>'description',
      (l.value->>'quantity')::numeric, (l.value->>'unitAmount')::numeric,
      (l.value->>'discountRate')::numeric, (l.value->>'discountAmount')::numeric,
      (l.value->>'lineAmount')::numeric, l.value->>'taxType', (l.value->>'taxAmount')::numeric,
      (v_invoice->>'updatedAt')::timestamptz
    FROM jsonb_array_elements(coalesce(v_invoice->'lines', '[]'::jsonb)) WITH ORDINALITY AS l(value, ordinality);
    GET DIAGNOSTICS v_count = ROW_COUNT;
    v_lines := v_lines + v_count;
  END LOOP;
  RETURN v_lines;
END;
$$;

-- Records the run outcome; the watermark advances only after every phase succeeded.
CREATE FUNCTION public.sfo_xero_finish_sync(
  p_run_id uuid,
  p_succeeded boolean,
  p_error_code text,
  p_pages integer,
  p_records integer
) RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_run public.sfo_xero_sync_runs%ROWTYPE;
BEGIN
  UPDATE public.sfo_xero_sync_runs
  SET status = CASE WHEN p_succeeded THEN 'succeeded' ELSE 'failed' END,
      phase = CASE WHEN p_succeeded THEN 'complete' ELSE phase END,
      error_code = CASE WHEN p_succeeded THEN NULL ELSE p_error_code END,
      pages_completed = p_pages,
      records_written = p_records,
      finished_at = now()
  WHERE id = p_run_id AND status = 'running'
  RETURNING * INTO v_run;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'run_not_running';
  END IF;

  IF p_succeeded THEN
    UPDATE public.sfo_xero_sources
    SET last_successful_sync_at = v_run.started_at, last_error_code = NULL, coverage_end = current_date
    WHERE tenant_id = v_run.tenant_id;
  ELSE
    UPDATE public.sfo_xero_sources SET last_error_code = p_error_code WHERE tenant_id = v_run.tenant_id;
  END IF;
END;
$$;

-- Chooses which imported Xero organisation, if any, feeds the lookup.
CREATE FUNCTION public.sfo_xero_set_lookup_source(p_tenant_id text, p_enabled boolean)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.sfo_xero_sources s
    WHERE s.tenant_id = p_tenant_id AND s.source_kind = 'xero'
      AND (NOT p_enabled OR s.last_successful_sync_at IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'not_imported';
  END IF;
  IF p_enabled THEN
    UPDATE public.sfo_xero_sources SET enabled = false
    WHERE source_kind = 'xero' AND enabled AND tenant_id <> p_tenant_id;
  END IF;
  UPDATE public.sfo_xero_sources SET enabled = p_enabled WHERE tenant_id = p_tenant_id;
END;
$$;

DO $$
DECLARE
  v_signature text;
BEGIN
  FOREACH v_signature IN ARRAY ARRAY[
    'public.sfo_xero_begin_sync(text, date)',
    'public.sfo_xero_upsert_contacts(text, jsonb)',
    'public.sfo_xero_upsert_items(text, jsonb)',
    'public.sfo_xero_import_invoice_page(text, jsonb)',
    'public.sfo_xero_finish_sync(uuid, boolean, text, integer, integer)',
    'public.sfo_xero_set_lookup_source(text, boolean)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', v_signature);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_signature);
  END LOOP;
END;
$$;

COMMIT;
