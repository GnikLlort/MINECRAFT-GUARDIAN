import type { DiscordEmbed, DiscordEmbedField } from "@guardian/shared";

export const EMBED_COLORS = {
  info: 0x38bdf8,
  success: 0x22c55e,
  warning: 0xf59e0b,
  danger: 0xef4444,
  critical: 0x991b1b,
  neutral: 0x64748b,
} as const;

export interface EmbedInput {
  title: string;
  description?: string;
  color?: number;
  url?: string;
  fields?: DiscordEmbedField[];
  timestamp?: Date;
  footer?: string;
  thumbnailUrl?: string;
}

/** Builds a Discord embed with a consistent shape. */
export function buildEmbed(input: EmbedInput): DiscordEmbed {
  const embed: DiscordEmbed = { title: input.title.slice(0, 256), color: input.color ?? EMBED_COLORS.info };
  if (input.description) embed.description = input.description.slice(0, 4096);
  if (input.url) embed.url = input.url;
  if (input.fields && input.fields.length > 0) {
    embed.fields = input.fields.slice(0, 25).map((field) => ({
      name: field.name.slice(0, 256),
      value: field.value.slice(0, 1024),
      inline: field.inline,
    }));
  }
  embed.timestamp = (input.timestamp ?? new Date()).toISOString();
  embed.footer = { text: (input.footer ?? "Minecraft Guardian").slice(0, 2048) };
  if (input.thumbnailUrl) embed.thumbnail = { url: input.thumbnailUrl };
  return embed;
}

export function userMention(discordId: string): string {
  return `<@${discordId}>`;
}

export function channelMention(channelId: string): string {
  return `<#${channelId}>`;
}
