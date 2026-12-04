-- Custom migration: data conversion for notification management.
--
-- Written by hand; applied by drizzle-kit/migrator after 0002. Nothing is
-- deleted or overwritten: every statement only fills columns and rows that
-- are still empty, so it is safe to run against a live database.

-- 1. The new per-event channel columns hold Discord snowflakes.
DO $$
DECLARE
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'minecraft_servers.offline_channel_id',
    'minecraft_servers.recovery_channel_id',
    'minecraft_servers.error_channel_id',
    'minecraft_servers.maintenance_channel_id'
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

-- 2. A server that already had one destination keeps it for every event.
UPDATE minecraft_servers
SET offline_channel_id = notification_channel_id,
    recovery_channel_id = notification_channel_id,
    error_channel_id = notification_channel_id,
    maintenance_channel_id = notification_channel_id
WHERE notification_channel_id IS NOT NULL
  AND offline_channel_id IS NULL
  AND recovery_channel_id IS NULL
  AND error_channel_id IS NULL
  AND maintenance_channel_id IS NULL;
--> statement-breakpoint

-- 3. Existing destinations become notification routes, so a deployment that
--    is already configured keeps receiving everything in the same channels.
--    `priority` decides which legacy setting wins when several apply to one
--    category (0 = the most specific setting).
WITH legacy(category, settings_key, path, priority) AS (
  VALUES
    ('security.raid_alert',          'security.raid',          ARRAY['alertChannelId'],          0),
    ('security.mass_join',           'security.raid',          ARRAY['alertChannelId'],          0),
    ('security.lockdown',            'security.lockdown',      ARRAY['alertChannelId'],          0),
    ('security.lockdown',            'security.raid',          ARRAY['alertChannelId'],          1),
    ('security.lockdown_restored',   'security.lockdown',      ARRAY['alertChannelId'],          0),
    ('security.lockdown_restored',   'security.raid',          ARRAY['alertChannelId'],          1),
    ('security.suspicious_account',  'security.verification',  ARRAY['staffAlertChannelId'],     0),
    ('security.suspicious_account',  'security.quarantine',    ARRAY['notifyChannelId'],         1),
    ('security.captcha',             'security.verification',  ARRAY['staffAlertChannelId'],     0),
    ('security.captcha',             'security.quarantine',    ARRAY['notifyChannelId'],         1),
    ('security.bot_detection',       'security.verification',  ARRAY['staffAlertChannelId'],     0),
    ('security.bot_detection',       'security.quarantine',    ARRAY['notifyChannelId'],         1),
    ('security.suspicious_activity', 'security.verification',  ARRAY['staffAlertChannelId'],     0),
    ('security.suspicious_activity', 'security.quarantine',    ARRAY['notifyChannelId'],         1),
    ('security.verification_link',   'security.verification',  ARRAY['fallbackChannelId'],       0),
    ('moderation.ban',               'moderation.config',      ARRAY['modLogChannelId'],         0),
    ('moderation.kick',              'moderation.config',      ARRAY['modLogChannelId'],         0),
    ('moderation.timeout',           'moderation.config',      ARRAY['modLogChannelId'],         0),
    ('moderation.warning',           'moderation.config',      ARRAY['modLogChannelId'],         0),
    ('moderation.case_update',       'moderation.config',      ARRAY['modLogChannelId'],         0),
    ('moderation.message_delete',    'moderation.config',      ARRAY['modLogChannelId'],         0),
    ('moderation.message_edit',      'moderation.config',      ARRAY['modLogChannelId'],         0),
    ('moderation.automod',           'moderation.config',      ARRAY['modLogChannelId'],         0),
    ('moderation.appeal',            'moderation.config',      ARRAY['appealChannelId'],         0),
    ('moderation.appeal',            'moderation.config',      ARRAY['modLogChannelId'],         1),
    ('moderation.appeal_decision',   'moderation.config',      ARRAY['appealChannelId'],         0),
    ('moderation.appeal_decision',   'moderation.config',      ARRAY['modLogChannelId'],         1),
    ('community.level_up',           'community.config',       ARRAY['levels', 'announceChannelId'],     0),
    ('community.starboard',          'community.config',       ARRAY['starboard', 'channelId'],          0),
    ('community.suggestion',         'community.config',       ARRAY['suggestions', 'channelId'],        0),
    ('community.suggestion_status',  'community.config',       ARRAY['suggestions', 'channelId'],        0),
    ('tickets.support_activity',     'community.config',       ARRAY['tickets', 'transcriptChannelId'],  0)
)
INSERT INTO notification_routes (category, channel_id, enabled, updated_by)
SELECT DISTINCT ON (legacy.category)
  legacy.category,
  settings.value #>> legacy.path,
  true,
  'system:migration'
FROM legacy
JOIN app_settings settings ON settings.key = legacy.settings_key
WHERE settings.value #>> legacy.path ~ '^[0-9]{17,20}$'
ORDER BY legacy.category, legacy.priority
ON CONFLICT (category) DO NOTHING;
--> statement-breakpoint

-- 4. Delivery rows written before this migration have no category; keep the
--    event kind so the history page can still group them.
UPDATE notification_deliveries
SET category = kind
WHERE category IS NULL
  AND kind ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$';
--> statement-breakpoint

-- 5. A notification that had no destination is recorded with a null channel.
ALTER TABLE notification_deliveries ALTER COLUMN channel_id DROP NOT NULL;
--> statement-breakpoint

-- 6. Ticket escalation notes are plain text of bounded length.
ALTER TABLE tickets
  ADD CONSTRAINT tickets_escalation_reason_length
  CHECK (escalation_reason IS NULL OR char_length(escalation_reason) <= 500);
