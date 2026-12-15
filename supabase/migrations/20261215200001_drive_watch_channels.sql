-- =============================================================================
-- drive_watch_channels: active Google Drive push channel and sync state per file
-- =============================================================================
-- One row per watched Google Doc (GOOGLE_DRIVE_WATCH_FILE_IDS). Server jobs only:
--   * watch renewal stores the active channel (id, resource id, expiry). A per-file lease
--     (renewal_claimed_until) serialises renewals; channels whose stop failed stay in
--     pending_stops and are stopped again on the next run;
--   * the Drive webhook checks a notification against the stored channel
--     (drive_channel_check), queues the sync, then advances last_message_number
--     (drive_channel_advance, which also requires the channel to be unexpired);
--   * the sync job records its last failure code (no doc content);
--   * the daily poll records last_checked_at and starts each run from the least recently
--     checked files, so files deferred by its time budget come first next time.
--
-- RLS is on with no policies, and anon/authenticated have no grants on the table or the
-- functions: only the service role reads or writes it.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

CREATE TABLE public.drive_watch_channels (
  file_id text PRIMARY KEY CHECK (file_id ~ '^[A-Za-z0-9_-]{10,128}$'),
  channel_id text UNIQUE CHECK (channel_id IS NULL OR length(channel_id) <= 64),
  resource_id text CHECK (resource_id IS NULL OR length(resource_id) <= 256),
  expires_at timestamptz,
  last_message_number bigint NOT NULL DEFAULT 0 CHECK (last_message_number >= 0),
  pending_stops jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (
    jsonb_typeof(pending_stops) = 'array' AND jsonb_array_length(pending_stops) <= 20
  ),
  renewal_claimed_until timestamptz,
  last_sync_error_code text CHECK (last_sync_error_code IS NULL OR length(last_sync_error_code) <= 64),
  last_sync_error_at timestamptz,
  last_checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT drive_watch_channels_channel_complete CHECK (
    (channel_id IS NULL AND resource_id IS NULL AND expires_at IS NULL)
    OR (channel_id IS NOT NULL AND resource_id IS NOT NULL AND expires_at IS NOT NULL)
  )
);

COMMENT ON TABLE public.drive_watch_channels IS
  'Service-role only. Active Google Drive push channel, renewal lease, channels awaiting stop, last poll check, and last sync failure code per watched Doc.';

ALTER TABLE public.drive_watch_channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.drive_watch_channels FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.drive_watch_channels FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.drive_watch_channels TO service_role;

-- Read-only verdict for one notification: no row means the channel is not the stored one.
CREATE FUNCTION public.drive_channel_check(
  p_channel_id text,
  p_resource_id text,
  p_message_number bigint
)
RETURNS TABLE (file_id text, verdict text)
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT c.file_id,
         CASE
           WHEN c.expires_at <= now() THEN 'expired'
           WHEN c.last_message_number >= p_message_number THEN 'duplicate'
           ELSE 'accepted'
         END
    FROM public.drive_watch_channels c
   WHERE c.channel_id = p_channel_id
     AND c.resource_id = p_resource_id;
$$;

-- Advances the cursor after the sync was queued. One statement, so of two concurrent
-- deliveries of the same message number only one advances it.
CREATE FUNCTION public.drive_channel_advance(
  p_channel_id text,
  p_resource_id text,
  p_message_number bigint
)
RETURNS boolean
LANGUAGE sql
SET search_path = public, pg_temp
AS $$
  WITH advanced AS (
    UPDATE public.drive_watch_channels c
       SET last_message_number = p_message_number,
           updated_at = now()
     WHERE c.channel_id = p_channel_id
       AND c.resource_id = p_resource_id
       AND c.expires_at > now()
       AND c.last_message_number < p_message_number
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM advanced);
$$;

-- Per-file renewal lease. True when this caller now holds it.
CREATE FUNCTION public.claim_drive_channel_renewal(p_file_id text, p_lease_seconds integer)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds < 1 OR p_lease_seconds > 900 THEN
    RAISE EXCEPTION 'invalid lease' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.drive_watch_channels (file_id) VALUES (p_file_id)
    ON CONFLICT (file_id) DO NOTHING;
  UPDATE public.drive_watch_channels
     SET renewal_claimed_until = now() + make_interval(secs => p_lease_seconds),
         updated_at = now()
   WHERE file_id = p_file_id
     AND (renewal_claimed_until IS NULL OR renewal_claimed_until < now());
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.drive_channel_check(text, text, bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.drive_channel_advance(text, text, bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_drive_channel_renewal(text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.drive_channel_check(text, text, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.drive_channel_advance(text, text, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_drive_channel_renewal(text, integer) TO service_role;
