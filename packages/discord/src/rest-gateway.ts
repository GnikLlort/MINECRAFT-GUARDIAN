import {
  DiscordAPIError,
  HTTPError,
  PermissionFlagsBits,
  REST,
  Routes,
  type RESTOptions,
} from "discord.js";
import {
  ExternalServiceError,
  ForbiddenError,
  NotFoundError,
  RateLimitError,
  ValidationError,
  type DiscordAuditLogEntry,
  type DiscordChannel,
  type DiscordGateway,
  type DiscordGuild,
  type DiscordMember,
  type DiscordMessage,
  type DiscordMessagePayload,
  type DiscordPermissionOverwrite,
  type DiscordRole,
  type DiscordUser,
  type CreateChannelInput,
  type CreateRoleInput,
  type FetchAuditLogsOptions,
  type FetchMessagesOptions,
  type Logger,
  type OverwritePermissions,
  type UpdateChannelInput,
} from "@guardian/shared";

/* -------------------------------------------------------------------------- */
/* Raw API shapes (only the fields the application uses)                       */
/* -------------------------------------------------------------------------- */

interface RawUser {
  id: string;
  username: string;
  global_name?: string | null;
  discriminator?: string | null;
  avatar?: string | null;
  bot?: boolean;
}

interface RawMember {
  user?: RawUser;
  nick?: string | null;
  roles: string[];
  joined_at?: string | null;
  communication_disabled_until?: string | null;
  pending?: boolean;
}

interface RawRole {
  id: string;
  name: string;
  position: number;
  managed: boolean;
  mentionable: boolean;
  hoist: boolean;
  color: number;
  permissions: string;
}

interface RawOverwrite {
  id: string;
  type: number;
  allow: string;
  deny: string;
}

interface RawChannel {
  id: string;
  guild_id?: string;
  name: string;
  type: number;
  parent_id?: string | null;
  position?: number;
  topic?: string | null;
  permission_overwrites?: RawOverwrite[];
}

interface RawMessage {
  id: string;
  channel_id: string;
  author: { id: string };
  content: string;
  timestamp: string;
  attachments?: { id: string; name: string; url: string; size: number; content_type?: string | null }[];
}

interface RawAuditLog {
  audit_log_entries: {
    id: string;
    action_type: number;
    user_id?: string | null;
    target_id?: string | null;
    reason?: string | null;
    changes?: { key: string; old_value?: unknown; new_value?: unknown }[];
    timestamp: string;
  }[];
}

const UNKNOWN_MEMBER = 10007;
const UNKNOWN_USER = 10013;
const UNKNOWN_CHANNEL = 10003;
const UNKNOWN_MESSAGE = 10008;
const UNKNOWN_ROLE = 10011;
const MISSING_ACCESS = 50001;
const MISSING_PERMISSIONS = 50013;
const CANNOT_SEND_MESSAGES_TO_USER = 50007;
const BULK_DELETE_TOO_OLD = 50034;
const INVALID_FORM_BODY = 50035;

export interface DiscordRestGatewayOptions {
  token: string;
  guildId: string | (() => string);
  logger?: Logger;
  /** Maximum automatic retries for rate-limited or transient failures. */
  retries?: number;
  timeoutMs?: number;
}

function permissionNames(bits: string | bigint): string[] {
  const value = typeof bits === "bigint" ? bits : BigInt(bits || "0");
  const names: string[] = [];
  for (const [name, flag] of Object.entries(PermissionFlagsBits)) {
    if (typeof flag === "bigint" && flag !== 0n && (value & flag) === flag) names.push(name);
  }
  return names;
}

function permissionBits(names: string[] | undefined): string {
  let bits = 0n;
  for (const name of names ?? []) {
    const flag = PermissionFlagsBits[name as keyof typeof PermissionFlagsBits];
    if (typeof flag !== "bigint") throw new ValidationError(`Unknown Discord permission: ${name}`);
    bits |= flag;
  }
  return bits.toString();
}

