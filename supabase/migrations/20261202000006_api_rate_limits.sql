-- Shared per-identifier rate limiting for Control Hub API routes.
--
-- Token bucket per (scope, identifier_hash): a bucket holds up to p_capacity
-- tokens and refills fully over p_window_seconds. Identifiers are SHA-256 hex
-- digests computed by the server, so no user IDs, emails, or IPs are stored.
-- Mirrors consume_inquiry_rate_limit (20260731000001) with caller-defined scopes.

CREATE TABLE public.api_rate_limit_buckets (
  scope text NOT NULL,
  identifier_hash text NOT NULL,
  tokens double precision NOT NULL,
  last_refill_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (scope, identifier_hash),
  CONSTRAINT api_rate_limit_scope_check
    CHECK (scope ~ '^[a-z][a-z0-9_]{1,62}$'),
  CONSTRAINT api_rate_limit_hash_check
    CHECK (identifier_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT api_rate_limit_tokens_check
    CHECK (tokens >= 0)
);

CREATE INDEX api_rate_limit_buckets_expires_at_idx
  ON public.api_rate_limit_buckets (expires_at);

ALTER TABLE public.api_rate_limit_buckets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.api_rate_limit_buckets FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.api_rate_limit_buckets FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.api_rate_limit_buckets TO service_role;

CREATE OR REPLACE FUNCTION public.consume_api_rate_limit(
  p_scope text,
  p_identifier_hash text,
  p_capacity integer,
  p_window_seconds integer
)
RETURNS TABLE (allowed boolean, retry_after_seconds integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_tokens double precision;
  v_last_refill_at timestamptz;
  v_refill_rate double precision;
  v_expires_at timestamptz;
BEGIN
  IF p_scope !~ '^[a-z][a-z0-9_]{1,62}$'
     OR p_identifier_hash !~ '^[a-f0-9]{64}$'
     OR p_capacity < 1
     OR p_capacity > 100000
     OR p_window_seconds < 1
     OR p_window_seconds > 604800 THEN
    RAISE EXCEPTION 'Invalid API rate-limit arguments';
  END IF;

  v_refill_rate := p_capacity::double precision / p_window_seconds::double precision;
  -- After one full window an untouched bucket is full again, so it can be dropped.
  v_expires_at := v_now + make_interval(secs => p_window_seconds);

  DELETE FROM public.api_rate_limit_buckets
  WHERE expires_at < v_now;

  INSERT INTO public.api_rate_limit_buckets (
    scope,
    identifier_hash,
    tokens,
    last_refill_at,
    expires_at
  )
  VALUES (
    p_scope,
    p_identifier_hash,
    p_capacity::double precision,
    v_now,
    v_expires_at
  )
  ON CONFLICT (scope, identifier_hash) DO NOTHING;

  SELECT bucket.tokens, bucket.last_refill_at
  INTO v_tokens, v_last_refill_at
  FROM public.api_rate_limit_buckets AS bucket
  WHERE bucket.scope = p_scope
    AND bucket.identifier_hash = p_identifier_hash
  FOR UPDATE;

  v_tokens := LEAST(
    p_capacity::double precision,
    v_tokens + GREATEST(EXTRACT(EPOCH FROM (v_now - v_last_refill_at)), 0) * v_refill_rate
  );

  IF v_tokens >= 1 THEN
    UPDATE public.api_rate_limit_buckets
    SET tokens = v_tokens - 1,
        last_refill_at = v_now,
        expires_at = v_expires_at
    WHERE scope = p_scope
      AND identifier_hash = p_identifier_hash;

    RETURN QUERY SELECT true, 0;
    RETURN;
  END IF;

  UPDATE public.api_rate_limit_buckets
  SET tokens = v_tokens,
      last_refill_at = v_now,
      expires_at = v_expires_at
  WHERE scope = p_scope
    AND identifier_hash = p_identifier_hash;

  RETURN QUERY
  SELECT false, GREATEST(1, CEIL((1 - v_tokens) / v_refill_rate)::integer);
END;
$$;

REVOKE ALL ON FUNCTION public.consume_api_rate_limit(text, text, integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_api_rate_limit(text, text, integer, integer)
  TO service_role;

COMMENT ON TABLE public.api_rate_limit_buckets IS
  'Token buckets for API rate limiting. Service role only; identifiers are SHA-256 digests.';
COMMENT ON FUNCTION public.consume_api_rate_limit(text, text, integer, integer) IS
  'Atomically consumes one token. Returns allowed=false with retry_after_seconds when empty.';
