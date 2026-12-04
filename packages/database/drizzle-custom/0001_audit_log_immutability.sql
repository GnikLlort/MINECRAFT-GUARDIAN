-- Custom migration: database-level guarantees that do not depend on
-- application code. Written by hand; applied by drizzle-kit/migrator.

-- 1. Audit logs are append-only. UPDATE and DELETE are rejected for every
--    role, so no bug or compromised application role can rewrite history.
CREATE OR REPLACE FUNCTION guardian_reject_audit_log_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only; % is not permitted', TG_OP
    USING ERRCODE = '42501';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER audit_logs_append_only
BEFORE UPDATE OR DELETE ON audit_logs
FOR EACH ROW EXECUTE FUNCTION guardian_reject_audit_log_mutation();
--> statement-breakpoint

-- 2. Settings values are always JSON objects.
ALTER TABLE app_settings
  ADD CONSTRAINT app_settings_value_is_object CHECK (jsonb_typeof(value) = 'object');
--> statement-breakpoint

-- 3. Columns that always hold a Discord snowflake are validated as such.
--    Snowflakes are 17-20 digit strings; they are never stored as numbers.
DO $$
DECLARE
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'users.discord_id',
    'dashboard_sessions.discord_id',
    'application_roles.discord_id',
    'permission_assignments.discord_id',
    'member_verification.discord_id',
    'verification_sessions.discord_id',
    'verification_attempts.discord_id',
    'quarantine_records.discord_id',
    'warnings.target_discord_id',
    'warnings.moderator_discord_id',
    'punishments.target_discord_id',
    'tickets.owner_discord_id',
    'giveaway_entries.discord_id',
    'poll_votes.discord_id',
    'economy_accounts.discord_id',
    'level_profiles.discord_id',
    'member_achievements.discord_id',
    'starboard_entries.author_discord_id',
    'member_birthdays.discord_id',
    'inventory_items.discord_id',
    'minecraft_servers.notification_channel_id',
    'guild_config.guild_id'
  ]
  LOOP
    EXECUTE format(
      'ALTER TABLE %I ADD CONSTRAINT %I CHECK (%I IS NULL OR %I ~ ''^[0-9]{17,20}$'')',
      split_part(target, '.', 1),
      replace(target, '.', '_') || '_snowflake',
      split_part(target, '.', 2),
      split_part(target, '.', 2)
    );
  END LOOP;
END;
$$;
--> statement-breakpoint

-- 4. A verification link can have at most one unfinished session per member.
CREATE UNIQUE INDEX verification_sessions_open_uniq
  ON verification_sessions (discord_id)
  WHERE status IN ('pending', 'oauth_completed');
--> statement-breakpoint

-- 5. Maintenance windows must not be inverted.
ALTER TABLE maintenance_windows
  ADD CONSTRAINT maintenance_windows_range CHECK (ends_at > starts_at);