function avatarUrl(user: RawUser): string | null {
  if (user.avatar) return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=128`;
  try {
    const defaultIndex = Number((BigInt(user.id) >> 22n) % 6n);
    return `https://cdn.discordapp.com/embed/avatars/${defaultIndex}.png`;
  } catch {
    return null;
  }
}

function toUser(raw: RawUser): DiscordUser {
  return {
    id: raw.id,
    username: raw.username,
    globalName: raw.global_name ?? null,
    discriminator: raw.discriminator && raw.discriminator !== "0" ? raw.discriminator : null,
    avatarUrl: avatarUrl(raw),
    bot: raw.bot ?? false,
  };
}

function toMember(raw: RawMember): DiscordMember {
  if (!raw.user) throw new ExternalServiceError("Discord returned a member without a user object");
  return {
    user: toUser(raw.user),
    nick: raw.nick ?? null,
    roleIds: raw.roles,
    joinedAt: raw.joined_at ?? null,
    communicationDisabledUntil: raw.communication_disabled_until ?? null,
    pending: raw.pending ?? false,
  };
}

function toRole(raw: RawRole): DiscordRole {
  return {
    id: raw.id,
    name: raw.name,
    position: raw.position,
    managed: raw.managed,
    mentionable: raw.mentionable,
    hoist: raw.hoist,
    color: raw.color,
    permissions: permissionNames(raw.permissions),
  };
}

function toChannel(raw: RawChannel, guildId: string): DiscordChannel {
  return {
    id: raw.id,
    guildId: raw.guild_id ?? guildId,
    name: raw.name,
    type: raw.type,
    parentId: raw.parent_id ?? null,
    position: raw.position ?? 0,
    topic: raw.topic ?? null,
  };
}

function toOverwrite(raw: RawOverwrite): DiscordPermissionOverwrite {
  return {
    id: raw.id,
    type: raw.type === 1 ? "member" : "role",
    allow: permissionNames(raw.allow),
    deny: permissionNames(raw.deny),
  };
}

function toMessage(raw: RawMessage): DiscordMessage {
  return {
    id: raw.id,
    channelId: raw.channel_id,
    authorId: raw.author.id,
    content: raw.content,
    createdAt: raw.timestamp,
    attachments: (raw.attachments ?? []).map((attachment) => ({
      id: attachment.id,
      name: attachment.name,
      url: attachment.url,
      size: attachment.size,
      contentType: attachment.content_type ?? null,
    })),
  };
}

function isDiscordApiError(error: unknown): error is DiscordAPIError {
  return error instanceof DiscordAPIError;
}

/**
 * `@discordjs/rest` throws this when a rate limit is still in force after
 * its own retries. It is matched by shape so this package does not need a
 * direct dependency on the transport library.
 */
function isRateLimitError(error: unknown): error is Error & { timeToReset: number } {
  return (
    error instanceof Error &&
    error.name.startsWith("RateLimitError") &&
    typeof (error as { timeToReset?: unknown }).timeToReset === "number"
  );
}

/**
 * discord.js REST implementation of the `DiscordGateway` port.
 *
 * Used by the bot, the dashboard and the worker so that a Discord action
 * behaves identically no matter which application performs it. Rate limits
 * are handled by discord.js (request queueing, `Retry-After`, global limit).
 */
export class DiscordRestGateway implements DiscordGateway {
  private readonly rest: REST;
  private readonly guildIdSource: string | (() => string);
  private readonly logger: Logger | undefined;

  /**
   * The guild this call targets. A function lets one gateway serve every
   * tenant: it reads the guild from the active tenant scope at call time.
   */
  private get guildId(): string {
    return typeof this.guildIdSource === "function" ? this.guildIdSource() : this.guildIdSource;
  }

