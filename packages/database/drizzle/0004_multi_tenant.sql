CREATE TYPE "public"."plan_interval" AS ENUM('none', 'month', 'year');--> statement-breakpoint
CREATE TYPE "public"."subscription_source" AS ENUM('default', 'manual', 'billing', 'migration');--> statement-breakpoint
CREATE TYPE "public"."subscription_status" AS ENUM('trialing', 'active', 'past_due', 'canceled', 'suspended');--> statement-breakpoint
CREATE TYPE "public"."tenant_integration_kind" AS ENUM('discord', 'minecraft', 'billing', 'webhook');--> statement-breakpoint
CREATE TYPE "public"."tenant_member_role" AS ENUM('TENANT_OWNER', 'TENANT_ADMIN', 'TENANT_MODERATOR', 'TENANT_VIEWER');--> statement-breakpoint
CREATE TYPE "public"."tenant_member_source" AS ENUM('discord_permission', 'manual', 'platform', 'migration');--> statement-breakpoint
CREATE TYPE "public"."tenant_status" AS ENUM('active', 'suspended', 'pending_installation', 'deleted');--> statement-breakpoint
ALTER TYPE "public"."oauth_purpose" ADD VALUE 'bot_install';--> statement-breakpoint
ALTER TYPE "public"."oauth_purpose" ADD VALUE 'guild_sync';--> statement-breakpoint
CREATE TABLE "plan_entitlements" (
	"plan_id" uuid NOT NULL,
	"feature" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"limit_value" integer,
	"notes" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plan_entitlements_plan_id_feature_pk" PRIMARY KEY("plan_id","feature"),
	CONSTRAINT "plan_entitlements_limit_non_negative" CHECK ("plan_entitlements"."limit_value" IS NULL OR "plan_entitlements"."limit_value" >= 0),
	CONSTRAINT "plan_entitlements_feature_format" CHECK ("plan_entitlements"."feature" ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$')
);
--> statement-breakpoint
CREATE TABLE "plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"price_cents" integer,
	"currency" text DEFAULT 'USD' NOT NULL,
	"billing_interval" "plan_interval" DEFAULT 'month' NOT NULL,
	"is_public" boolean DEFAULT false NOT NULL,
	"self_service" boolean DEFAULT false NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"archived_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plans_code_unique" UNIQUE("code"),
	CONSTRAINT "plans_price_non_negative" CHECK ("plans"."price_cents" IS NULL OR "plans"."price_cents" >= 0),
	CONSTRAINT "plans_currency_format" CHECK ("plans"."currency" ~ '^[A-Z]{3}$')
);
--> statement-breakpoint
CREATE TABLE "tenant_audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"actor_id" text NOT NULL,
	"actor_type" text NOT NULL,
	"action" text NOT NULL,
	"target_type" text,
	"target_id" text,
	"result" text NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_audit_logs_result_check" CHECK ("tenant_audit_logs"."result" IN ('success','failure'))
);
--> statement-breakpoint
CREATE TABLE "tenant_feature_entitlements" (
	"tenant_id" uuid NOT NULL,
	"feature" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"limit_value" integer,
	"reason" text,
	"granted_by" text NOT NULL,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_feature_entitlements_tenant_id_feature_pk" PRIMARY KEY("tenant_id","feature"),
	CONSTRAINT "tenant_feature_entitlements_limit_non_negative" CHECK ("tenant_feature_entitlements"."limit_value" IS NULL OR "tenant_feature_entitlements"."limit_value" >= 0)
);
--> statement-breakpoint
CREATE TABLE "tenant_integrations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"kind" "tenant_integration_kind" NOT NULL,
	"name" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secret_ciphertext" text,
	"status" text DEFAULT 'configured' NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tenant_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"discord_id" text NOT NULL,
	"role" "tenant_member_role" NOT NULL,
	"source" "tenant_member_source" DEFAULT 'manual' NOT NULL,
	"granted_by" text,
	"reason" text,
	"verified_at" timestamp with time zone,
	"last_verified_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_members_discord_snowflake" CHECK ("tenant_members"."discord_id" ~ '^[0-9]{17,20}$')
);
--> statement-breakpoint
CREATE TABLE "tenant_settings" (
	"tenant_id" uuid NOT NULL,
	"key" text NOT NULL,
	"value" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_settings_tenant_id_key_pk" PRIMARY KEY("tenant_id","key")
);
--> statement-breakpoint
CREATE TABLE "tenant_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"plan_id" uuid NOT NULL,
	"status" "subscription_status" DEFAULT 'active' NOT NULL,
	"source" "subscription_source" DEFAULT 'default' NOT NULL,
	"current_period_start" timestamp with time zone,
	"current_period_end" timestamp with time zone,
	"cancel_at_period_end" boolean DEFAULT false NOT NULL,
	"billing_customer_ref" text,
	"billing_subscription_ref" text,
	"created_by" text,
	"canceled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tenants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"guild_id" text NOT NULL,
	"name" text,
	"icon_url" text,
	"guild_owner_discord_id" text,
	"status" "tenant_status" DEFAULT 'active' NOT NULL,
	"bot_installed" boolean DEFAULT false NOT NULL,
	"bot_permissions" text,
	"bot_joined_at" timestamp with time zone,
	"bot_last_validated_at" timestamp with time zone,
	"member_count" integer,
	"onboarding_completed_at" timestamp with time zone,
	"suspended_at" timestamp with time zone,
	"suspended_by" text,
	"suspended_reason" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "tenants_guild_id_unique" UNIQUE("guild_id"),
	CONSTRAINT "tenants_guild_snowflake" CHECK ("tenants"."guild_id" ~ '^[0-9]{17,20}$'),
	CONSTRAINT "tenants_status_deleted_consistency" CHECK (("tenants"."status" = 'deleted') = ("tenants"."deleted_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "member_verification" DROP CONSTRAINT "member_verification_discord_id_unique";--> statement-breakpoint
ALTER TABLE "achievements" DROP CONSTRAINT "achievements_key_unique";--> statement-breakpoint
ALTER TABLE "tickets" DROP CONSTRAINT "tickets_number_unique";--> statement-breakpoint
ALTER TABLE "tickets" ALTER COLUMN "number" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "economy_accounts" DROP CONSTRAINT "economy_accounts_discord_id_unique";--> statement-breakpoint
ALTER TABLE "economy_transactions" DROP CONSTRAINT "economy_transactions_idempotency_key_unique";--> statement-breakpoint
ALTER TABLE "level_profiles" DROP CONSTRAINT "level_profiles_discord_id_unique";--> statement-breakpoint
ALTER TABLE "shop_items" DROP CONSTRAINT "shop_items_name_unique";--> statement-breakpoint
ALTER TABLE "starboard_entries" DROP CONSTRAINT "starboard_entries_source_message_id_unique";--> statement-breakpoint
DROP INDEX "application_roles_active_uniq";--> statement-breakpoint
DROP INDEX "permission_assignments_active_uniq";--> statement-breakpoint
DROP INDEX "quarantine_active_uniq";--> statement-breakpoint
DROP INDEX "automod_rules_name_uniq";--> statement-breakpoint
DROP INDEX "automod_rules_enabled_idx";--> statement-breakpoint
DROP INDEX "minecraft_servers_name_uniq";--> statement-breakpoint
DROP INDEX "minecraft_servers_enabled_idx";--> statement-breakpoint
DROP INDEX "notification_config_default_uniq";--> statement-breakpoint
DROP INDEX "notification_config_target_uniq";--> statement-breakpoint
DROP INDEX "economy_transactions_discord_idx";--> statement-breakpoint
DROP INDEX "inventory_items_uniq";--> statement-breakpoint
DROP INDEX "level_profiles_leaderboard_idx";--> statement-breakpoint
DROP INDEX "member_achievements_uniq";--> statement-breakpoint
DROP INDEX "starboard_entries_author_idx";--> statement-breakpoint
DROP INDEX "channel_setup_operations_running_uniq";--> statement-breakpoint
DROP INDEX "channel_setup_operations_guild_idx";--> statement-breakpoint
DROP INDEX "managed_channels_guild_channel_uniq";--> statement-breakpoint
DROP INDEX "managed_channels_purpose_idx";--> statement-breakpoint


--> statement-breakpoint
ALTER TABLE "member_birthdays" DROP CONSTRAINT "member_birthdays_pkey";--> statement-breakpoint
ALTER TABLE "notification_routes" DROP CONSTRAINT "notification_routes_pkey";--> statement-breakpoint
--> statement-breakpoint
ALTER TABLE "application_roles" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "dashboard_sessions" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "permission_assignments" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "lockdown_snapshots" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "member_verification" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "quarantine_records" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "raid_incidents" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "risk_assessments" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "security_events" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "verification_attempts" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "verification_sessions" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "appeals" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "automod_rules" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "moderation_cases" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "moderation_evidence" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "punishments" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "warnings" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "maintenance_windows" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "minecraft_servers" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "notification_config" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "server_checks" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "server_incidents" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "uptime_aggregates" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "achievements" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "economy_accounts" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "economy_transactions" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "giveaway_entries" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "giveaways" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "inventory_items" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "level_profiles" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "member_achievements" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "member_birthdays" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "poll_votes" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "polls" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "role_config" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "scheduled_announcements" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "shop_items" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "starboard_entries" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "suggestion_votes" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "suggestions" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "temporary_roles" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "ticket_events" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "ticket_messages" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "destructive_action_approvals" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "scheduled_jobs" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "channel_setup_operations" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "managed_channels" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "notification_routes" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint

/* ------------------------------------------------------------------------- */
/* 1. Initial tenant from the single-guild installation                        */
/* ------------------------------------------------------------------------- */

INSERT INTO "plans" ("code","name","description","is_public","self_service","sort_order","created_by")
VALUES
 ('free','Free','Starter features for every Discord server.',true,true,10,'migration:0004'),
 ('pro','Pro','Advanced moderation, automation and more Minecraft servers.',true,true,20,'migration:0004'),
 ('business','Business','Raid protection, advanced analytics and higher limits.',true,true,30,'migration:0004'),
 ('enterprise','Enterprise','Unlimited limits, priority support and custom branding.',true,false,40,'migration:0004')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "plan_entitlements" ("plan_id","feature","enabled","limit_value")
SELECT p.id, v.feature, v.enabled, v.limit_value
FROM "plans" p
JOIN (VALUES
 ('free','moderation.basic',true,NULL::int),
 ('free','security.verification',true,NULL),
 ('free','minecraft.monitoring',true,NULL),
 ('free','minecraft.servers',true,1),
 ('free','minecraft.history_days',true,7),
 ('free','community.basic',true,NULL),
 ('free','tickets.support',true,NULL),
 ('free','notifications.advanced',true,NULL),
 ('pro','moderation.basic',true,NULL),
 ('pro','moderation.advanced',true,NULL),
 ('pro','moderation.automod',true,NULL),
 ('pro','security.anti_raid',true,NULL),
 ('pro','security.verification',true,NULL),
 ('pro','minecraft.monitoring',true,NULL),
 ('pro','minecraft.servers',true,5),
 ('pro','minecraft.history_days',true,90),
 ('pro','community.basic',true,NULL),
 ('pro','community.advanced',true,NULL),
 ('pro','tickets.support',true,NULL),
 ('pro','notifications.advanced',true,NULL),
 ('pro','automation',true,NULL),
 ('business','moderation.basic',true,NULL),
 ('business','moderation.advanced',true,NULL),
 ('business','moderation.automod',true,NULL),
 ('business','security.anti_raid',true,NULL),
 ('business','security.anti_raid_advanced',true,NULL),
 ('business','security.verification',true,NULL),
 ('business','minecraft.monitoring',true,NULL),
 ('business','minecraft.servers',true,15),
 ('business','minecraft.history_days',true,365),
 ('business','community.basic',true,NULL),
 ('business','community.advanced',true,NULL),
 ('business','tickets.support',true,NULL),
 ('business','notifications.advanced',true,NULL),
 ('business','automation',true,NULL),
 ('business','analytics.advanced',true,NULL),
 ('business','support.priority',true,NULL),
 ('enterprise','moderation.basic',true,NULL),
 ('enterprise','moderation.advanced',true,NULL),
 ('enterprise','moderation.automod',true,NULL),
 ('enterprise','security.anti_raid',true,NULL),
 ('enterprise','security.anti_raid_advanced',true,NULL),
 ('enterprise','security.verification',true,NULL),
 ('enterprise','minecraft.monitoring',true,NULL),
 ('enterprise','minecraft.servers',true,NULL),
 ('enterprise','minecraft.history_days',true,NULL),
 ('enterprise','community.basic',true,NULL),
 ('enterprise','community.advanced',true,NULL),
 ('enterprise','tickets.support',true,NULL),
 ('enterprise','notifications.advanced',true,NULL),
 ('enterprise','automation',true,NULL),
 ('enterprise','analytics.advanced',true,NULL),
 ('enterprise','support.priority',true,NULL),
 ('enterprise','branding.custom',true,NULL)
) AS v(plan_code, feature, enabled, limit_value) ON v.plan_code = p.code
ON CONFLICT ("plan_id","feature") DO NOTHING;

DO $migration$
DECLARE
  v_guild text;
  v_guild_name text;
  v_owner text;
  v_tenant uuid;
  v_free uuid;
  t text;
BEGIN
  SELECT guild_id, name INTO v_guild, v_guild_name FROM guild_config ORDER BY created_at LIMIT 1;
  IF v_guild IS NULL THEN
    RETURN;
  END IF;

  SELECT discord_id INTO v_owner
  FROM application_roles
  WHERE role = 'OWNER' AND revoked_at IS NULL
  ORDER BY created_at LIMIT 1;

  INSERT INTO tenants (guild_id, name, guild_owner_discord_id, status, bot_installed, bot_joined_at, created_by)
  VALUES (v_guild, v_guild_name, v_owner, 'active', true, now(), 'migration:0004')
  ON CONFLICT (guild_id) DO NOTHING;
  SELECT id INTO v_tenant FROM tenants WHERE guild_id = v_guild;

  -- Every existing row belonged to the one guild.
  FOREACH t IN ARRAY ARRAY[
    'lockdown_snapshots',
    'member_verification',
    'quarantine_records',
    'raid_incidents',
    'risk_assessments',
    'security_events',
    'verification_attempts',
    'verification_sessions',
    'appeals',
    'automod_rules',
    'moderation_cases',
    'moderation_evidence',
    'punishments',
    'warnings',
    'maintenance_windows',
    'minecraft_servers',
    'notification_config',
    'server_checks',
    'server_incidents',
    'uptime_aggregates',
    'achievements',
    'economy_accounts',
    'economy_transactions',
    'events',
    'giveaway_entries',
    'giveaways',
    'inventory_items',
    'level_profiles',
    'member_achievements',
    'member_birthdays',
    'poll_votes',
    'polls',
    'role_config',
    'scheduled_announcements',
    'shop_items',
    'starboard_entries',
    'suggestion_votes',
    'suggestions',
    'temporary_roles',
    'ticket_events',
    'ticket_messages',
    'tickets',
    'channel_setup_operations',
    'managed_channels',
    'notification_routes'
  ] LOOP
    EXECUTE format('UPDATE %I SET tenant_id = $1 WHERE tenant_id IS NULL', t) USING v_tenant;
  END LOOP;

  -- Global staff roles stay platform-level; guild roles belong to the tenant.
  UPDATE application_roles SET tenant_id = v_tenant WHERE tenant_id IS NULL AND role <> 'OWNER';
  UPDATE permission_assignments SET tenant_id = v_tenant
    WHERE tenant_id IS NULL AND (v_owner IS NULL OR discord_id <> v_owner);

  -- Legacy application roles become tenant memberships (highest role wins).
  INSERT INTO tenant_members (tenant_id, discord_id, role, source, granted_by, reason, verified_at)
  SELECT v_tenant, a.discord_id,
         CASE a.rank
           WHEN 4 THEN 'TENANT_ADMIN'::tenant_member_role
           WHEN 3 THEN 'TENANT_MODERATOR'::tenant_member_role
           WHEN 2 THEN 'TENANT_MODERATOR'::tenant_member_role
           ELSE 'TENANT_VIEWER'::tenant_member_role
         END,
         'migration'::tenant_member_source, 'migration:0004', 'Migrated legacy application role', now()
  FROM (
    SELECT discord_id,
           max(CASE role
                 WHEN 'ADMINISTRATOR' THEN 4
                 WHEN 'HEAD_MODERATOR' THEN 3
                 WHEN 'MODERATOR' THEN 2
                 WHEN 'SUPPORT' THEN 1
                 ELSE 0 END) AS rank
    FROM application_roles
    WHERE tenant_id = v_tenant AND revoked_at IS NULL AND role <> 'OWNER'
    GROUP BY discord_id
  ) a
  WHERE a.rank > 0
  ON CONFLICT DO NOTHING;

  IF v_owner IS NOT NULL THEN
    INSERT INTO tenant_members (tenant_id, discord_id, role, source, granted_by, reason, verified_at)
    VALUES (v_tenant, v_owner, 'TENANT_OWNER', 'migration', 'migration:0004', 'Migrated guild owner', now())
    ON CONFLICT DO NOTHING;
  END IF;

  -- Existing per-guild settings move from app_settings into tenant_settings.
  INSERT INTO tenant_settings (tenant_id, key, value, version, updated_by, created_at, updated_at)
  SELECT v_tenant, key, value, version, updated_by, created_at, updated_at FROM app_settings
  ON CONFLICT (tenant_id, key) DO NOTHING;
  DELETE FROM app_settings;

  -- Existing guild audit trail becomes tenant-visible.
  UPDATE audit_logs SET tenant_id = v_tenant WHERE tenant_id IS NULL;

  -- Give the migrated tenant the free plan.
  SELECT id INTO v_free FROM plans WHERE code = 'free';
  INSERT INTO tenant_subscriptions (tenant_id, plan_id, status, source, created_by)
  VALUES (v_tenant, v_free, 'active', 'migration', 'migration:0004')
  ON CONFLICT DO NOTHING;
END
$migration$;
--> statement-breakpoint
ALTER TABLE "lockdown_snapshots" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "member_verification" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "quarantine_records" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "raid_incidents" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "risk_assessments" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "security_events" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "verification_attempts" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "verification_sessions" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "appeals" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "automod_rules" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "moderation_cases" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "moderation_evidence" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "punishments" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "warnings" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "maintenance_windows" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "minecraft_servers" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_config" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "server_checks" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "server_incidents" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "uptime_aggregates" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "achievements" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "economy_accounts" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "economy_transactions" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "events" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "giveaway_entries" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "giveaways" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "inventory_items" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "level_profiles" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "member_achievements" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "member_birthdays" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "poll_votes" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "polls" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "role_config" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "scheduled_announcements" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_items" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "starboard_entries" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "suggestion_votes" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "suggestions" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "temporary_roles" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "ticket_events" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "ticket_messages" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "tickets" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "channel_setup_operations" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "managed_channels" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_routes" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
--> statement-breakpoint
ALTER TABLE "member_birthdays" ADD CONSTRAINT "member_birthdays_tenant_id_discord_id_pk" PRIMARY KEY("tenant_id","discord_id");--> statement-breakpoint
ALTER TABLE "notification_routes" ADD CONSTRAINT "notification_routes_tenant_id_category_pk" PRIMARY KEY("tenant_id","category");--> statement-breakpoint
ALTER TABLE "member_birthdays" ADD CONSTRAINT "member_birthdays_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_routes" ADD CONSTRAINT "notification_routes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_entitlements" ADD CONSTRAINT "plan_entitlements_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_audit_logs" ADD CONSTRAINT "tenant_audit_logs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_feature_entitlements" ADD CONSTRAINT "tenant_feature_entitlements_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_integrations" ADD CONSTRAINT "tenant_integrations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_members" ADD CONSTRAINT "tenant_members_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_settings" ADD CONSTRAINT "tenant_settings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_subscriptions" ADD CONSTRAINT "tenant_subscriptions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_subscriptions" ADD CONSTRAINT "tenant_subscriptions_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "plans_public_idx" ON "plans" USING btree ("is_public","sort_order");--> statement-breakpoint
CREATE INDEX "tenant_audit_logs_tenant_idx" ON "tenant_audit_logs" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "tenant_audit_logs_action_idx" ON "tenant_audit_logs" USING btree ("tenant_id","action","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "tenant_integrations_name_uniq" ON "tenant_integrations" USING btree ("tenant_id","kind","name");--> statement-breakpoint
CREATE INDEX "tenant_integrations_tenant_idx" ON "tenant_integrations" USING btree ("tenant_id","kind");--> statement-breakpoint
CREATE UNIQUE INDEX "tenant_members_active_uniq" ON "tenant_members" USING btree ("tenant_id","discord_id") WHERE "tenant_members"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "tenant_members_discord_idx" ON "tenant_members" USING btree ("discord_id","revoked_at");--> statement-breakpoint
CREATE INDEX "tenant_members_tenant_idx" ON "tenant_members" USING btree ("tenant_id","role");--> statement-breakpoint
CREATE UNIQUE INDEX "tenant_subscriptions_active_uniq" ON "tenant_subscriptions" USING btree ("tenant_id") WHERE "tenant_subscriptions"."status" IN ('trialing','active','past_due');--> statement-breakpoint
CREATE INDEX "tenant_subscriptions_plan_idx" ON "tenant_subscriptions" USING btree ("plan_id","status");--> statement-breakpoint
CREATE INDEX "tenants_status_idx" ON "tenants" USING btree ("status","deleted_at");--> statement-breakpoint
CREATE INDEX "tenants_guild_idx" ON "tenants" USING btree ("guild_id");--> statement-breakpoint
ALTER TABLE "application_roles" ADD CONSTRAINT "application_roles_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dashboard_sessions" ADD CONSTRAINT "dashboard_sessions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "permission_assignments" ADD CONSTRAINT "permission_assignments_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lockdown_snapshots" ADD CONSTRAINT "lockdown_snapshots_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_verification" ADD CONSTRAINT "member_verification_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quarantine_records" ADD CONSTRAINT "quarantine_records_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "raid_incidents" ADD CONSTRAINT "raid_incidents_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_assessments" ADD CONSTRAINT "risk_assessments_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "security_events" ADD CONSTRAINT "security_events_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_attempts" ADD CONSTRAINT "verification_attempts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_sessions" ADD CONSTRAINT "verification_sessions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appeals" ADD CONSTRAINT "appeals_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automod_rules" ADD CONSTRAINT "automod_rules_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "moderation_cases" ADD CONSTRAINT "moderation_cases_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "moderation_evidence" ADD CONSTRAINT "moderation_evidence_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "punishments" ADD CONSTRAINT "punishments_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warnings" ADD CONSTRAINT "warnings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_windows" ADD CONSTRAINT "maintenance_windows_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "minecraft_servers" ADD CONSTRAINT "minecraft_servers_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_config" ADD CONSTRAINT "notification_config_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_checks" ADD CONSTRAINT "server_checks_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_incidents" ADD CONSTRAINT "server_incidents_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uptime_aggregates" ADD CONSTRAINT "uptime_aggregates_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "achievements" ADD CONSTRAINT "achievements_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "economy_accounts" ADD CONSTRAINT "economy_accounts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "economy_transactions" ADD CONSTRAINT "economy_transactions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "giveaway_entries" ADD CONSTRAINT "giveaway_entries_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "giveaways" ADD CONSTRAINT "giveaways_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_items" ADD CONSTRAINT "inventory_items_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "level_profiles" ADD CONSTRAINT "level_profiles_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_achievements" ADD CONSTRAINT "member_achievements_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poll_votes" ADD CONSTRAINT "poll_votes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "polls" ADD CONSTRAINT "polls_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_config" ADD CONSTRAINT "role_config_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduled_announcements" ADD CONSTRAINT "scheduled_announcements_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_items" ADD CONSTRAINT "shop_items_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "starboard_entries" ADD CONSTRAINT "starboard_entries_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "suggestion_votes" ADD CONSTRAINT "suggestion_votes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "suggestions" ADD CONSTRAINT "suggestions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "temporary_roles" ADD CONSTRAINT "temporary_roles_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_events" ADD CONSTRAINT "ticket_events_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_messages" ADD CONSTRAINT "ticket_messages_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "destructive_action_approvals" ADD CONSTRAINT "destructive_action_approvals_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduled_jobs" ADD CONSTRAINT "scheduled_jobs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_setup_operations" ADD CONSTRAINT "channel_setup_operations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "managed_channels" ADD CONSTRAINT "managed_channels_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "member_verification_discord_uniq" ON "member_verification" USING btree ("tenant_id","discord_id");--> statement-breakpoint
CREATE INDEX "member_verification_tenant_idx" ON "member_verification" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "moderation_cases_tenant_idx" ON "moderation_cases" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "achievements_tenant_key_uniq" ON "achievements" USING btree ("tenant_id","key");--> statement-breakpoint
CREATE UNIQUE INDEX "economy_accounts_tenant_discord_uniq" ON "economy_accounts" USING btree ("tenant_id","discord_id");--> statement-breakpoint
CREATE UNIQUE INDEX "economy_transactions_idempotency_uniq" ON "economy_transactions" USING btree ("tenant_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "level_profiles_tenant_discord_uniq" ON "level_profiles" USING btree ("tenant_id","discord_id");--> statement-breakpoint
CREATE UNIQUE INDEX "shop_items_tenant_name_uniq" ON "shop_items" USING btree ("tenant_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "tickets_tenant_number_uniq" ON "tickets" USING btree ("tenant_id","number");--> statement-breakpoint
CREATE OR REPLACE FUNCTION "public"."assign_ticket_number"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF NEW."number" IS NULL THEN
    -- Serialise numbering per tenant; MAX+1 is safe while the transaction lock is held.
    PERFORM pg_advisory_xact_lock(hashtext('guardian.tickets'), hashtext(NEW."tenant_id"::text));
    SELECT COALESCE(MAX("number"), 0) + 1 INTO NEW."number"
      FROM "public"."tickets" WHERE "tenant_id" = NEW."tenant_id";
  END IF;
  RETURN NEW;
END;
$fn$;--> statement-breakpoint
CREATE TRIGGER "tickets_assign_number" BEFORE INSERT ON "tickets"
  FOR EACH ROW EXECUTE FUNCTION "public"."assign_ticket_number"();
--> statement-breakpoint
CREATE UNIQUE INDEX "starboard_entries_tenant_message_uniq" ON "starboard_entries" USING btree ("tenant_id","source_message_id");--> statement-breakpoint
CREATE INDEX "audit_logs_tenant_idx" ON "audit_logs" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "notification_deliveries_tenant_idx" ON "notification_deliveries" USING btree ("tenant_id","status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "application_roles_active_uniq" ON "application_roles" USING btree ("tenant_id","discord_id","role") WHERE "application_roles"."revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "permission_assignments_active_uniq" ON "permission_assignments" USING btree ("tenant_id","discord_id","permission") WHERE "permission_assignments"."revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "quarantine_active_uniq" ON "quarantine_records" USING btree ("tenant_id","discord_id") WHERE "quarantine_records"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "automod_rules_name_uniq" ON "automod_rules" USING btree ("tenant_id","name");--> statement-breakpoint
CREATE INDEX "automod_rules_enabled_idx" ON "automod_rules" USING btree ("tenant_id","enabled");--> statement-breakpoint
CREATE UNIQUE INDEX "minecraft_servers_name_uniq" ON "minecraft_servers" USING btree ("tenant_id","name") WHERE "minecraft_servers"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "minecraft_servers_enabled_idx" ON "minecraft_servers" USING btree ("tenant_id","enabled","status");--> statement-breakpoint
CREATE UNIQUE INDEX "notification_config_default_uniq" ON "notification_config" USING btree ("tenant_id","target_type") WHERE "notification_config"."target_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "notification_config_target_uniq" ON "notification_config" USING btree ("tenant_id","target_type","target_id") WHERE "notification_config"."target_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "economy_transactions_discord_idx" ON "economy_transactions" USING btree ("tenant_id","discord_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_items_uniq" ON "inventory_items" USING btree ("tenant_id","discord_id","item_id");--> statement-breakpoint
CREATE INDEX "level_profiles_leaderboard_idx" ON "level_profiles" USING btree ("tenant_id","level","xp");--> statement-breakpoint
CREATE UNIQUE INDEX "member_achievements_uniq" ON "member_achievements" USING btree ("tenant_id","discord_id","achievement_id");--> statement-breakpoint
CREATE INDEX "starboard_entries_author_idx" ON "starboard_entries" USING btree ("tenant_id","author_discord_id");--> statement-breakpoint
CREATE UNIQUE INDEX "channel_setup_operations_running_uniq" ON "channel_setup_operations" USING btree ("tenant_id") WHERE "channel_setup_operations"."status" = 'running';--> statement-breakpoint
CREATE INDEX "channel_setup_operations_guild_idx" ON "channel_setup_operations" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "managed_channels_guild_channel_uniq" ON "managed_channels" USING btree ("tenant_id","channel_id");--> statement-breakpoint
CREATE INDEX "managed_channels_purpose_idx" ON "managed_channels" USING btree ("tenant_id","purpose");
