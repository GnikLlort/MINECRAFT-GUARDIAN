import {
  listManagedChannels,
  listNotificationRoutes,
  requireTenantId,
  currentTenantId,
  currentGuildId,
  getTenantById,
  type Database,
  type ManagedChannelRow,
} from "@guardian/database";
import {
  DISCORD_CHANNEL_TYPE,
  DISCORD_PERMISSION,
  ValidationError,
  mapWithConcurrency,
  type DiscordChannel,
  type DiscordGateway,
  type DiscordGuild,
  type DiscordPermissionOverwrite,
  type DiscordRole,
  type Logger,
} from "@guardian/shared";
import { DELIVERY_PERMISSIONS } from "./categories.js";

/** Permissions the dashboard reports on for the bot. */
const TRACKED_PERMISSIONS = [
  DISCORD_PERMISSION.VIEW_CHANNEL,
  DISCORD_PERMISSION.SEND_MESSAGES,
  DISCORD_PERMISSION.EMBED_LINKS,
  DISCORD_PERMISSION.READ_MESSAGE_HISTORY,
  DISCORD_PERMISSION.MANAGE_CHANNELS,
  DISCORD_PERMISSION.MANAGE_ROLES,
] as const;

const ALL_PERMISSION_NAMES = Object.values(DISCORD_PERMISSION);

export type ChannelVisibilityState = "public" | "restricted";

export interface ChannelPermissionStatus {
  viewChannel: boolean;
  sendMessages: boolean;
  embedLinks: boolean;
  readMessageHistory: boolean;
  manageChannels: boolean;
  /** Delivery permissions the bot is missing in this channel. */
  missing: string[];
  /** True when the bot can post notifications here. */
  ok: boolean;
}

export interface ChannelInfo {
  id: string;
  name: string;
  type: number;
  parentId: string | null;
  parentName: string | null;
  position: number;
  topic: string | null;
  /** Text and announcement channels can receive notifications. */
  selectable: boolean;
  visibility: ChannelVisibilityState;
  /** Null when the bot could not read the channel's overwrites. */
  permissions: ChannelPermissionStatus | null;
  accessible: boolean;
  error: string | null;
  /** Number of explicit permission overwrites on the channel. */
  overwriteCount: number;
  managed: ManagedChannelRow | null;
  /** Notification categories currently routed to this channel. */
  routes: string[];
}

export interface GuildChannelSnapshot {
  guild: DiscordGuild;
  botUserId: string;
  channels: ChannelInfo[];
  categories: ChannelInfo[];
  roles: DiscordRole[];
  botPermissions: Record<string, boolean>;
  /** Guild-level permissions the bot needs for setup and delivery. */
  missingGuildPermissions: string[];
  fetchedAt: Date;
}

export interface ChannelDirectoryOptions {
  db: Database;
  discord: DiscordGateway;
  logger: Logger;
  cacheTtlMs?: number;
}

/**
 * Discord's permission model, applied to the bot account.
 *
 * Guild permissions are the union of @everyone and the bot's roles. Channel
 * overwrites are then applied in Discord's order: @everyone, the member's
 * roles (all denies, then all allows), then the member overwrite. A denied
 * permission always wins over an allowed one at the same level.
 */
export function effectivePermissions(input: {
  base: Set<string>;
  guildId: string;
  memberId: string;
  roleIds: string[];
  overwrites: DiscordPermissionOverwrite[];
  isOwner: boolean;
}): Set<string> {
  const permissions = new Set(input.base);
  if (input.isOwner || permissions.has(DISCORD_PERMISSION.ADMINISTRATOR)) {
    return new Set(ALL_PERMISSION_NAMES);
  }
  const everyone = input.overwrites.find((entry) => entry.type === "role" && entry.id === input.guildId);
  if (everyone) {
    for (const name of everyone.deny) permissions.delete(name);
    for (const name of everyone.allow) permissions.add(name);
  }
  const roleAllow = new Set<string>();
  const roleDeny = new Set<string>();
  for (const entry of input.overwrites) {
    if (entry.type !== "role" || entry.id === input.guildId || !input.roleIds.includes(entry.id)) continue;
    for (const name of entry.deny) roleDeny.add(name);
    for (const name of entry.allow) roleAllow.add(name);
  }
  for (const name of roleDeny) permissions.delete(name);
  for (const name of roleAllow) permissions.add(name);
  const member = input.overwrites.find((entry) => entry.type === "member" && entry.id === input.memberId);
  if (member) {
    for (const name of member.deny) permissions.delete(name);
    for (const name of member.allow) permissions.add(name);
  }
  return permissions;
}

/**
 * Whether every member can read a channel. A channel without its own
 * @everyone overwrite inherits the category's, and a category without one
 * inherits the @everyone role.
 */