  constructor(options: DiscordRestGatewayOptions) {
    const restOptions: Partial<RESTOptions> = {
      version: "10",
      retries: options.retries ?? 3,
      timeout: options.timeoutMs ?? 15_000,
    };
    this.rest = new REST(restOptions).setToken(options.token);
    this.guildIdSource = options.guildId;
    this.logger = options.logger;
    this.rest.on("rateLimited", (info) => {
      this.logger?.warn(
        { route: info.route, timeToReset: info.timeToReset, limit: info.limit, global: info.global },
        "discord rate limit",
      );
    });
  }

  /** Runs a REST call and maps Discord failures onto application errors. */
  private async call<T>(context: string, operation: () => Promise<unknown>): Promise<T> {
    try {
      return (await operation()) as T;
    } catch (error) {
      this.fail(context, error);
    }
  }

  private fail(context: string, error: unknown): never {
    // Rate limits are transient: the caller decides when to try again.
    if (isRateLimitError(error)) {
      throw new RateLimitError(Math.max(1, Math.ceil(error.timeToReset / 1000)), `${context}: Discord rate limited the request`);
    }
    if (isDiscordApiError(error)) {
      const code = Number(error.code);
      if (error.status === 429) {
        throw new RateLimitError(5, `${context}: Discord rate limited the request`);
      }
      if (error.status === 404 || [UNKNOWN_MEMBER, UNKNOWN_USER, UNKNOWN_CHANNEL, UNKNOWN_MESSAGE, UNKNOWN_ROLE].includes(code)) {
        throw new NotFoundError(`${context}: not found`);
      }
      if (error.status === 403 || code === MISSING_ACCESS || code === MISSING_PERMISSIONS) {
        throw new ForbiddenError(`${context}: the bot lacks the required Discord permission or role position`);
      }
      if (code === INVALID_FORM_BODY) throw new ValidationError(`${context}: Discord rejected the request body`);
      throw new ExternalServiceError(`${context}: Discord API error ${error.status} (code ${code})`, { cause: error });
    }
    if (error instanceof HTTPError) {
      if (error.status === 429) {
        throw new RateLimitError(5, `${context}: Discord rate limited the request`);
      }
      throw new ExternalServiceError(`${context}: Discord API returned ${error.status}`, { cause: error });
    }
    throw new ExternalServiceError(`${context}: Discord request failed`, { cause: error });
  }

  private isNotFound(error: unknown): boolean {
    if (!isDiscordApiError(error)) return false;
    const code = Number(error.code);
    return error.status === 404 || [UNKNOWN_MEMBER, UNKNOWN_USER, UNKNOWN_CHANNEL, UNKNOWN_MESSAGE, UNKNOWN_ROLE].includes(code);
  }

  /* ------------------------------ guild + users ------------------------------ */

  async getGuild(): Promise<DiscordGuild> {
    const raw = await this.call<RawGuildWithCounts>(
      "get guild",
      () => this.rest.get(Routes.guild(this.guildId), { query: new URLSearchParams({ with_counts: "true" }) }),
    );
    return {
      id: raw.id,
      name: raw.name,
      ownerId: raw.owner_id,
      memberCount: raw.approximate_member_count ?? 0,
      iconUrl: raw.icon ? `https://cdn.discordapp.com/icons/${raw.id}/${raw.icon}.png?size=128` : null,
    };
  }

  async getBotUser(): Promise<{ id: string; username: string }> {
    const raw = await this.call<RawUser>("get bot user", () => this.rest.get(Routes.user()));
    return { id: raw.id, username: raw.username };
  }

