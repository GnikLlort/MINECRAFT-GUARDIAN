import { z } from "zod";

const SNOWFLAKE = /^\d{17,20}$/;
const snowflake = z.string().regex(SNOWFLAKE, "must be a Discord snowflake");
const snowflakeOrNull = z.union([snowflake, z.null()]).default(null);
const snowflakeList = z.array(snowflake).max(100).default([]);
/** Whole currency units only. */
const amount = z.number().int().min(0).max(1_000_000_000_000);

export const CommunityConfigSchema = z
  .object({
    tickets: z
      .object({
        enabled: z.boolean().default(true),
        categoryId: snowflakeOrNull,
        staffRoleIds: snowflakeList,
        maxOpenPerMember: z.number().int().min(1).max(20).default(3),
        transcriptChannelId: snowflakeOrNull,
      })
      .prefault({}),
    economy: z
      .object({
        enabled: z.boolean().default(true),
        currencyName: z.string().min(1).max(24).default("coins"),
        dailyAmount: amount.default(250),
        weeklyAmount: amount.default(1500),
        /** Transfer fee in basis points (100 = 1%). Integer arithmetic only. */
        transferFeeBps: z.number().int().min(0).max(5_000).default(0),
        startingBalance: amount.default(0),
      })
      .prefault({}),
    levels: z
      .object({
        enabled: z.boolean().default(true),
        xpPerMessageMin: z.number().int().min(1).max(1000).default(15),
        xpPerMessageMax: z.number().int().min(1).max(1000).default(25),
        cooldownSeconds: z.number().int().min(0).max(3600).default(60),
        announceChannelId: snowflakeOrNull,
        /** Coins granted for each level-up. */
        levelUpCoins: amount.default(100),
      })
      .prefault({}),
    starboard: z
      .object({
        enabled: z.boolean().default(false),
        channelId: snowflakeOrNull,
        threshold: z.number().int().min(1).max(100).default(3),
        emoji: z.string().min(1).max(32).default("⭐"),
      })
      .prefault({}),
    suggestions: z.object({ channelId: snowflakeOrNull }).prefault({}),
    birthdays: z
      .object({ enabled: z.boolean().default(false), channelId: snowflakeOrNull })
      .prefault({}),
    announcements: z.object({ enabled: z.boolean().default(true) }).prefault({}),
  })
  .prefault({});

export type CommunityConfig = z.infer<typeof CommunityConfigSchema>;

export const COMMUNITY_SETTINGS_KEY = "community.config";
