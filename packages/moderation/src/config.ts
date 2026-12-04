import { z } from "zod";

const SNOWFLAKE = /^\d{17,20}$/;
const snowflake = z.string().regex(SNOWFLAKE, "must be a Discord snowflake");
const snowflakeOrNull = z.union([snowflake, z.null()]).default(null);

export const ModerationConfigSchema = z
  .object({
    modLogChannelId: snowflakeOrNull,
    appealChannelId: snowflakeOrNull,
    dmOnWarning: z.boolean().default(true),
    dmOnPunishment: z.boolean().default(true),
    /** 0 keeps warnings active forever. */
    warningExpiryDays: z.number().int().min(0).max(3650).default(90),
    purgeMaxMessages: z.number().int().min(1).max(100).default(100),
    /** Evidence excerpts are truncated to this length. */
    evidenceMaxLength: z.number().int().min(50).max(2000).default(500),
    automod: z
      .object({
        enabled: z.boolean().default(true),
        deleteMessages: z.boolean().default(true),
        /** Timeout applied when a rule's action is `timeout`. */
        timeoutSeconds: z.number().int().min(60).max(2_419_200).default(600),
        exemptRoleIds: z.array(snowflake).max(100).default([]),
        exemptChannelIds: z.array(snowflake).max(100).default([]),
      })
      .prefault({}),
  })
  .prefault({});

export type ModerationConfig = z.infer<typeof ModerationConfigSchema>;