  async getUser(userId: string): Promise<DiscordUser | null> {
    try {
      const raw = await this.call<RawUser>("get user", () => this.rest.get(Routes.user(userId)));
      return toUser(raw);
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
  }

  async getMember(userId: string): Promise<DiscordMember | null> {
    try {
      const raw = await this.call<RawMember>("get member", () => this.rest.get(Routes.guildMember(this.guildId, userId)));
      return toMember(raw);
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
  }

  /* --------------------------------- roles ---------------------------------- */

  async getRoles(): Promise<DiscordRole[]> {
    const raw = await this.call<RawRole[]>("get roles", () => this.rest.get(Routes.guildRoles(this.guildId)));
    return raw.map(toRole);
  }

  async getRole(roleId: string): Promise<DiscordRole | null> {
    try {
      const raw = await this.call<RawRole>("get role", () => this.rest.get(Routes.guildRole(this.guildId, roleId)));
      return toRole(raw);
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
  }

  async createRole(input: CreateRoleInput): Promise<DiscordRole> {
    const body = {
      name: input.name,
      color: input.color ?? 0,
      hoist: input.hoist ?? false,
      mentionable: input.mentionable ?? false,
      permissions: permissionBits(input.permissions),
    };
    const raw = await this.call<RawRole>("create role", () =>
      this.rest.post(Routes.guildRoles(this.guildId), { body, reason: input.reason }),
    );
    return toRole(raw);
  }

  async deleteRole(roleId: string, reason: string): Promise<void> {
    await this.call<null>("delete role", () => this.rest.delete(Routes.guildRole(this.guildId, roleId), { reason }));
  }

  /* ----------------------------- member actions ----------------------------- */

  async addMemberRole(userId: string, roleId: string, reason?: string): Promise<void> {
    await this.call<null>("add member role", () =>
      this.rest.put(Routes.guildMemberRole(this.guildId, userId, roleId), { reason }),
    );
  }

  async removeMemberRole(userId: string, roleId: string, reason?: string): Promise<void> {
    await this.call<null>("remove member role", () =>
      this.rest.delete(Routes.guildMemberRole(this.guildId, userId, roleId), { reason }),
    );
  }

  async kickMember(userId: string, reason: string): Promise<void> {
    await this.call<null>("kick member", () => this.rest.delete(Routes.guildMember(this.guildId, userId), { reason }));
  }

  async banMember(userId: string, reason: string, deleteMessageSeconds = 0): Promise<void> {
    const seconds = Math.max(0, Math.min(604_800, Math.floor(deleteMessageSeconds)));
    await this.call<null>("ban member", () =>
      this.rest.put(Routes.guildBan(this.guildId, userId), {
        body: { delete_message_seconds: seconds },
        reason,
      }),
    );
  }

  async unbanMember(userId: string, reason: string): Promise<void> {
    await this.call<null>("unban member", () => this.rest.delete(Routes.guildBan(this.guildId, userId), { reason }));
  }

  async timeoutMember(userId: string, until: Date, reason: string): Promise<void> {
    await this.call<RawMember>("time out member", () =>
      this.rest.patch(Routes.guildMember(this.guildId, userId), {
        body: { communication_disabled_until: until.toISOString() },
        reason,
      }),
    );
  }

  async clearTimeout(userId: string, reason: string): Promise<void> {
    await this.call<RawMember>("clear timeout", () =>
      this.rest.patch(Routes.guildMember(this.guildId, userId), {
        body: { communication_disabled_until: null },
        reason,
      }),
    );
  }

  async sendDirectMessage(userId: string, payload: DiscordMessagePayload): Promise<string | null> {
    let channelId: string;
    try {
      const channel = await this.call<{ id: string }>("open direct message", () =>
        this.rest.post(Routes.userChannels(), { body: { recipient_id: userId } }),
      );
      channelId = channel.id;
    } catch (error) {
      // The account no longer exists or cannot be reached.
      if (error instanceof NotFoundError) return null;
      throw error;
    }
    try {
      // The raw call is used here so the closed-DM error code can be detected
      // before it is mapped to a generic application error.
      const message = (await this.rest.post(Routes.channelMessages(channelId), { body: payload })) as { id: string };
      return message.id;
    } catch (error) {
      if (isDiscordApiError(error) && Number(error.code) === CANNOT_SEND_MESSAGES_TO_USER) return null;
      this.fail("send direct message", error);
    }
  }

  /* -------------------------------- channels -------------------------------- */

  async getChannels(): Promise<DiscordChannel[]> {
    const raw = await this.call<RawChannel[]>("get channels", () => this.rest.get(Routes.guildChannels(this.guildId)));
    return raw.map((channel) => toChannel(channel, this.guildId));
  }

  /**
   * Returns a channel of the configured guild, or null when it does not
   * exist or belongs to another guild. A channel of another guild is never
   * exposed, so it can never be used as a notification destination.
   */
  async getChannel(channelId: string): Promise<DiscordChannel | null> {
    try {
      const raw = await this.call<RawChannel>("get channel", () => this.rest.get(Routes.channel(channelId)));
      if (raw.guild_id !== this.guildId) return null;
      return toChannel(raw, this.guildId);
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
  }

  async createChannel(input: CreateChannelInput): Promise<DiscordChannel> {
    const raw = await this.call<RawChannel>("create channel", () =>
      this.rest.post(Routes.guildChannels(this.guildId), {
        body: {
          name: input.name,
          type: input.type,
          parent_id: input.parentId ?? undefined,
          topic: input.topic,
          position: input.position,
          permission_overwrites: (input.permissionOverwrites ?? []).map((overwrite) => ({
            id: overwrite.id,
            type: overwrite.type === "member" ? 1 : 0,
            allow: permissionBits(overwrite.allow),
            deny: permissionBits(overwrite.deny),
          })),
        },
        reason: input.reason,
      }),
    );
    return toChannel(raw, this.guildId);
  }

  async updateChannel(channelId: string, input: UpdateChannelInput, reason: string): Promise<DiscordChannel> {
    const body: Record<string, unknown> = {};
    if (input.name !== undefined) body.name = input.name;
    if (input.topic !== undefined) body.topic = input.topic;
    if (input.parentId !== undefined) body.parent_id = input.parentId;
    if (input.position !== undefined) body.position = input.position;
    const raw = await this.call<RawChannel>("update channel", () =>
      this.rest.patch(Routes.channel(channelId), { body, reason }),
    );
    return toChannel(raw, this.guildId);
  }

  async deleteChannel(channelId: string, reason: string): Promise<void> {
    await this.call<RawChannel>("delete channel", () => this.rest.delete(Routes.channel(channelId), { reason }));
  }

  async sendChannelMessage(channelId: string, payload: DiscordMessagePayload): Promise<string> {
    const raw = await this.call<{ id: string }>("send channel message", () =>
      this.rest.post(Routes.channelMessages(channelId), { body: payload }),
    );
    return raw.id;
  }

  async editChannelMessage(channelId: string, messageId: string, payload: DiscordMessagePayload): Promise<void> {
    await this.call<RawMessage>("edit channel message", () =>
      this.rest.patch(Routes.channelMessage(channelId, messageId), { body: payload }),
    );
  }

  async deleteChannelMessage(channelId: string, messageId: string, reason?: string): Promise<void> {
    await this.call<null>("delete channel message", () =>
      this.rest.delete(Routes.channelMessage(channelId, messageId), { reason }),
    );
  }

  async bulkDeleteMessages(channelId: string, messageIds: string[], reason?: string): Promise<number> {
    if (messageIds.length === 0) return 0;
    let deleted = 0;
    for (let offset = 0; offset < messageIds.length; offset += 100) {
      const chunk = messageIds.slice(offset, offset + 100);
      try {
        if (chunk.length === 1) {
          await this.rest.delete(Routes.channelMessage(channelId, chunk[0] as string), { reason });
          deleted += 1;
        } else {
          await this.rest.post(Routes.channelBulkDelete(channelId), { body: { messages: chunk }, reason });
          deleted += chunk.length;
        }
      } catch (error) {
        if (isDiscordApiError(error) && Number(error.code) === BULK_DELETE_TOO_OLD) {
          // Messages older than 14 days cannot be bulk-deleted; delete one by one.
          for (const messageId of chunk) {
            try {
              await this.rest.delete(Routes.channelMessage(channelId, messageId), { reason });
              deleted += 1;
            } catch (singleError) {
              if (!(isDiscordApiError(singleError) && Number(singleError.code) === UNKNOWN_MESSAGE)) {
                this.fail("delete message", singleError);
              }
            }
          }
          continue;
        }
        if (isDiscordApiError(error) && Number(error.code) === UNKNOWN_MESSAGE) continue;
        this.fail("bulk delete messages", error);
      }
    }
    return deleted;
  }

  async getChannelMessages(channelId: string, options: FetchMessagesOptions = {}): Promise<DiscordMessage[]> {
    const query = new URLSearchParams({ limit: String(Math.min(100, Math.max(1, options.limit ?? 50))) });
    if (options.before) query.set("before", options.before);
    if (options.after) query.set("after", options.after);
    const raw = await this.call<RawMessage[]>("get channel messages", () =>
      this.rest.get(Routes.channelMessages(channelId), { query }),
    );
    return raw.map(toMessage);
  }

  async getChannelOverwrites(channelId: string): Promise<DiscordPermissionOverwrite[]> {
    const raw = await this.call<RawChannel>("get channel overwrites", () => this.rest.get(Routes.channel(channelId)));
    return (raw.permission_overwrites ?? []).map(toOverwrite);
  }

  async setChannelOverwrite(
    channelId: string,
    targetId: string,
    type: "role" | "member",
    permissions: OverwritePermissions,
    reason: string,
  ): Promise<void> {
    // Computed before the call so an unknown permission name surfaces as a
    // validation error instead of being mapped to an external-service error.
    const body = {
      type: type === "member" ? 1 : 0,
      allow: permissionBits(permissions.allow),
      deny: permissionBits(permissions.deny),
    };
    await this.call<unknown>("set channel overwrite", () =>
      this.rest.put(Routes.channelPermission(channelId, targetId), { body, reason }),
    );
  }

  async deleteChannelOverwrite(channelId: string, targetId: string, reason: string): Promise<void> {
    try {
      await this.rest.delete(Routes.channelPermission(channelId, targetId), { reason });
    } catch (error) {
      if (this.isNotFound(error)) return;
      this.fail("delete channel overwrite", error);
    }
  }

  async setChannelSlowmode(channelId: string, seconds: number, reason: string): Promise<void> {
    const value = Math.max(0, Math.min(21_600, Math.floor(seconds)));
    await this.call<RawChannel>("set slowmode", () =>
      this.rest.patch(Routes.channel(channelId), { body: { rate_limit_per_user: value }, reason }),
    );
  }

  async setChannelTopic(channelId: string, topic: string, reason: string): Promise<void> {
    await this.call<RawChannel>("set channel topic", () =>
      this.rest.patch(Routes.channel(channelId), { body: { topic }, reason }),
    );
  }

  /* --------------------------------- audit ---------------------------------- */

  async getAuditLogs(options: FetchAuditLogsOptions = {}): Promise<DiscordAuditLogEntry[]> {
    const query = new URLSearchParams({ limit: String(Math.min(100, Math.max(1, options.limit ?? 20))) });
    if (options.type !== undefined) query.set("action_type", String(options.type));
    const raw = await this.call<RawAuditLog>("get audit logs", () =>
      this.rest.get(Routes.guildAuditLog(this.guildId), { query }),
    );
    return raw.audit_log_entries.map((entry) => ({
      id: entry.id,
      actionType: entry.action_type,
      actorId: entry.user_id ?? null,
      targetId: entry.target_id ?? null,
      reason: entry.reason ?? null,
      changes: (entry.changes ?? []).map((change) => ({
        key: change.key,
        oldValue: change.old_value ?? null,
        newValue: change.new_value ?? null,
      })),
      createdAt: entry.timestamp,
    }));
  }
}

interface RawGuildWithCounts {
  id: string;
  name: string;
  owner_id: string;
  icon?: string | null;
  approximate_member_count?: number;
}
