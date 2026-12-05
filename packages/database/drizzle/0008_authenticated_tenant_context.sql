-- Replace caller-asserted GUC policies with short-lived, signed server assertions.
-- Run the migration through guardian_migrator; this transaction assumes the
-- non-login owner role so new objects are not owned by a runtime login.
SET ROLE guardian_schema_owner;
--> statement-breakpoint
-- Required role provisioning (before this migration): guardian_schema_owner,
-- guardian_migrator, guardian_app, guardian_bot, guardian_worker and guardian_rls_guard.
DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'guardian_app')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'guardian_bot')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'guardian_worker')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'guardian_rls_guard') THEN
    RAISE EXCEPTION '0008 requires database roles; run scripts/security/provision-database-roles.ts first';
  END IF;
END
$roles$;
--> statement-breakpoint

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;
--> statement-breakpoint

CREATE SCHEMA IF NOT EXISTS guardian_private AUTHORIZATION guardian_schema_owner;
REVOKE ALL ON SCHEMA guardian_private FROM PUBLIC;
GRANT USAGE ON SCHEMA guardian_private TO guardian_app, guardian_bot, guardian_worker;
GRANT USAGE, CREATE ON SCHEMA guardian_private TO guardian_rls_guard;
GRANT USAGE ON SCHEMA guardian_private, public TO guardian_rls_guard;
GRANT SELECT ON public.tenants, public.tenant_members, public.dashboard_sessions, public.users TO guardian_rls_guard;
GRANT USAGE, CREATE ON SCHEMA guardian_private TO guardian_migrator;
--> statement-breakpoint

