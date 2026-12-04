-- Xero Web app (OAuth 2.0 authorization code) connection for the SFO pricing lookup.
-- The application encrypts tokens with AES-256-GCM before they reach these tables.
-- A connected tenant is registered as a disabled 'xero' source; no invoice data is imported here.
BEGIN;

CREATE TABLE public.sfo_xero_oauth_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  encrypted_access_token text NOT NULL,
  encrypted_refresh_token text NOT NULL,
  access_token_expires_at timestamptz NOT NULL,
  scopes text NOT NULL,
  -- Compare-and-swap counter so concurrent refreshes cannot overwrite a newer rotated token.
  token_version integer NOT NULL DEFAULT 1 CHECK (token_version > 0),
  connected_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  connected_at timestamptz NOT NULL DEFAULT now(),
  refreshed_at timestamptz,
  reconnect_required_at timestamptz
);

CREATE TABLE public.sfo_xero_tenant_connections (
  tenant_id text PRIMARY KEY REFERENCES public.sfo_xero_sources(tenant_id) ON DELETE CASCADE,
  grant_id uuid NOT NULL REFERENCES public.sfo_xero_oauth_grants(id) ON DELETE CASCADE,
  xero_connection_id text NOT NULL,
  tenant_type text NOT NULL,
  connected_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX sfo_xero_tenant_connections_grant_idx
  ON public.sfo_xero_tenant_connections (grant_id);

ALTER TABLE public.sfo_xero_oauth_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sfo_xero_oauth_grants FORCE ROW LEVEL SECURITY;
ALTER TABLE public.sfo_xero_tenant_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sfo_xero_tenant_connections FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.sfo_xero_oauth_grants, public.sfo_xero_tenant_connections
  FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.sfo_xero_oauth_grants, public.sfo_xero_tenant_connections
  TO service_role;

-- Store one consented grant and its tenants atomically, then drop grants no tenant uses.
CREATE FUNCTION public.sfo_xero_save_oauth_grant(
  p_encrypted_access_token text,
  p_encrypted_refresh_token text,
  p_access_token_expires_at timestamptz,
  p_scopes text,
  p_connected_by uuid,
  p_tenants jsonb
) RETURNS uuid
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_grant_id uuid;
  v_tenant jsonb;
  v_tenant_id text;
BEGIN
  IF jsonb_typeof(p_tenants) IS DISTINCT FROM 'array' OR jsonb_array_length(p_tenants) = 0 THEN
    RAISE EXCEPTION 'At least one Xero tenant is required';
  END IF;

  INSERT INTO public.sfo_xero_oauth_grants (
    encrypted_access_token, encrypted_refresh_token, access_token_expires_at, scopes, connected_by
  ) VALUES (
    p_encrypted_access_token, p_encrypted_refresh_token, p_access_token_expires_at, p_scopes, p_connected_by
  )
  RETURNING id INTO v_grant_id;

  FOR v_tenant IN SELECT value FROM jsonb_array_elements(p_tenants) LOOP
    v_tenant_id := v_tenant->>'tenantId';
    IF v_tenant_id IS NULL OR v_tenant_id = '' OR v_tenant->>'connectionId' IS NULL THEN
      RAISE EXCEPTION 'Each Xero tenant needs tenantId and connectionId';
    END IF;

    INSERT INTO public.sfo_xero_sources (tenant_id, source_kind, display_name, enabled)
    VALUES (v_tenant_id, 'xero', coalesce(nullif(v_tenant->>'tenantName', ''), 'Xero organisation'), false)
    ON CONFLICT (tenant_id) DO UPDATE
      SET display_name = EXCLUDED.display_name
      WHERE public.sfo_xero_sources.source_kind = 'xero';

    IF NOT EXISTS (
      SELECT 1 FROM public.sfo_xero_sources s
      WHERE s.tenant_id = v_tenant_id AND s.source_kind = 'xero'
    ) THEN
      RAISE EXCEPTION 'Tenant id collides with a non-Xero source';
    END IF;

    INSERT INTO public.sfo_xero_tenant_connections (tenant_id, grant_id, xero_connection_id, tenant_type)
    VALUES (v_tenant_id, v_grant_id, v_tenant->>'connectionId', coalesce(v_tenant->>'tenantType', 'ORGANISATION'))
    ON CONFLICT (tenant_id) DO UPDATE
      SET grant_id = EXCLUDED.grant_id,
          xero_connection_id = EXCLUDED.xero_connection_id,
          tenant_type = EXCLUDED.tenant_type,
          connected_at = now();
  END LOOP;

  DELETE FROM public.sfo_xero_oauth_grants g
  WHERE g.id <> v_grant_id
    AND NOT EXISTS (
      SELECT 1 FROM public.sfo_xero_tenant_connections c WHERE c.grant_id = g.id
    );

  RETURN v_grant_id;
END;
$$;

REVOKE ALL ON FUNCTION public.sfo_xero_save_oauth_grant(text, text, timestamptz, text, uuid, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sfo_xero_save_oauth_grant(text, text, timestamptz, text, uuid, jsonb)
  TO service_role;

COMMENT ON TABLE public.sfo_xero_oauth_grants IS
  'Encrypted Xero OAuth tokens (server-only). Never expose token columns to browsers or logs.';
COMMENT ON TABLE public.sfo_xero_tenant_connections IS
  'Xero organisations authorised by a grant. Connection alone does not approve importing tenant data.';

COMMIT;
