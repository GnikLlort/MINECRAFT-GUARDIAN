CREATE TYPE "public"."app_role" AS ENUM('OWNER', 'ADMINISTRATOR', 'HEAD_MODERATOR', 'MODERATOR', 'SUPPORT', 'MEMBER');--> statement-breakpoint
CREATE TYPE "public"."oauth_purpose" AS ENUM('dashboard_login', 'verification');--> statement-breakpoint
CREATE TYPE "public"."permission_effect" AS ENUM('allow', 'deny');--> statement-breakpoint
CREATE TYPE "public"."lockdown_status" AS ENUM('active', 'released');--> statement-breakpoint
CREATE TYPE "public"."quarantine_status" AS ENUM('active', 'released', 'expired');--> statement-breakpoint
CREATE TYPE "public"."raid_status" AS ENUM('active', 'mitigated', 'resolved');--> statement-breakpoint
CREATE TYPE "public"."raid_type" AS ENUM('join_flood', 'mass_leave', 'mass_ban', 'mass_kick', 'spam_wave', 'suspicious_admin', 'other');--> statement-breakpoint
CREATE TYPE "public"."security_severity" AS ENUM('low', 'medium', 'high', 'critical');--> statement-breakpoint
CREATE TYPE "public"."verification_session_status" AS ENUM('pending', 'oauth_completed', 'completed', 'expired', 'revoked');--> statement-breakpoint
CREATE TYPE "public"."verification_status" AS ENUM('pending', 'verified', 'failed', 'quarantined', 'released', 'expired', 'staff_review');--> statement-breakpoint
CREATE TYPE "public"."appeal_status" AS ENUM('none', 'pending', 'approved', 'denied');--> statement-breakpoint
CREATE TYPE "public"."automod_action" AS ENUM('log_only', 'delete', 'warn', 'timeout', 'kick');--> statement-breakpoint
CREATE TYPE "public"."automod_rule_type" AS ENUM('spam', 'flood', 'phishing', 'invite', 'mention', 'banned_word', 'repeated_message', 'caps', 'scam_phrase', 'suspicious_link', 'attachment');--> statement-breakpoint
CREATE TYPE "public"."case_action" AS ENUM('warn', 'timeout', 'untimeout', 'kick', 'ban', 'unban', 'purge', 'lock', 'unlock', 'slowmode', 'note', 'quarantine', 'release');--> statement-breakpoint
CREATE TYPE "public"."case_source" AS ENUM('manual', 'automod', 'system');--> statement-breakpoint
CREATE TYPE "public"."punishment_status" AS ENUM('active', 'expired', 'revoked', 'completed');--> statement-breakpoint
CREATE TYPE "public"."punishment_type" AS ENUM('timeout', 'ban', 'kick', 'quarantine');--> statement-breakpoint
CREATE TYPE "public"."warning_severity" AS ENUM('minor', 'moderate', 'severe');--> statement-breakpoint
CREATE TYPE "public"."aggregate_granularity" AS ENUM('hourly', 'daily', 'weekly', 'monthly');--> statement-breakpoint
CREATE TYPE "public"."incident_status" AS ENUM('open', 'resolved');--> statement-breakpoint
CREATE TYPE "public"."server_edition" AS ENUM('java', 'bedrock');--> statement-breakpoint
CREATE TYPE "public"."server_status" AS ENUM('unknown', 'online', 'offline');--> statement-breakpoint
CREATE TYPE "public"."server_transport" AS ENUM('auto', 'tcp', 'raknet', 'nethernet');--> statement-breakpoint
CREATE TYPE "public"."announcement_status" AS ENUM('pending', 'sent', 'cancelled', 'failed');--> statement-breakpoint
CREATE TYPE "public"."economy_tx_type" AS ENUM('daily', 'weekly', 'transfer_in', 'transfer_out', 'shop_purchase', 'admin_adjust', 'reward', 'refund');--> statement-breakpoint
CREATE TYPE "public"."event_status" AS ENUM('scheduled', 'active', 'completed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."giveaway_status" AS ENUM('scheduled', 'active', 'ended', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."poll_status" AS ENUM('draft', 'active', 'closed');--> statement-breakpoint
CREATE TYPE "public"."role_config_type" AS ENUM('auto', 'reaction', 'button', 'menu', 'temporary');--> statement-breakpoint
CREATE TYPE "public"."shop_item_type" AS ENUM('role', 'cosmetic', 'perk');--> statement-breakpoint
CREATE TYPE "public"."suggestion_status" AS ENUM('pending', 'approved', 'denied', 'considered', 'implemented');--> statement-breakpoint
CREATE TYPE "public"."temp_role_status" AS ENUM('active', 'expired', 'removed');--> statement-breakpoint
CREATE TYPE "public"."ticket_status" AS ENUM('open', 'claimed', 'closed', 'archived');--> statement-breakpoint
CREATE TYPE "public"."ticket_type" AS ENUM('general', 'technical', 'player_report', 'ban_appeal', 'staff_application', 'admin_support');--> statement-breakpoint
CREATE TYPE "public"."approval_status" AS ENUM('pending', 'approved', 'denied', 'expired');--> statement-breakpoint
CREATE TYPE "public"."audit_actor_type" AS ENUM('discord_user', 'system', 'console', 'anonymous');--> statement-breakpoint
CREATE TYPE "public"."audit_result" AS ENUM('success', 'failure');--> statement-breakpoint
CREATE TYPE "public"."backup_status" AS ENUM('in_progress', 'completed', 'failed', 'verified', 'deleted');--> statement-breakpoint
CREATE TYPE "public"."delivery_status" AS ENUM('pending', 'sent', 'failed', 'skipped');--> statement-breakpoint
CREATE TYPE "public"."health_status" AS ENUM('healthy', 'degraded', 'down');--> statement-breakpoint
CREATE TABLE "app_settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "application_roles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"discord_id" text NOT NULL,
	"role" "app_role" NOT NULL,
	"assigned_by" text NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" text
);
--> statement-breakpoint
CREATE TABLE "dashboard_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"token_hash" text NOT NULL,
	"user_id" uuid NOT NULL,
	"discord_id" text NOT NULL,
	"csrf_token" text NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_active_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_reason" text,
	CONSTRAINT "dashboard_sessions_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "guild_config" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"guild_id" text NOT NULL,
	"name" text,
	"bot_joined_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "guild_config_guild_id_unique" UNIQUE("guild_id")
);
--> statement-breakpoint
CREATE TABLE "oauth_states" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"state_hash" text NOT NULL,
	"purpose" "oauth_purpose" NOT NULL,
	"redirect_path" text,
	"verification_session_id" uuid,
	"ip_address" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "oauth_states_state_hash_unique" UNIQUE("state_hash")
);
--> statement-breakpoint
CREATE TABLE "permission_assignments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"discord_id" text NOT NULL,
	"permission" text NOT NULL,
	"effect" "permission_effect" NOT NULL,
	"assigned_by" text NOT NULL,
	"reason" text,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" text
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"discord_id" text NOT NULL,
	"username" text,
	"global_name" text,
	"avatar_url" text,
	"is_bot" boolean DEFAULT false NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone,
	"last_login_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "users_discord_id_unique" UNIQUE("discord_id")
);
--> statement-breakpoint
CREATE TABLE "lockdown_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"guild_id" text NOT NULL,
	"raid_incident_id" uuid,
	"status" "lockdown_status" DEFAULT 'active' NOT NULL,
	"reason" text NOT NULL,
	"triggered_by" text NOT NULL,
	"triggered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_by" text,
	"released_at" timestamp with time zone,
	"release_notes" text,
	"overwrites" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "member_verification" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"guild_id" text NOT NULL,
	"discord_id" text NOT NULL,
	"status" "verification_status" DEFAULT 'pending' NOT NULL,
	"joined_at" timestamp with time zone NOT NULL,
	"account_created_at" timestamp with time zone NOT NULL,
	"account_age_hours" integer NOT NULL,
	"initial_risk_score" integer DEFAULT 0 NOT NULL,
	"final_risk_score" integer,
	"risk_action" text,
	"verified_at" timestamp with time zone,
	"verified_role_granted" boolean DEFAULT false NOT NULL,
	"verification_method" text,
	"decision_reason" text,
	"reviewed_by" text,
	"reviewed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "member_verification_discord_id_unique" UNIQUE("discord_id")
);
--> statement-breakpoint
CREATE TABLE "quarantine_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"discord_id" text NOT NULL,
	"reason" text NOT NULL,
	"risk_assessment_id" uuid,
	"status" "quarantine_status" DEFAULT 'active' NOT NULL,
	"quarantined_by" text NOT NULL,
	"quarantined_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_by" text,
	"released_at" timestamp with time zone,
	"release_reason" text,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "raid_incidents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"guild_id" text NOT NULL,
	"type" "raid_type" NOT NULL,
	"status" "raid_status" DEFAULT 'active' NOT NULL,
	"severity" "security_severity" NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"detected_by" text NOT NULL,
	"metrics" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actions_taken" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "risk_assessments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"discord_id" text NOT NULL,
	"context" text NOT NULL,
	"score" integer NOT NULL,
	"signals" jsonb NOT NULL,
	"action" text NOT NULL,
	"policy_version" text NOT NULL,
	"review_outcome" text,
	"reviewed_by" text,
	"reviewed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "security_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"guild_id" text NOT NULL,
	"type" text NOT NULL,
	"severity" "security_severity" NOT NULL,
	"discord_id" text,
	"actor_id" text,
	"channel_id" text,
	"description" text NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "verification_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"discord_id" text NOT NULL,
	"attempt_number" integer NOT NULL,
	"turnstile_token_hash" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"turnstile_success" boolean NOT NULL,
	"error_codes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"hostname" text,
	"action" text,
	"cdata" text,
	"challenge_ts" timestamp with time zone,
	"outcome" text NOT NULL,
	"risk_score" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "verification_attempts_turnstile_token_hash_unique" UNIQUE("turnstile_token_hash"),
	CONSTRAINT "verification_attempts_idempotency_key_unique" UNIQUE("idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "verification_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"verification_id" uuid NOT NULL,
	"discord_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"status" "verification_session_status" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 5 NOT NULL,
	"oauth_completed_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"ip_address" text,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "verification_sessions_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "appeals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"case_id" uuid NOT NULL,
	"target_discord_id" text NOT NULL,
	"submitted_by" text NOT NULL,
	"reason" text NOT NULL,
	"status" "appeal_status" DEFAULT 'pending' NOT NULL,
	"reviewed_by" text,
	"reviewed_at" timestamp with time zone,
	"review_notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "automod_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"guild_id" text NOT NULL,
	"name" text NOT NULL,
	"type" "automod_rule_type" NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"action" "automod_action" DEFAULT 'delete' NOT NULL,
	"timeout_seconds" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "moderation_cases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"case_number" bigserial NOT NULL,
	"guild_id" text NOT NULL,
	"target_discord_id" text NOT NULL,
	"moderator_discord_id" text NOT NULL,
	"action" "case_action" NOT NULL,
	"reason" text NOT NULL,
	"duration_seconds" integer,
	"expires_at" timestamp with time zone,
	"source" "case_source" DEFAULT 'manual' NOT NULL,
	"evidence" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"related_warning_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"appeal_status" "appeal_status" DEFAULT 'none' NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "moderation_cases_case_number_unique" UNIQUE("case_number")
);
--> statement-breakpoint
CREATE TABLE "moderation_evidence" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"case_id" uuid NOT NULL,
	"type" text NOT NULL,
	"channel_id" text,
	"message_id" text,
	"author_id" text,
	"content_excerpt" text,
	"attachment_url" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "punishments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"case_id" uuid NOT NULL,
	"target_discord_id" text NOT NULL,
	"type" "punishment_type" NOT NULL,
	"status" "punishment_status" DEFAULT 'active' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"end_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "warnings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"case_id" uuid NOT NULL,
	"target_discord_id" text NOT NULL,
	"moderator_discord_id" text NOT NULL,
	"reason" text NOT NULL,
	"severity" "warning_severity" DEFAULT 'minor' NOT NULL,
	"points" integer DEFAULT 1 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"expires_at" timestamp with time zone,
	"removed_at" timestamp with time zone,
	"removed_by" text,
	"removal_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "maintenance_windows" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"server_id" uuid NOT NULL,
	"title" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"suppress_notifications" boolean DEFAULT true NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "minecraft_servers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"edition" "server_edition" NOT NULL,
	"address" text NOT NULL,
	"port" integer NOT NULL,
	"transport" "server_transport" DEFAULT 'auto' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"polling_interval_seconds" integer DEFAULT 60 NOT NULL,
	"timeout_ms" integer DEFAULT 5000 NOT NULL,
	"failures_before_offline" integer DEFAULT 2 NOT NULL,
	"successes_before_online" integer DEFAULT 1 NOT NULL,
	"notification_channel_id" text,
	"notify_on_offline" boolean DEFAULT true NOT NULL,
	"notify_on_recovery" boolean DEFAULT true NOT NULL,
	"status" "server_status" DEFAULT 'unknown' NOT NULL,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"consecutive_successes" integer DEFAULT 0 NOT NULL,
	"last_check_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"last_failure_at" timestamp with time zone,
	"last_latency_ms" integer,
	"last_players_online" integer,
	"last_players_max" integer,
	"last_version" text,
	"last_protocol" integer,
	"last_motd" text,
	"last_favicon" text,
	"last_error_code" text,
	"last_error_message" text,
	"current_incident_id" uuid,
	"maintenance_mode" boolean DEFAULT false NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "notification_config" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"target_type" text NOT NULL,
	"target_id" uuid,
	"channel_id" text NOT NULL,
	"event_types" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "server_checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"server_id" uuid NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"online" boolean NOT NULL,
	"latency_ms" integer,
	"players_online" integer,
	"players_max" integer,
	"version" text,
	"protocol" integer,
	"motd" text,
	"favicon" text,
	"transport_used" text,
	"error_code" text,
	"error_message" text
);
--> statement-breakpoint
CREATE TABLE "server_incidents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"server_id" uuid NOT NULL,
	"status" "incident_status" DEFAULT 'open' NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"detected_at" timestamp with time zone NOT NULL,
	"last_success_at" timestamp with time zone,
	"last_known_players" integer,
	"failure_reason" text,
	"resolved_at" timestamp with time zone,
	"duration_seconds" integer,
	"maintenance_suppressed" boolean DEFAULT false NOT NULL,
	"offline_notification_key" text,
	"recovery_notification_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "server_incidents_offline_notification_key_unique" UNIQUE("offline_notification_key"),
	CONSTRAINT "server_incidents_recovery_notification_key_unique" UNIQUE("recovery_notification_key")
);
--> statement-breakpoint
CREATE TABLE "uptime_aggregates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"server_id" uuid NOT NULL,
	"granularity" "aggregate_granularity" NOT NULL,
	"bucket_start" timestamp with time zone NOT NULL,
	"total_checks" integer NOT NULL,
	"successful_checks" integer NOT NULL,
	"uptime_percent" numeric(5, 2) NOT NULL,
	"avg_latency_ms" integer,
	"min_latency_ms" integer,
	"max_latency_ms" integer,
	"max_players" integer,
	"downtime_seconds" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "achievements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"icon" text,
	"condition" jsonb NOT NULL,
	"reward_coins" bigint DEFAULT 0 NOT NULL,
	"reward_role_id" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "achievements_key_unique" UNIQUE("key")
);
--> statement-breakpoint
CREATE TABLE "economy_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"discord_id" text NOT NULL,
	"balance" bigint DEFAULT 0 NOT NULL,
	"lifetime_earned" bigint DEFAULT 0 NOT NULL,
	"lifetime_spent" bigint DEFAULT 0 NOT NULL,
	"last_daily_at" timestamp with time zone,
	"last_weekly_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "economy_accounts_discord_id_unique" UNIQUE("discord_id"),
	CONSTRAINT "economy_accounts_balance_non_negative" CHECK ("economy_accounts"."balance" >= 0),
	CONSTRAINT "economy_accounts_balance_max" CHECK ("economy_accounts"."balance" <= 1000000000000)
);
--> statement-breakpoint
CREATE TABLE "economy_transactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"discord_id" text NOT NULL,
	"type" "economy_tx_type" NOT NULL,
	"amount" bigint NOT NULL,
	"balance_after" bigint NOT NULL,
	"counterparty_discord_id" text,
	"reference_type" text,
	"reference_id" text,
	"idempotency_key" text NOT NULL,
	"reason" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "economy_transactions_idempotency_key_unique" UNIQUE("idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"guild_id" text NOT NULL,
	"channel_id" text,
	"message_id" text,
	"title" text NOT NULL,
	"description" text,
	"location" text,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone,
	"status" "event_status" DEFAULT 'scheduled' NOT NULL,
	"created_by" text NOT NULL,
	"reminder_sent_at" timestamp with time zone,
	"max_participants" integer,
	"participants" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "giveaway_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"giveaway_id" uuid NOT NULL,
	"discord_id" text NOT NULL,
	"weight" integer DEFAULT 1 NOT NULL,
	"entered_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "giveaways" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"guild_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"message_id" text,
	"title" text NOT NULL,
	"description" text,
	"prize" text NOT NULL,
	"winner_count" integer DEFAULT 1 NOT NULL,
	"status" "giveaway_status" DEFAULT 'active' NOT NULL,
	"starts_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"ended_at" timestamp with time zone,
	"winners" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"requirements" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inventory_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"discord_id" text NOT NULL,
	"item_id" uuid NOT NULL,
	"quantity" integer DEFAULT 1 NOT NULL,
	"acquired_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inventory_items_quantity_positive" CHECK ("inventory_items"."quantity" > 0)
);
--> statement-breakpoint
CREATE TABLE "level_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"discord_id" text NOT NULL,
	"xp" bigint DEFAULT 0 NOT NULL,
	"level" integer DEFAULT 0 NOT NULL,
	"message_count" bigint DEFAULT 0 NOT NULL,
	"last_xp_at" timestamp with time zone,
	"last_message_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "level_profiles_discord_id_unique" UNIQUE("discord_id")
);
--> statement-breakpoint
CREATE TABLE "member_achievements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"discord_id" text NOT NULL,
	"achievement_id" uuid NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "member_birthdays" (
	"discord_id" text PRIMARY KEY NOT NULL,
	"month" integer NOT NULL,
	"day" integer NOT NULL,
	"year" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "member_birthdays_month_range" CHECK ("member_birthdays"."month" BETWEEN 1 AND 12),
	CONSTRAINT "member_birthdays_day_range" CHECK ("member_birthdays"."day" BETWEEN 1 AND 31)
);
--> statement-breakpoint
CREATE TABLE "poll_votes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"poll_id" uuid NOT NULL,
	"discord_id" text NOT NULL,
	"option_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "polls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"guild_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"message_id" text,
	"question" text NOT NULL,
	"options" jsonb NOT NULL,
	"status" "poll_status" DEFAULT 'active' NOT NULL,
	"multiple_choice" boolean DEFAULT false NOT NULL,
	"anonymous" boolean DEFAULT false NOT NULL,
	"ends_at" timestamp with time zone,
	"created_by" text NOT NULL,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "role_config" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"guild_id" text NOT NULL,
	"type" "role_config_type" NOT NULL,
	"role_id" text NOT NULL,
	"label" text NOT NULL,
	"description" text,
	"emoji" text,
	"channel_id" text,
	"message_id" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scheduled_announcements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"guild_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"content" text NOT NULL,
	"scheduled_for" timestamp with time zone NOT NULL,
	"status" "announcement_status" DEFAULT 'pending' NOT NULL,
	"created_by" text NOT NULL,
	"sent_at" timestamp with time zone,
	"error_message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shop_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"price" bigint NOT NULL,
	"type" "shop_item_type" NOT NULL,
	"role_id" text,
	"stock" integer,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shop_items_name_unique" UNIQUE("name"),
	CONSTRAINT "shop_items_price_non_negative" CHECK ("shop_items"."price" >= 0)
);
--> statement-breakpoint
CREATE TABLE "starboard_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"guild_id" text NOT NULL,
	"source_channel_id" text NOT NULL,
	"source_message_id" text NOT NULL,
	"starboard_channel_id" text,
	"starboard_message_id" text,
	"author_discord_id" text NOT NULL,
	"stars" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "starboard_entries_source_message_id_unique" UNIQUE("source_message_id")
);
--> statement-breakpoint
CREATE TABLE "suggestion_votes" (
	"suggestion_id" uuid NOT NULL,
	"discord_id" text NOT NULL,
	"value" smallint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "suggestion_votes_suggestion_id_discord_id_pk" PRIMARY KEY("suggestion_id","discord_id"),
	CONSTRAINT "suggestion_votes_value_valid" CHECK ("suggestion_votes"."value" IN (-1, 1))
);
--> statement-breakpoint
CREATE TABLE "suggestions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"guild_id" text NOT NULL,
	"channel_id" text,
	"message_id" text,
	"author_discord_id" text NOT NULL,
	"content" text NOT NULL,
	"status" "suggestion_status" DEFAULT 'pending' NOT NULL,
	"staff_response" text,
	"reviewed_by" text,
	"reviewed_at" timestamp with time zone,
	"upvotes" integer DEFAULT 0 NOT NULL,
	"downvotes" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "temporary_roles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"discord_id" text NOT NULL,
	"role_id" text NOT NULL,
	"assigned_by" text NOT NULL,
	"reason" text,
	"status" "temp_role_status" DEFAULT 'active' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ticket_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ticket_id" uuid NOT NULL,
	"actor_discord_id" text NOT NULL,
	"event_type" text NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ticket_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ticket_id" uuid NOT NULL,
	"discord_message_id" text,
	"author_discord_id" text NOT NULL,
	"author_is_staff" boolean DEFAULT false NOT NULL,
	"is_system" boolean DEFAULT false NOT NULL,
	"content" text NOT NULL,
	"attachments" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tickets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"number" bigserial NOT NULL,
	"guild_id" text NOT NULL,
	"type" "ticket_type" NOT NULL,
	"status" "ticket_status" DEFAULT 'open' NOT NULL,
	"channel_id" text,
	"owner_discord_id" text NOT NULL,
	"claimed_by" text,
	"staff_discord_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"subject" text NOT NULL,
	"closed_by" text,
	"closed_at" timestamp with time zone,
	"close_reason" text,
	"reopened_at" timestamp with time zone,
	"transcript" text,
	"transcript_generated_at" timestamp with time zone,
	"last_activity_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tickets_number_unique" UNIQUE("number")
);
--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_id" text NOT NULL,
	"actor_type" "audit_actor_type" NOT NULL,
	"action" text NOT NULL,
	"target_type" text,
	"target_id" text,
	"result" "audit_result" NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "backups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"filename" text NOT NULL,
	"storage_path" text NOT NULL,
	"size_bytes" bigint DEFAULT 0 NOT NULL,
	"checksum_sha256" text DEFAULT '' NOT NULL,
	"encrypted" boolean DEFAULT true NOT NULL,
	"encryption_algorithm" text DEFAULT 'aes-256-gcm' NOT NULL,
	"status" "backup_status" DEFAULT 'in_progress' NOT NULL,
	"triggered_by" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"verified_at" timestamp with time zone,
	"verification_result" text,
	"retention_expires_at" timestamp with time zone,
	"error_message" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "backups_filename_unique" UNIQUE("filename")
);
--> statement-breakpoint
CREATE TABLE "destructive_action_approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"action" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"requested_by" text NOT NULL,
	"approved_by" text,
	"status" "approval_status" DEFAULT 'pending' NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notification_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"dedupe_key" text NOT NULL,
	"kind" text NOT NULL,
	"channel_id" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" "delivery_status" DEFAULT 'pending' NOT NULL,
	"message_id" text,
	"error_message" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	CONSTRAINT "notification_deliveries_dedupe_key_unique" UNIQUE("dedupe_key")
);
--> statement-breakpoint
CREATE TABLE "scheduled_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"queue" text NOT NULL,
	"job_key" text NOT NULL,
	"cron" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_run_at" timestamp with time zone,
	"last_status" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scheduled_jobs_job_key_unique" UNIQUE("job_key")
);
--> statement-breakpoint
CREATE TABLE "system_health" (
	"component" text PRIMARY KEY NOT NULL,
	"status" "health_status" NOT NULL,
	"message" text,
	"metrics" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_heartbeat_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "dashboard_sessions" ADD CONSTRAINT "dashboard_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lockdown_snapshots" ADD CONSTRAINT "lockdown_snapshots_raid_incident_id_raid_incidents_id_fk" FOREIGN KEY ("raid_incident_id") REFERENCES "public"."raid_incidents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quarantine_records" ADD CONSTRAINT "quarantine_records_risk_assessment_id_risk_assessments_id_fk" FOREIGN KEY ("risk_assessment_id") REFERENCES "public"."risk_assessments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_attempts" ADD CONSTRAINT "verification_attempts_session_id_verification_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."verification_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_sessions" ADD CONSTRAINT "verification_sessions_verification_id_member_verification_id_fk" FOREIGN KEY ("verification_id") REFERENCES "public"."member_verification"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appeals" ADD CONSTRAINT "appeals_case_id_moderation_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."moderation_cases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "moderation_evidence" ADD CONSTRAINT "moderation_evidence_case_id_moderation_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."moderation_cases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "punishments" ADD CONSTRAINT "punishments_case_id_moderation_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."moderation_cases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warnings" ADD CONSTRAINT "warnings_case_id_moderation_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."moderation_cases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_windows" ADD CONSTRAINT "maintenance_windows_server_id_minecraft_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."minecraft_servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_checks" ADD CONSTRAINT "server_checks_server_id_minecraft_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."minecraft_servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_incidents" ADD CONSTRAINT "server_incidents_server_id_minecraft_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."minecraft_servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uptime_aggregates" ADD CONSTRAINT "uptime_aggregates_server_id_minecraft_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."minecraft_servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "economy_transactions" ADD CONSTRAINT "economy_transactions_account_id_economy_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."economy_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "giveaway_entries" ADD CONSTRAINT "giveaway_entries_giveaway_id_giveaways_id_fk" FOREIGN KEY ("giveaway_id") REFERENCES "public"."giveaways"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_items" ADD CONSTRAINT "inventory_items_item_id_shop_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."shop_items"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_achievements" ADD CONSTRAINT "member_achievements_achievement_id_achievements_id_fk" FOREIGN KEY ("achievement_id") REFERENCES "public"."achievements"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poll_votes" ADD CONSTRAINT "poll_votes_poll_id_polls_id_fk" FOREIGN KEY ("poll_id") REFERENCES "public"."polls"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "suggestion_votes" ADD CONSTRAINT "suggestion_votes_suggestion_id_suggestions_id_fk" FOREIGN KEY ("suggestion_id") REFERENCES "public"."suggestions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_events" ADD CONSTRAINT "ticket_events_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_messages" ADD CONSTRAINT "ticket_messages_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "application_roles_active_uniq" ON "application_roles" USING btree ("discord_id","role") WHERE "application_roles"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "application_roles_discord_idx" ON "application_roles" USING btree ("discord_id");--> statement-breakpoint
CREATE INDEX "dashboard_sessions_discord_idx" ON "dashboard_sessions" USING btree ("discord_id");--> statement-breakpoint
CREATE INDEX "dashboard_sessions_expires_idx" ON "dashboard_sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "oauth_states_expires_idx" ON "oauth_states" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "permission_assignments_active_uniq" ON "permission_assignments" USING btree ("discord_id","permission") WHERE "permission_assignments"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "permission_assignments_discord_idx" ON "permission_assignments" USING btree ("discord_id");--> statement-breakpoint
CREATE INDEX "users_last_seen_idx" ON "users" USING btree ("last_seen_at");--> statement-breakpoint
CREATE UNIQUE INDEX "lockdown_active_uniq" ON "lockdown_snapshots" USING btree ("guild_id") WHERE "lockdown_snapshots"."status" = 'active';--> statement-breakpoint
CREATE INDEX "lockdown_status_idx" ON "lockdown_snapshots" USING btree ("status","triggered_at");--> statement-breakpoint
CREATE INDEX "member_verification_status_idx" ON "member_verification" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "quarantine_active_uniq" ON "quarantine_records" USING btree ("discord_id") WHERE "quarantine_records"."status" = 'active';--> statement-breakpoint
CREATE INDEX "quarantine_status_idx" ON "quarantine_records" USING btree ("status");--> statement-breakpoint
CREATE INDEX "raid_incidents_status_idx" ON "raid_incidents" USING btree ("status","started_at");--> statement-breakpoint
CREATE INDEX "risk_assessments_discord_idx" ON "risk_assessments" USING btree ("discord_id","created_at");--> statement-breakpoint
CREATE INDEX "risk_assessments_created_idx" ON "risk_assessments" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "security_events_type_idx" ON "security_events" USING btree ("type","created_at");--> statement-breakpoint
CREATE INDEX "security_events_discord_idx" ON "security_events" USING btree ("discord_id","created_at");--> statement-breakpoint
CREATE INDEX "security_events_severity_idx" ON "security_events" USING btree ("severity","created_at");--> statement-breakpoint
CREATE INDEX "security_events_created_idx" ON "security_events" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "verification_attempts_session_idx" ON "verification_attempts" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "verification_attempts_discord_idx" ON "verification_attempts" USING btree ("discord_id","created_at");--> statement-breakpoint
CREATE INDEX "verification_sessions_discord_idx" ON "verification_sessions" USING btree ("discord_id","status");--> statement-breakpoint
CREATE INDEX "verification_sessions_expires_idx" ON "verification_sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "appeals_pending_uniq" ON "appeals" USING btree ("case_id") WHERE "appeals"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "appeals_status_idx" ON "appeals" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "appeals_target_idx" ON "appeals" USING btree ("target_discord_id");--> statement-breakpoint
CREATE UNIQUE INDEX "automod_rules_name_uniq" ON "automod_rules" USING btree ("guild_id","name");--> statement-breakpoint
CREATE INDEX "automod_rules_enabled_idx" ON "automod_rules" USING btree ("guild_id","enabled");--> statement-breakpoint
CREATE INDEX "moderation_cases_target_idx" ON "moderation_cases" USING btree ("target_discord_id","created_at");--> statement-breakpoint
CREATE INDEX "moderation_cases_moderator_idx" ON "moderation_cases" USING btree ("moderator_discord_id","created_at");--> statement-breakpoint
CREATE INDEX "moderation_cases_action_idx" ON "moderation_cases" USING btree ("action","created_at");--> statement-breakpoint
CREATE INDEX "moderation_cases_created_idx" ON "moderation_cases" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "moderation_evidence_case_idx" ON "moderation_evidence" USING btree ("case_id");--> statement-breakpoint
CREATE INDEX "punishments_target_status_idx" ON "punishments" USING btree ("target_discord_id","status");--> statement-breakpoint
CREATE INDEX "punishments_expiry_idx" ON "punishments" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "warnings_target_active_idx" ON "warnings" USING btree ("target_discord_id","active");--> statement-breakpoint
CREATE INDEX "warnings_case_idx" ON "warnings" USING btree ("case_id");--> statement-breakpoint
CREATE INDEX "maintenance_windows_server_idx" ON "maintenance_windows" USING btree ("server_id","starts_at","ends_at");--> statement-breakpoint
CREATE UNIQUE INDEX "minecraft_servers_name_uniq" ON "minecraft_servers" USING btree ("name") WHERE "minecraft_servers"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "minecraft_servers_enabled_idx" ON "minecraft_servers" USING btree ("enabled","status");--> statement-breakpoint
CREATE UNIQUE INDEX "notification_config_default_uniq" ON "notification_config" USING btree ("target_type") WHERE "notification_config"."target_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "notification_config_target_uniq" ON "notification_config" USING btree ("target_type","target_id") WHERE "notification_config"."target_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "server_checks_server_idx" ON "server_checks" USING btree ("server_id","checked_at");--> statement-breakpoint
CREATE INDEX "server_checks_checked_idx" ON "server_checks" USING btree ("checked_at");--> statement-breakpoint
CREATE UNIQUE INDEX "server_incidents_open_uniq" ON "server_incidents" USING btree ("server_id") WHERE "server_incidents"."status" = 'open';--> statement-breakpoint
CREATE INDEX "server_incidents_server_idx" ON "server_incidents" USING btree ("server_id","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uptime_aggregates_uniq" ON "uptime_aggregates" USING btree ("server_id","granularity","bucket_start");--> statement-breakpoint
CREATE INDEX "uptime_aggregates_lookup_idx" ON "uptime_aggregates" USING btree ("server_id","granularity","bucket_start");--> statement-breakpoint
CREATE INDEX "economy_transactions_discord_idx" ON "economy_transactions" USING btree ("discord_id","created_at");--> statement-breakpoint
CREATE INDEX "events_status_idx" ON "events" USING btree ("status","starts_at");--> statement-breakpoint
CREATE UNIQUE INDEX "giveaway_entries_uniq" ON "giveaway_entries" USING btree ("giveaway_id","discord_id");--> statement-breakpoint
CREATE INDEX "giveaways_status_idx" ON "giveaways" USING btree ("status","ends_at");--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_items_uniq" ON "inventory_items" USING btree ("discord_id","item_id");--> statement-breakpoint
CREATE INDEX "level_profiles_leaderboard_idx" ON "level_profiles" USING btree ("level","xp");--> statement-breakpoint
CREATE UNIQUE INDEX "member_achievements_uniq" ON "member_achievements" USING btree ("discord_id","achievement_id");--> statement-breakpoint
CREATE INDEX "member_birthdays_month_day_idx" ON "member_birthdays" USING btree ("month","day");--> statement-breakpoint
CREATE UNIQUE INDEX "poll_votes_uniq" ON "poll_votes" USING btree ("poll_id","discord_id","option_id");--> statement-breakpoint
CREATE INDEX "polls_status_idx" ON "polls" USING btree ("status","ends_at");--> statement-breakpoint
CREATE INDEX "role_config_type_idx" ON "role_config" USING btree ("guild_id","type");--> statement-breakpoint
CREATE INDEX "role_config_message_idx" ON "role_config" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "scheduled_announcements_status_idx" ON "scheduled_announcements" USING btree ("status","scheduled_for");--> statement-breakpoint
CREATE INDEX "starboard_entries_author_idx" ON "starboard_entries" USING btree ("author_discord_id");--> statement-breakpoint
CREATE INDEX "suggestions_status_idx" ON "suggestions" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "temporary_roles_expiry_idx" ON "temporary_roles" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "temporary_roles_discord_idx" ON "temporary_roles" USING btree ("discord_id");--> statement-breakpoint
CREATE INDEX "ticket_events_ticket_idx" ON "ticket_events" USING btree ("ticket_id","created_at");--> statement-breakpoint
CREATE INDEX "ticket_messages_ticket_idx" ON "ticket_messages" USING btree ("ticket_id","created_at");--> statement-breakpoint
CREATE INDEX "tickets_status_idx" ON "tickets" USING btree ("status","last_activity_at");--> statement-breakpoint
CREATE INDEX "tickets_owner_idx" ON "tickets" USING btree ("owner_discord_id");--> statement-breakpoint
CREATE INDEX "tickets_channel_idx" ON "tickets" USING btree ("channel_id");--> statement-breakpoint
CREATE INDEX "audit_logs_created_idx" ON "audit_logs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_actor_idx" ON "audit_logs" USING btree ("actor_id","created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_action_idx" ON "audit_logs" USING btree ("action","created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_target_idx" ON "audit_logs" USING btree ("target_type","target_id");--> statement-breakpoint
CREATE INDEX "backups_status_idx" ON "backups" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "destructive_action_approvals_status_idx" ON "destructive_action_approvals" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "notification_deliveries_status_idx" ON "notification_deliveries" USING btree ("status","created_at");