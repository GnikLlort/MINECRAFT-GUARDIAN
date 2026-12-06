-- Authorized first-tenant bootstrap for authenticated dashboard installation
-- and the Discord gateway's GuildCreate event. The capability is executable
-- only by the service login; it validates a live dashboard session for app
-- requests and commits tenant, owner membership, initial plan and audit rows in
-- one statement/transaction.
SET ROLE guardian_schema_owner;
--> statement-breakpoint

GRANT SELECT, INSERT, UPDATE ON public.tenants TO guardian_rls_guard;
GRANT SELECT, INSERT, UPDATE ON public.tenant_members TO guardian_rls_guard;
GRANT SELECT, INSERT ON public.tenant_subscriptions TO guardian_rls_guard;
GRANT SELECT ON public.plans TO guardian_rls_guard;
GRANT INSERT ON public.tenant_audit_logs, public.audit_logs TO guardian_rls_guard;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION guardian_private.bootstrap_tenant(
  p_guild_id text,
  p_name text,
  p_icon_url text,
  p_owner_discord_id text,
  p_actor_id text,
  p_session_id uuid,
  p_bot_permissions text,
  p_ip_address text DEFAULT NULL,
  p_user_agent text DEFAULT NULL
)
RETURNS TABLE(bootstrapped_tenant_id uuid, created boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, guardian_private, public
AS $function$
DECLARE
  v_tenant public.tenants%ROWTYPE;
  v_plan_id uuid;
  v_created boolean := false;
  v_actor_type public.audit_actor_type;
  v_action text;
BEGIN
  IF session_user NOT IN ('guardian_app', 'guardian_bot') THEN
    RAISE EXCEPTION 'tenant bootstrap requires a dashboard or bot runtime login' USING ERRCODE = '42501';
  END IF;
  IF p_guild_id IS NULL OR p_guild_id !~ '^[0-9]{17,20}$'
     OR p_owner_discord_id IS NULL OR p_owner_discord_id !~ '^[0-9]{17,20}$'
     OR p_name IS NULL OR length(btrim(p_name)) NOT BETWEEN 1 AND 100
     OR p_actor_id IS NULL OR length(p_actor_id) > 128
     OR (p_bot_permissions IS NOT NULL AND p_bot_permissions !~ '^[0-9]+$')
     OR (p_ip_address IS NOT NULL AND length(p_ip_address) > 128)
     OR (p_user_agent IS NOT NULL AND length(p_user_agent) > 1000) THEN
    RAISE EXCEPTION 'invalid tenant bootstrap input' USING ERRCODE = '22023';
  END IF;

  IF session_user = 'guardian_app' THEN
    IF p_session_id IS NULL OR p_actor_id !~ '^[0-9]{17,20}$'
       OR NOT EXISTS (
         SELECT 1
         FROM public.dashboard_sessions s
         JOIN public.users u ON u.id = s.user_id AND u.discord_id = s.discord_id
         WHERE s.id = p_session_id AND s.discord_id = p_actor_id
           AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
           AND u.deleted_at IS NULL
       ) THEN
      RAISE EXCEPTION 'tenant bootstrap requires the active initiating dashboard session' USING ERRCODE = '28000';
    END IF;
    v_actor_type := 'discord_user';
  ELSE
    IF p_actor_id <> 'system:bot' OR p_session_id IS NOT NULL THEN
      RAISE EXCEPTION 'bot tenant bootstrap requires the gateway service identity' USING ERRCODE = '28000';
    END IF;
    v_actor_type := 'system';
  END IF;

  -- Serializes simultaneous callbacks and GuildCreate events for one guild.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_guild_id, 0));
  SELECT t.* INTO v_tenant FROM public.tenants AS t WHERE t.guild_id = p_guild_id FOR UPDATE;
  IF FOUND THEN
    IF v_tenant.status = 'deleted' OR v_tenant.deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'deleted tenant cannot be reinstalled' USING ERRCODE = '55000';
    END IF;
    UPDATE public.tenants
    SET name = btrim(p_name),
        icon_url = p_icon_url,
        guild_owner_discord_id = p_owner_discord_id,
        bot_installed = true,
        bot_permissions = p_bot_permissions,
        bot_joined_at = clock_timestamp(),
        bot_last_validated_at = clock_timestamp(),
        updated_at = clock_timestamp()
    WHERE id = v_tenant.id
    RETURNING * INTO v_tenant;
  ELSE
    INSERT INTO public.tenants (
      guild_id, name, icon_url, guild_owner_discord_id, status, bot_installed,
      bot_permissions, bot_joined_at, bot_last_validated_at, created_by
    ) VALUES (
      p_guild_id, btrim(p_name), p_icon_url, p_owner_discord_id, 'active', true,
      p_bot_permissions, clock_timestamp(), clock_timestamp(), p_actor_id
    ) RETURNING * INTO v_tenant;
    v_created := true;
  END IF;

  INSERT INTO public.tenant_members (
    tenant_id, discord_id, role, source, granted_by, reason, verified_at, last_verified_at
  ) VALUES (
    v_tenant.id, p_owner_discord_id, 'TENANT_OWNER', 'discord_permission', p_actor_id,
    'Discord guild ownership verified by the authenticated installation flow',
    clock_timestamp(), clock_timestamp()
  )
  ON CONFLICT (tenant_id, discord_id) WHERE revoked_at IS NULL
  DO UPDATE SET
    role = 'TENANT_OWNER',
    source = 'discord_permission',
    granted_by = EXCLUDED.granted_by,
    reason = EXCLUDED.reason,
    verified_at = COALESCE(tenant_members.verified_at, EXCLUDED.verified_at),
    last_verified_at = EXCLUDED.last_verified_at,
    updated_at = clock_timestamp();

  IF NOT EXISTS (
    SELECT 1 FROM public.tenant_subscriptions s
    WHERE s.tenant_id = v_tenant.id AND s.status IN ('trialing', 'active', 'past_due')
  ) THEN
    SELECT p.id INTO v_plan_id FROM public.plans p
    WHERE p.code = 'free' AND p.archived_at IS NULL;
    IF v_plan_id IS NULL THEN
      RAISE EXCEPTION 'the required free plan is not configured' USING ERRCODE = '55000';
    END IF;
    INSERT INTO public.tenant_subscriptions (tenant_id, plan_id, status, source, created_by)
    VALUES (v_tenant.id, v_plan_id, 'active', 'default', p_actor_id);
  END IF;

  v_action := CASE WHEN v_created THEN 'tenant.created' ELSE 'tenant.bot_joined' END;
  INSERT INTO public.tenant_audit_logs (
    tenant_id, actor_id, actor_type, action, target_type, target_id, result,
    metadata, ip_address, user_agent
  ) VALUES (
    v_tenant.id, p_actor_id, v_actor_type::text, v_action, 'tenant', v_tenant.id::text, 'success',
    jsonb_build_object('guildId', p_guild_id, 'created', v_created), p_ip_address, p_user_agent
  );
  INSERT INTO public.audit_logs (
    tenant_id, actor_id, actor_type, action, target_type, target_id, result,
    metadata, ip_address, user_agent
  ) VALUES (
    v_tenant.id, p_actor_id, v_actor_type, v_action, 'tenant', v_tenant.id::text, 'success',
    jsonb_build_object('guildId', p_guild_id, 'created', v_created), p_ip_address, p_user_agent
  );

  RETURN QUERY SELECT v_tenant.id, v_created;
