-- UHP Outreach Tracker: bulk import of contacts from screenshots and spreadsheets.
--
-- Additive and backward compatible: three nullable columns with no default, so existing
-- Notion-migrated and manually added clients are not labelled as imported. The columns are
-- set only on clients an import creates. RLS is unchanged: uhp_clients_access_policy is
-- FOR ALL, so it already covers the new columns.

ALTER TABLE public.uhp_clients
  ADD COLUMN IF NOT EXISTS import_batch_id uuid,
  ADD COLUMN IF NOT EXISTS import_source text,
  ADD COLUMN IF NOT EXISTS import_row_key text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uhp_clients_import_source_check'
      AND conrelid = 'public.uhp_clients'::regclass
  ) THEN
    ALTER TABLE public.uhp_clients
      ADD CONSTRAINT uhp_clients_import_source_check
      CHECK (import_source IS NULL OR import_source IN ('screenshot', 'spreadsheet'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uhp_clients_import_row_key_length_check'
      AND conrelid = 'public.uhp_clients'::regclass
  ) THEN
    ALTER TABLE public.uhp_clients
      ADD CONSTRAINT uhp_clients_import_row_key_length_check
      CHECK (import_row_key IS NULL OR char_length(import_row_key) BETWEEN 1 AND 64);
  END IF;
END $$;

-- A row is never imported twice. Deliberately includes undone (soft-deleted) rows, so a
-- retried commit of an undone batch cannot recreate them.
CREATE UNIQUE INDEX IF NOT EXISTS uq_uhp_clients_import_row
  ON public.uhp_clients(import_batch_id, import_row_key)
  WHERE import_batch_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_uhp_clients_import_batch
  ON public.uhp_clients(import_batch_id)
  WHERE import_batch_id IS NOT NULL AND deleted_at IS NULL;

COMMENT ON COLUMN public.uhp_clients.import_batch_id IS
  'Bulk import batch that created this client; null for clients added any other way.';

COMMENT ON COLUMN public.uhp_clients.import_source IS
  'How the importing batch was sourced: screenshot or spreadsheet; null when not imported.';

COMMENT ON COLUMN public.uhp_clients.import_row_key IS
  'Client-supplied row key within the import batch (at most 64 characters); makes commits idempotent.';
