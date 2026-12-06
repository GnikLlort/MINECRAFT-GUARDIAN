-- Narrow catalog capabilities for runtime services that must resolve a tenant
-- before an authenticated tenant assertion can exist. These functions expose
-- only routing metadata and verify the actual PostgreSQL login.
SET ROLE guardian_schema_owner;
--> statement-breakpoint

GRANT SELECT ON public.tenants, public.minecraft_servers TO guardian_rls_guard;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION guardian_private.discover_bot_tenant(p_guild_id text)
RETURNS TABLE(id uuid, guild_id text, status public.tenant_status)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, guardian_private, public
AS $function$
BEGIN
  IF session_user <> 'guardian_bot' THEN
    RAISE EXCEPTION 'bot tenant discovery requires guardian_bot' USING ERRCODE = '42501';
  END IF;
  IF p_guild_id IS NULL OR p_guild_id !~ '^[0-9]{17,20}$' THEN
    RAISE EXCEPTION 'invalid Discord guild id' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT t.id, t.guild_id, t.status
  FROM public.tenants AS t
  WHERE t.guild_id = p_guild_id AND t.deleted_at IS NULL AND t.status <> 'deleted';
END
$function$;
ALTER FUNCTION guardian_private.discover_bot_tenant(text) OWNER TO guardian_rls_guard;
REVOKE ALL ON FUNCTION guardian_private.discover_bot_tenant(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guardian_private.discover_bot_tenant(text) TO guardian_bot;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION guardian_private.list_active_worker_tenants()
RETURNS TABLE(id uuid, guild_id text, name text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, guardian_private, public
AS $function$
BEGIN
  IF session_user <> 'guardian_worker' THEN
    RAISE EXCEPTION 'worker tenant discovery requires guardian_worker' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT t.id, t.guild_id, t.name
  FROM public.tenants AS t
  WHERE t.status = 'active' AND t.deleted_at IS NULL
  ORDER BY t.created_at ASC;
END
$function$;
ALTER FUNCTION guardian_private.list_active_worker_tenants() OWNER TO guardian_rls_guard;
REVOKE ALL ON FUNCTION guardian_private.list_active_worker_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guardian_private.list_active_worker_tenants() TO guardian_worker;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION guardian_private.get_active_worker_tenant(p_tenant_id uuid)
RETURNS TABLE(id uuid, guild_id text, name text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, guardian_private, public
AS $function$
BEGIN
  IF session_user <> 'guardian_worker' THEN
    RAISE EXCEPTION 'worker tenant discovery requires guardian_worker' USING ERRCODE = '42501';
  END IF;
  IF p_tenant_id IS NULL THEN
    RAISE EXCEPTION 'tenant id is required' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT t.id, t.guild_id, t.name
  FROM public.tenants AS t
  WHERE t.id = p_tenant_id AND t.status = 'active' AND t.deleted_at IS NULL;
END
$function$;
ALTER FUNCTION guardian_private.get_active_worker_tenant(uuid) OWNER TO guardian_rls_guard;
REVOKE ALL ON FUNCTION guardian_private.get_active_worker_tenant(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guardian_private.get_active_worker_tenant(uuid) TO guardian_worker;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION guardian_private.resolve_worker_server_scope(p_server_id uuid)
RETURNS TABLE(tenant_id uuid, guild_id text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, guardian_private, public
AS $function$
BEGIN
  IF session_user <> 'guardian_worker' THEN
    RAISE EXCEPTION 'worker server discovery requires guardian_worker' USING ERRCODE = '42501';
  END IF;
  IF p_server_id IS NULL THEN
    RAISE EXCEPTION 'server id is required' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT s.tenant_id, t.guild_id
  FROM public.minecraft_servers AS s
  JOIN public.tenants AS t ON t.id = s.tenant_id
  WHERE s.id = p_server_id
    AND s.deleted_at IS NULL
    AND t.status = 'active'
    AND t.deleted_at IS NULL;
END
$function$;
ALTER FUNCTION guardian_private.resolve_worker_server_scope(uuid) OWNER TO guardian_rls_guard;
REVOKE ALL ON FUNCTION guardian_private.resolve_worker_server_scope(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guardian_private.resolve_worker_server_scope(uuid) TO guardian_worker;
--> statement-breakpoint