END
$function$;
ALTER FUNCTION guardian_private.bootstrap_tenant(text, text, text, text, text, uuid, text, text, text)
  OWNER TO guardian_rls_guard;
REVOKE ALL ON FUNCTION guardian_private.bootstrap_tenant(text, text, text, text, text, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guardian_private.bootstrap_tenant(text, text, text, text, text, uuid, text, text, text)
  TO guardian_app, guardian_bot;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION guardian_private.record_bot_removal(p_guild_id text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, guardian_private, public
AS $function$
DECLARE
  v_tenant public.tenants%ROWTYPE;
BEGIN
  IF session_user <> 'guardian_bot' THEN
    RAISE EXCEPTION 'bot removal recording requires guardian_bot' USING ERRCODE = '42501';
  END IF;
  IF p_guild_id IS NULL OR p_guild_id !~ '^[0-9]{17,20}$' THEN
    RAISE EXCEPTION 'invalid Discord guild id' USING ERRCODE = '22023';
  END IF;
  UPDATE public.tenants
  SET bot_installed = false, bot_joined_at = NULL, bot_last_validated_at = clock_timestamp(), updated_at = clock_timestamp()
  WHERE guild_id = p_guild_id AND status <> 'deleted' AND deleted_at IS NULL
  RETURNING * INTO v_tenant;
  IF NOT FOUND THEN RETURN NULL; END IF;

  INSERT INTO public.tenant_audit_logs (
    tenant_id, actor_id, actor_type, action, target_type, target_id, result, metadata
  ) VALUES (
    v_tenant.id, 'system:bot', 'system', 'tenant.bot_removed', 'tenant', v_tenant.id::text,
    'success', jsonb_build_object('guildId', p_guild_id)
  );
  INSERT INTO public.audit_logs (
    tenant_id, actor_id, actor_type, action, target_type, target_id, result, metadata
  ) VALUES (
    v_tenant.id, 'system:bot', 'system', 'tenant.bot_removed', 'tenant', v_tenant.id::text,
    'success', jsonb_build_object('guildId', p_guild_id)
  );
  RETURN v_tenant.id;
END
$function$;
ALTER FUNCTION guardian_private.record_bot_removal(text) OWNER TO guardian_rls_guard;
REVOKE ALL ON FUNCTION guardian_private.record_bot_removal(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guardian_private.record_bot_removal(text) TO guardian_bot;
--> statement-breakpoint
