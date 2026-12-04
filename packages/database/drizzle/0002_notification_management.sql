CREATE TABLE "channel_setup_operations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"guild_id" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"items" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"roles" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"staff_role_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" text NOT NULL,
	"confirmed_by" text,
	"confirmed_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_setup_operations_status_check" CHECK ("channel_setup_operations"."status" IN ('draft','confirmed','running','completed','partial','failed')),
	CONSTRAINT "channel_setup_operations_guild_snowflake" CHECK ("channel_setup_operations"."guild_id" ~ '^[0-9]{17,20}$')
);
--> statement-breakpoint
CREATE TABLE "managed_channels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"guild_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"parent_channel_id" text,
	"kind" text NOT NULL,
	"purpose" text NOT NULL,
	"name" text NOT NULL,
	"visibility" text NOT NULL,
	"operation_id" uuid,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "managed_channels_kind_check" CHECK ("managed_channels"."kind" IN ('category','text')),
	CONSTRAINT "managed_channels_visibility_check" CHECK ("managed_channels"."visibility" IN ('public_readonly','public_chat','staff_only','staff_log','support_team')),
	CONSTRAINT "managed_channels_channel_snowflake" CHECK ("managed_channels"."channel_id" ~ '^[0-9]{17,20}$'),
	CONSTRAINT "managed_channels_parent_snowflake" CHECK ("managed_channels"."parent_channel_id" IS NULL OR "managed_channels"."parent_channel_id" ~ '^[0-9]{17,20}$')
);
--> statement-breakpoint
CREATE TABLE "notification_routes" (
	"category" text PRIMARY KEY NOT NULL,
	"channel_id" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_routes_category_format" CHECK ("notification_routes"."category" ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
	CONSTRAINT "notification_routes_channel_snowflake" CHECK ("notification_routes"."channel_id" IS NULL OR "notification_routes"."channel_id" ~ '^[0-9]{17,20}$')
);
--> statement-breakpoint
ALTER TABLE "maintenance_windows" ADD COLUMN "started_notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "maintenance_windows" ADD COLUMN "ended_notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "minecraft_servers" ADD COLUMN "offline_channel_id" text;--> statement-breakpoint
ALTER TABLE "minecraft_servers" ADD COLUMN "recovery_channel_id" text;--> statement-breakpoint
ALTER TABLE "minecraft_servers" ADD COLUMN "error_channel_id" text;--> statement-breakpoint
ALTER TABLE "minecraft_servers" ADD COLUMN "maintenance_channel_id" text;--> statement-breakpoint
ALTER TABLE "minecraft_servers" ADD COLUMN "notify_on_error" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "minecraft_servers" ADD COLUMN "notify_on_maintenance" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "minecraft_servers" ADD COLUMN "notify_on_status_update" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "giveaways" ADD COLUMN "ending_reminder_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "escalated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "escalated_by" text;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "escalation_reason" text;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD COLUMN "category" text;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD COLUMN "subject" text;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD COLUMN "max_attempts" integer DEFAULT 5 NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD COLUMN "next_attempt_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD COLUMN "last_attempt_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD COLUMN "locked_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "managed_channels" ADD CONSTRAINT "managed_channels_operation_id_channel_setup_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."channel_setup_operations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "channel_setup_operations_running_uniq" ON "channel_setup_operations" USING btree ("guild_id") WHERE "channel_setup_operations"."status" = 'running';--> statement-breakpoint
CREATE INDEX "channel_setup_operations_guild_idx" ON "channel_setup_operations" USING btree ("guild_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "managed_channels_guild_channel_uniq" ON "managed_channels" USING btree ("guild_id","channel_id");--> statement-breakpoint
CREATE INDEX "managed_channels_purpose_idx" ON "managed_channels" USING btree ("guild_id","purpose");--> statement-breakpoint
CREATE INDEX "notification_deliveries_due_idx" ON "notification_deliveries" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "notification_deliveries_category_idx" ON "notification_deliveries" USING btree ("category","created_at");