CREATE TABLE guardian_private.context_signing_keys (
  key_id text PRIMARY KEY,
  key_material bytea NOT NULL,
  valid_until timestamptz NOT NULL DEFAULT 'infinity',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (octet_length(key_material) >= 32)
);
CREATE TABLE guardian_private.context_uses (
  token_id uuid PRIMARY KEY,
  transaction_id bigint NOT NULL,
  backend_pid integer NOT NULL,
  tenant_id uuid NOT NULL,
  actor_id text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX context_uses_expiry_idx ON guardian_private.context_uses (expires_at);
CREATE TABLE guardian_private.platform_owners (
  discord_id text PRIMARY KEY CHECK (discord_id ~ '^[0-9]{17,20}$')
);
ALTER TABLE guardian_private.context_signing_keys OWNER TO guardian_rls_guard;
ALTER TABLE guardian_private.context_uses OWNER TO guardian_rls_guard;
ALTER TABLE guardian_private.platform_owners OWNER TO guardian_rls_guard;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION guardian_private.verify_assertion(assertion text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, guardian_private, public
AS $function$
DECLARE
  payload text;
  signature text;
  claims jsonb;
  secret bytea;
  supplied bytea;
  expected bytea;
  tenant uuid;
  actor text;
  v_session_id uuid;
  actor_type text;
  purpose text;
  asserted_role text;
  issued bigint;
  expires bigint;
BEGIN
  IF assertion IS NULL OR length(assertion) > 4096 OR length(assertion) < 16 THEN
    RETURN NULL;
  END IF;
  payload := split_part(assertion, '.', 1);
  signature := split_part(assertion, '.', 2);
  IF payload = '' OR signature = '' OR split_part(assertion, '.', 3) <> '' THEN
    RETURN NULL;
  END IF;
  BEGIN
    claims := convert_from(decode(translate(payload || repeat('=', (4 - length(payload) % 4) % 4), '-_', '+/'), 'base64'), 'UTF8')::jsonb;
    supplied := decode(translate(signature || repeat('=', (4 - length(signature) % 4) % 4), '-_', '+/'), 'base64');
    tenant := (claims->>'tenant')::uuid;
    issued := (claims->>'iat')::bigint;
    expires := (claims->>'exp')::bigint;
    actor := claims->>'actor';
    v_session_id := nullif(claims->>'sid', '')::uuid;
    actor_type := claims->>'actor_type';
    purpose := claims->>'purpose';
    asserted_role := claims->>'role';
  EXCEPTION WHEN OTHERS THEN
    RETURN NULL;
  END;
  IF claims->>'iss' <> 'minecraft-guardian'
     OR claims->>'aud' <> 'guardian-postgres'
     OR asserted_role IS DISTINCT FROM session_user::text
     OR claims->>'kid' IS NULL
     OR claims->>'jti' IS NULL
     OR actor IS NULL
     OR issued > extract(epoch FROM clock_timestamp())::bigint + 5
     OR expires <= extract(epoch FROM clock_timestamp())::bigint
     OR expires <= issued
     OR expires - issued > 60 THEN
    RETURN NULL;
  END IF;
  SELECT key_material INTO secret
  FROM guardian_private.context_signing_keys
  WHERE key_id = claims->>'kid' AND valid_until > clock_timestamp();
  IF secret IS NULL THEN
    RETURN NULL;
  END IF;
  expected := public.hmac(convert_to(payload, 'UTF8'), secret, 'sha256');
  IF supplied IS DISTINCT FROM expected THEN
    RETURN NULL;
  END IF;

  IF asserted_role = 'guardian_app' AND actor_type = 'discord' AND purpose = 'user' THEN
    IF v_session_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.dashboard_sessions s
      JOIN public.users u ON u.id = s.user_id AND u.discord_id = s.discord_id
      WHERE s.id = v_session_id AND s.discord_id = actor AND u.deleted_at IS NULL
        AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
    ) OR NOT EXISTS (
      SELECT 1 FROM public.tenants t
      JOIN public.tenant_members m ON m.tenant_id = t.id
      WHERE t.id = tenant AND t.status = 'active' AND t.deleted_at IS NULL
        AND m.discord_id = actor AND m.revoked_at IS NULL AND m.verified_at IS NOT NULL
    ) THEN
      RETURN NULL;
    END IF;
  ELSIF asserted_role = 'guardian_app' AND actor_type = 'platform' AND purpose = 'platform' THEN
    IF v_session_id IS NULL
       OR NOT EXISTS (
         SELECT 1 FROM public.dashboard_sessions s
         JOIN public.users u ON u.id = s.user_id AND u.discord_id = s.discord_id
         WHERE s.id = v_session_id AND s.discord_id = actor AND u.deleted_at IS NULL
           AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
       )
       OR NOT EXISTS (SELECT 1 FROM guardian_private.platform_owners WHERE discord_id = actor)
       OR NOT EXISTS (SELECT 1 FROM public.tenants WHERE id = tenant AND status <> 'deleted' AND deleted_at IS NULL) THEN
      RETURN NULL;
    END IF;
  ELSIF asserted_role = 'guardian_bot' AND actor_type = 'service' AND purpose = 'bot' AND actor = 'service:bot' THEN
    IF NOT EXISTS (SELECT 1 FROM public.tenants WHERE id = tenant AND status = 'active' AND deleted_at IS NULL) THEN
      RETURN NULL;
    END IF;
  ELSIF asserted_role = 'guardian_worker' AND actor_type = 'service' AND purpose = 'worker' AND actor = 'service:worker' THEN
    IF NOT EXISTS (SELECT 1 FROM public.tenants WHERE id = tenant AND status = 'active' AND deleted_at IS NULL) THEN
      RETURN NULL;
    END IF;
  ELSE
    RETURN NULL;
  END IF;
  RETURN claims;
END
$function$;
ALTER FUNCTION guardian_private.verify_assertion(text) OWNER TO guardian_rls_guard;
REVOKE ALL ON FUNCTION guardian_private.verify_assertion(text) FROM PUBLIC, guardian_app, guardian_bot, guardian_worker;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION guardian_private.establish_context(assertion text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, guardian_private, public
AS $function$
DECLARE
  claims jsonb;
  v_token_id uuid;
  v_tenant uuid;
  v_actor text;
  v_expires timestamptz;
  v_current_xid bigint;
BEGIN
  claims := guardian_private.verify_assertion(assertion);
  IF claims IS NULL THEN
    RAISE EXCEPTION 'invalid, expired, replayed or unauthorized tenant assertion' USING ERRCODE = '28000';
  END IF;
  v_token_id := (claims->>'jti')::uuid;
  v_tenant := (claims->>'tenant')::uuid;
  v_actor := claims->>'actor';
  v_expires := to_timestamp((claims->>'exp')::double precision);
  v_current_xid := txid_current();
  DELETE FROM guardian_private.context_uses
  WHERE token_id IN (
    SELECT token_id FROM guardian_private.context_uses
    WHERE expires_at < clock_timestamp() - interval '1 minute'
    ORDER BY expires_at LIMIT 256
  );
  INSERT INTO guardian_private.context_uses (token_id, transaction_id, backend_pid, tenant_id, actor_id, expires_at)
  VALUES (v_token_id, v_current_xid, pg_backend_pid(), v_tenant, v_actor, v_expires)
  ON CONFLICT (token_id) DO NOTHING;
  IF NOT EXISTS (
    SELECT 1 FROM guardian_private.context_uses u
    WHERE u.token_id = v_token_id AND u.transaction_id = v_current_xid
      AND u.backend_pid = pg_backend_pid() AND u.tenant_id = v_tenant
      AND u.actor_id = v_actor AND u.expires_at = v_expires
  ) THEN
    RAISE EXCEPTION 'tenant assertion replayed in another transaction' USING ERRCODE = '28000';
  END IF;
  PERFORM set_config('guardian.context_assertion', assertion, true);
  RETURN true;
END
$function$;
ALTER FUNCTION guardian_private.establish_context(text) OWNER TO guardian_rls_guard;
REVOKE ALL ON FUNCTION guardian_private.establish_context(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guardian_private.establish_context(text) TO guardian_app, guardian_bot, guardian_worker;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION guardian_private.current_tenant_id()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, guardian_private, public
AS $function$
DECLARE
  assertion text;
  claims jsonb;
  tenant uuid;
BEGIN
  assertion := current_setting('guardian.context_assertion', true);
  IF assertion IS NULL OR assertion = '' THEN
    RETURN NULL;
  END IF;
  claims := guardian_private.verify_assertion(assertion);
  IF claims IS NULL THEN
    RETURN NULL;
  END IF;
  tenant := (claims->>'tenant')::uuid;
  IF NOT EXISTS (
    SELECT 1 FROM guardian_private.context_uses u
    WHERE u.token_id = (claims->>'jti')::uuid
      AND u.transaction_id = txid_current()
      AND u.backend_pid = pg_backend_pid()
      AND u.tenant_id = tenant
      AND u.actor_id = claims->>'actor'
      AND u.expires_at > clock_timestamp()
  ) THEN
    RETURN NULL;
  END IF;
  RETURN tenant;
END
$function$;
ALTER FUNCTION guardian_private.current_tenant_id() OWNER TO guardian_rls_guard;
REVOKE ALL ON FUNCTION guardian_private.current_tenant_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guardian_private.current_tenant_id() TO guardian_app, guardian_bot, guardian_worker;
--> statement-breakpoint

-- Replace *all* policies on tenant-bearing relations, so a pre-existing
-- permissive policy cannot OR around the authenticated boundary.
DO $policies$
DECLARE
  t text;
  p record;
BEGIN
  FOR t IN
    SELECT c.table_name FROM information_schema.columns c
    JOIN information_schema.tables tb ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name
    WHERE c.table_schema = 'public' AND tb.table_type = 'BASE TABLE' AND c.column_name = 'tenant_id'
    ORDER BY c.table_name
  LOOP
    FOR p IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = t LOOP
      EXECUTE format('DROP POLICY %I ON public.%I', p.policyname, t);
    END LOOP;
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY guardian_authenticated_tenant ON public.%I FOR ALL TO guardian_app, guardian_bot, guardian_worker USING (tenant_id = guardian_private.current_tenant_id()) WITH CHECK (tenant_id = guardian_private.current_tenant_id())',
      t
    );
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO guardian_app, guardian_bot, guardian_worker', t);
  END LOOP;
END
$policies$;
--> statement-breakpoint

DO $tenant_row$
DECLARE p record;
BEGIN
  FOR p IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'tenants' LOOP
    EXECUTE format('DROP POLICY %I ON public.tenants', p.policyname);
  END LOOP;
  ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;
  CREATE POLICY guardian_authenticated_tenant ON public.tenants
    FOR ALL TO guardian_app, guardian_bot, guardian_worker
    USING (id = guardian_private.current_tenant_id())
    WITH CHECK (id = guardian_private.current_tenant_id());
  GRANT SELECT, INSERT, UPDATE, DELETE ON public.tenants TO guardian_app, guardian_bot, guardian_worker;
END
$tenant_row$;
--> statement-breakpoint

-- Non-tenant catalogs retain their feature-specific app access; runtime roles
-- still receive no ownership, schema-owner membership or BYPASSRLS attribute.
GRANT USAGE ON SCHEMA public TO guardian_app, guardian_bot, guardian_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO guardian_app, guardian_bot, guardian_worker;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO guardian_app, guardian_bot, guardian_worker;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA guardian_private TO guardian_rls_guard;

-- Worker maintenance may remove only records beyond fixed retention windows;
-- it cannot read, revoke, or arbitrarily delete authentication records.
GRANT DELETE ON public.dashboard_sessions, public.oauth_states TO guardian_rls_guard;
GRANT SELECT (expires_at) ON public.oauth_states TO guardian_rls_guard;
CREATE OR REPLACE FUNCTION guardian_private.prune_expired_dashboard_sessions()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE deleted_count integer;
BEGIN
  DELETE FROM public.dashboard_sessions
  WHERE expires_at < clock_timestamp() - interval '7 days';
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count;
END
$function$;
ALTER FUNCTION guardian_private.prune_expired_dashboard_sessions() OWNER TO guardian_rls_guard;
REVOKE ALL ON FUNCTION guardian_private.prune_expired_dashboard_sessions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guardian_private.prune_expired_dashboard_sessions() TO guardian_worker;

CREATE OR REPLACE FUNCTION guardian_private.prune_expired_oauth_states()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE deleted_count integer;
BEGIN
  DELETE FROM public.oauth_states
  WHERE expires_at < clock_timestamp() - interval '1 hour';
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count;
END
$function$;
ALTER FUNCTION guardian_private.prune_expired_oauth_states() OWNER TO guardian_rls_guard;
REVOKE ALL ON FUNCTION guardian_private.prune_expired_oauth_states() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guardian_private.prune_expired_oauth_states() TO guardian_worker;
