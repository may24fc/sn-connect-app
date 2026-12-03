-- Local-only trial state. Reload the fixture seed to clear this warning.
BEGIN;

UPDATE public.sfo_xero_sources
SET last_attempted_sync_at = now(),
    last_error_code = 'SIMULATED_FIXTURE_FAILURE'
WHERE tenant_id = 'fixture-sfo-pricing-trial'
  AND source_kind = 'fixture';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.sfo_xero_sources
    WHERE tenant_id = 'fixture-sfo-pricing-trial'
      AND source_kind = 'fixture'
      AND last_error_code = 'SIMULATED_FIXTURE_FAILURE'
  ) THEN
    RAISE EXCEPTION 'Fixture source is not loaded';
  END IF;
END $$;

COMMIT;