export function channelVisibility(input: {
  guildId: string;
  overwrites: DiscordPermissionOverwrite[] | null;
  parentOverwrites: DiscordPermissionOverwrite[] | null;
  everyoneCanViewByDefault: boolean;
}): ChannelVisibilityState {
  const decide = (overwrites: DiscordPermissionOverwrite[] | null): ChannelVisibilityState | null => {
    const everyone = overwrites?.find((entry) => entry.type === "role" && entry.id === input.guildId);
    if (!everyone) return null;
    if (everyone.deny.includes(DISCORD_PERMISSION.VIEW_CHANNEL)) return "restricted";
    if (everyone.allow.includes(DISCORD_PERMISSION.VIEW_CHANNEL)) return "public";
    return null;
  };
  return decide(input.overwrites) ?? decide(input.parentOverwrites) ?? (input.everyoneCanViewByDefault ? "public" : "restricted");
}

function permissionStatus(permissions: Set<string>): ChannelPermissionStatus {
  const has = (name: string): boolean => permissions.has(name);
  const missing = DELIVERY_PERMISSIONS.filter((name) => !has(name));
  return {
    viewChannel: has(DISCORD_PERMISSION.VIEW_CHANNEL),
    sendMessages: has(DISCORD_PERMISSION.SEND_MESSAGES),
    embedLinks: has(DISCORD_PERMISSION.EMBED_LINKS),
    readMessageHistory: has(DISCORD_PERMISSION.READ_MESSAGE_HISTORY),
    manageChannels: has(DISCORD_PERMISSION.MANAGE_CHANNELS),
    missing: [...missing],
    ok: missing.length === 0,
  };
}

/**
 * Reads the guild's channels and works out, for each one, whether the bot can
 * deliver notifications and who can read it. The dashboard's channel
 * selectors and the save-time validation both use this.
 */
export class ChannelDirectory {
  private readonly cached = new Map<string, { value: GuildChannelSnapshot; expiresAt: number }>();
  private readonly cacheTtlMs: number;

  constructor(private readonly options: ChannelDirectoryOptions) {
    this.cacheTtlMs = options.cacheTtlMs ?? 15_000;
  }

  invalidate(): void {
    const tenantId = currentTenantId();
    if (!tenantId) return this.cached.clear();
    for (const key of this.cached.keys()) {
      if (JSON.parse(key)[0] === tenantId) this.cached.delete(key);
    }
  }

  async snapshot(force = false): Promise<GuildChannelSnapshot> {
    const tenantId = await requireTenantId(this.options.db);
    const guildId = currentGuildId();
    const key = JSON.stringify([tenantId, guildId]);
    const cached = this.cached.get(key);
    if (!force && cached && cached.expiresAt > Date.now()) return cached.value;
    const { discord } = this.options;
    const [guild, bot, roles, channels] = await Promise.all([
      discord.getGuild(),
      discord.getBotUser(),
      discord.getRoles(),
      discord.getChannels(),
    ]);
    const tenant = await getTenantById(this.options.db, tenantId);
    if (!tenant || tenant.guildId !== guild.id || (guildId && guild.id !== guildId)) {
      throw new ValidationError("Discord server does not match the active tenant");
    }
    const member = await discord.getMember(bot.id);
    if (!member) throw new ValidationError("The bot is not accessible in this Discord server");
    const roleIds = member.roleIds;
    const everyoneRole = roles.find((role) => role.id === guild.id);
    const base = new Set<string>(everyoneRole?.permissions ?? []);
    for (const roleId of roleIds) {
      const role = roles.find((candidate) => candidate.id === roleId);
      if (role) for (const name of role.permissions) base.add(name);
    }
    const isOwner = guild.ownerId === bot.id;
    const everyoneCanViewByDefault = everyoneRole?.permissions.includes(DISCORD_PERMISSION.VIEW_CHANNEL) ?? false;

    const overwrites = new Map<string, { value: DiscordPermissionOverwrite[] | null; error: string | null }>();
    await mapWithConcurrency(channels, 5, async (channel) => {
      try {
        overwrites.set(channel.id, { value: await discord.getChannelOverwrites(channel.id), error: null });
      } catch (error) {
        const message = error instanceof Error ? error.message : "The bot cannot read this channel";
        overwrites.set(channel.id, { value: null, error: message.slice(0, 200) });
      }
    });

    const [managed, routes] = await Promise.all([
      listManagedChannels(this.options.db, guild.id),
      listNotificationRoutes(this.options.db),
    ]);
    const managedById = new Map(managed.map((row) => [row.channelId, row]));
    const routesByChannel = new Map<string, string[]>();
    for (const route of routes) {
      if (!route.channelId) continue;
      const list = routesByChannel.get(route.channelId) ?? [];
      list.push(route.category);
      routesByChannel.set(route.channelId, list);
    }
    const byId = new Map(channels.map((channel) => [channel.id, channel]));

    const infos = channels.map((channel): ChannelInfo => {
      const own = overwrites.get(channel.id) ?? { value: null, error: "The channel could not be read" };
      const parent = channel.parentId ? byId.get(channel.parentId) : undefined;
      const parentOverwrites = channel.parentId ? (overwrites.get(channel.parentId)?.value ?? null) : null;
      const accessible = own.error === null;
      return {
        id: channel.id,
        name: channel.name,
        type: channel.type,
        parentId: channel.parentId,
        parentName: parent?.name ?? null,
        position: channel.position,
        topic: channel.topic,
        selectable: channel.type === DISCORD_CHANNEL_TYPE.GUILD_TEXT || channel.type === DISCORD_CHANNEL_TYPE.GUILD_ANNOUNCEMENT,
        visibility: channelVisibility({
          guildId: guild.id,
          overwrites: own.value,
          parentOverwrites,
          everyoneCanViewByDefault,
        }),
        permissions: accessible
          ? permissionStatus(
              effectivePermissions({ base, guildId: guild.id, memberId: bot.id, roleIds, overwrites: own.value ?? [], isOwner }),
            )
          : null,
        accessible,
        error: own.error,
        overwriteCount: own.value?.length ?? 0,
        managed: managedById.get(channel.id) ?? null,
        routes: (routesByChannel.get(channel.id) ?? []).sort(),
      };
    });

    const botPermissions: Record<string, boolean> = {};
    for (const name of TRACKED_PERMISSIONS) botPermissions[name] = base.has(name) || isOwner;
    const missingGuildPermissions = TRACKED_PERMISSIONS.filter((name) => !botPermissions[name]);

    const value: GuildChannelSnapshot = {
      guild,
      botUserId: bot.id,
      channels: infos
        .filter((info) => info.type !== DISCORD_CHANNEL_TYPE.GUILD_CATEGORY)
        .sort((a, b) => (a.parentName ?? "").localeCompare(b.parentName ?? "") || a.position - b.position || a.name.localeCompare(b.name)),
      categories: infos
        .filter((info) => info.type === DISCORD_CHANNEL_TYPE.GUILD_CATEGORY)
        .sort((a, b) => a.position - b.position || a.name.localeCompare(b.name)),
      roles: roles.filter((role) => role.id !== guild.id).sort((a, b) => b.position - a.position),
      botPermissions,
      missingGuildPermissions,
      fetchedAt: new Date(),
    };
    this.cached.set(key, { value, expiresAt: Date.now() + this.cacheTtlMs });
    return value;
  }

  /**
   * Checks that a channel can receive notifications and returns its details.
   * Throws a `ValidationError` that names the problem, so the dashboard can
   * show exactly what to fix.
   */
  async validateDestination(channelId: string, options: { sensitive: boolean }): Promise<ChannelInfo> {
    if (!/^\d{17,20}$/.test(channelId)) throw new ValidationError("The channel must be a Discord channel ID");
    const snapshot = await this.snapshot(true);
    const info = snapshot.channels.find((channel) => channel.id === channelId);
    if (!info) {
      throw new ValidationError(
        "That channel is not in the configured Discord server. It may have been deleted or belongs to another server.",
      );
    }
    if (!info.selectable) {
      throw new ValidationError("Notifications can only be sent to text or announcement channels");
    }
    if (!info.accessible || !info.permissions) {
      throw new ValidationError(`The bot cannot access #${info.name}: ${info.error ?? "permission denied"}`);
    }
    if (!info.permissions.ok) {
      throw new ValidationError(
        `The bot is missing ${info.permissions.missing.join(", ")} in #${info.name}. Grant them and try again.`,
      );
    }
    if (options.sensitive && info.visibility === "public") {
      throw new ValidationError(
        `#${info.name} can be read by every member. Sensitive notifications must go to a staff-only channel.`,
      );
    }
    return info;
  }

  /** One channel by ID, or null when it is not in the guild. */
  async find(channelId: string): Promise<ChannelInfo | null> {
    const snapshot = await this.snapshot();
    const info =
      snapshot.channels.find((channel) => channel.id === channelId) ??
      snapshot.categories.find((channel) => channel.id === channelId);
    if (info) return info;
    const refreshed = await this.snapshot(true);
    return (
      refreshed.channels.find((channel) => channel.id === channelId) ??
      refreshed.categories.find((channel) => channel.id === channelId) ??
      null
    );
  }
}

/** Text channels only, for the selectors. */
export function selectableChannels(snapshot: GuildChannelSnapshot): ChannelInfo[] {
  return snapshot.channels.filter((channel) => channel.selectable);
}

export function channelLabel(channel: Pick<DiscordChannel, "id" | "name" | "parentId">, snapshot: GuildChannelSnapshot): string {
  const parent = channel.parentId ? snapshot.categories.find((category) => category.id === channel.parentId) : null;
  return parent ? `${parent.name} / #${channel.name}` : `#${channel.name}`;
}
