/**
 * Discord gateway *port*.
 *
 * Domain packages depend on these plain interfaces, never on discord.js.
 * `packages/discord` provides the REST implementation; tests inject fakes.
 *
 * Permission names use the Discord permission flag names (for example
 * "ViewChannel", "SendMessages") so the port stays library independent.
 */

export interface DiscordUser {
  id: string;
  username: string;
  globalName: string | null;
  discriminator: string | null;
  avatarUrl: string | null;
  bot: boolean;
}

export interface DiscordMember {
  user: DiscordUser;
  nick: string | null;
  roleIds: string[];
  joinedAt: string | null;
  communicationDisabledUntil: string | null;
  pending: boolean;
}

export interface DiscordRole {
  id: string;
  name: string;
  position: number;
  managed: boolean;
  mentionable: boolean;
  hoist: boolean;
  color: number;
  /** Permission flag names granted by this role. */
  permissions: string[];
}

export interface DiscordChannel {
  id: string;
  guildId: string;
  name: string;
  /** Discord channel type integer. */
  type: number;
  parentId: string | null;
  position: number;
  topic: string | null;
}

export interface DiscordPermissionOverwrite {
  id: string;
  type: "role" | "member";
  /** Permission flag names explicitly allowed. */
  allow: string[];
  /** Permission flag names explicitly denied. */
  deny: string[];
}

export interface DiscordAttachment {
  id: string;
  name: string;
  url: string;
  size: number;
  contentType: string | null;
}

export interface DiscordMessage {
  id: string;
  channelId: string;
  authorId: string;
  content: string;
  createdAt: string;
  attachments: DiscordAttachment[];
}

export interface DiscordAuditLogChange {
  key: string;
  oldValue: unknown;
  newValue: unknown;
}

export interface DiscordAuditLogEntry {
  id: string;
  /** Discord audit log event type integer. */
  actionType: number;
  actorId: string | null;
  targetId: string | null;
  reason: string | null;
  changes: DiscordAuditLogChange[];
  createdAt: string;
}

export interface DiscordGuild {
  id: string;
  name: string;
  ownerId: string;
  memberCount: number;
  iconUrl: string | null;
}

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordEmbed {
  title?: string;
  description?: string;
  color?: number;
  url?: string;
  timestamp?: string;
  footer?: { text: string; iconUrl?: string };
  author?: { name: string; iconUrl?: string; url?: string };
  thumbnail?: { url: string };
  image?: { url: string };
  fields?: DiscordEmbedField[];
}

export interface DiscordMessagePayload {
  content?: string;
  embeds?: DiscordEmbed[];
  /** discord.js component builders or raw component JSON. */
  components?: unknown[];
  allowedMentions?: { parse?: ("users" | "roles" | "everyone")[]; users?: string[]; roles?: string[] };
}

export interface CreateChannelInput {
  name: string;
  /** Discord channel type integer (0 = text, 4 = category). */
  type: number;
  parentId?: string | null;
  topic?: string;
  position?: number;
  permissionOverwrites?: { id: string; type: "role" | "member"; allow?: string[]; deny?: string[] }[];
  reason?: string;
}

export interface UpdateChannelInput {
  name?: string;
  /** `null` clears the topic. */
  topic?: string | null;
  /** `null` moves the channel out of its category. */
  parentId?: string | null;
  position?: number;
}

export interface CreateRoleInput {
  name: string;
  color?: number;
  hoist?: boolean;
  mentionable?: boolean;
  permissions?: string[];
  reason?: string;
}

export interface OverwritePermissions {
  allow?: string[];
  deny?: string[];
}

export interface FetchMessagesOptions {
  limit?: number;
  before?: string;
  after?: string;
}

export interface FetchAuditLogsOptions {
  /** Discord audit log event type integer. */
  type?: number;
  limit?: number;
}

/**
 * Every Discord mutation the application performs goes through this
 * interface. Implementations must throw `AppError` with code
 * `EXTERNAL_SERVICE` (or `NOT_FOUND`) on failure.
 */
export interface DiscordGateway {
  // Guild + users
  getGuild(): Promise<DiscordGuild>;
  getBotUser(): Promise<{ id: string; username: string }>;
  getUser(userId: string): Promise<DiscordUser | null>;
  getMember(userId: string): Promise<DiscordMember | null>;

  // Roles
  getRoles(): Promise<DiscordRole[]>;
  getRole(roleId: string): Promise<DiscordRole | null>;
  createRole(input: CreateRoleInput): Promise<DiscordRole>;
  deleteRole(roleId: string, reason: string): Promise<void>;

  // Member actions
  addMemberRole(userId: string, roleId: string, reason?: string): Promise<void>;
  removeMemberRole(userId: string, roleId: string, reason?: string): Promise<void>;
  kickMember(userId: string, reason: string): Promise<void>;
  banMember(userId: string, reason: string, deleteMessageSeconds?: number): Promise<void>;
  unbanMember(userId: string, reason: string): Promise<void>;
  timeoutMember(userId: string, until: Date, reason: string): Promise<void>;
  clearTimeout(userId: string, reason: string): Promise<void>;
  /** Returns the message ID, or null when the user's DMs are closed. */
  sendDirectMessage(userId: string, payload: DiscordMessagePayload): Promise<string | null>;

  // Channels
  getChannels(): Promise<DiscordChannel[]>;
  getChannel(channelId: string): Promise<DiscordChannel | null>;
  createChannel(input: CreateChannelInput): Promise<DiscordChannel>;
  /** Changes the name, topic, category or position of a channel. */
  updateChannel(channelId: string, input: UpdateChannelInput, reason: string): Promise<DiscordChannel>;
  deleteChannel(channelId: string, reason: string): Promise<void>;
  sendChannelMessage(channelId: string, payload: DiscordMessagePayload): Promise<string>;
  editChannelMessage(channelId: string, messageId: string, payload: DiscordMessagePayload): Promise<void>;
  deleteChannelMessage(channelId: string, messageId: string, reason?: string): Promise<void>;
  /** Returns the number of messages actually deleted. */
  bulkDeleteMessages(channelId: string, messageIds: string[], reason?: string): Promise<number>;
  getChannelMessages(channelId: string, options?: FetchMessagesOptions): Promise<DiscordMessage[]>;
  getChannelOverwrites(channelId: string): Promise<DiscordPermissionOverwrite[]>;
  setChannelOverwrite(
    channelId: string,
    targetId: string,
    type: "role" | "member",
    permissions: OverwritePermissions,
    reason: string,
  ): Promise<void>;
  deleteChannelOverwrite(channelId: string, targetId: string, reason: string): Promise<void>;
  setChannelSlowmode(channelId: string, seconds: number, reason: string): Promise<void>;
  setChannelTopic(channelId: string, topic: string, reason: string): Promise<void>;

  // Audit
  getAuditLogs(options?: FetchAuditLogsOptions): Promise<DiscordAuditLogEntry[]>;
}

/** Discord channel types used by the application. */
export const DISCORD_CHANNEL_TYPE = {
  GUILD_TEXT: 0,
  GUILD_VOICE: 2,
  GUILD_CATEGORY: 4,
  GUILD_ANNOUNCEMENT: 5,
  ANNOUNCEMENT_THREAD: 5 + 6,
  PUBLIC_THREAD: 11,
  PRIVATE_THREAD: 12,
  GUILD_FORUM: 15,
} as const;

/** Discord audit log event types used by the application. */
export const DISCORD_AUDIT_EVENT = {
  GUILD_UPDATE: 1,
  CHANNEL_CREATE: 10,
  CHANNEL_UPDATE: 11,
  CHANNEL_DELETE: 12,
  CHANNEL_OVERWRITE_CREATE: 13,
  CHANNEL_OVERWRITE_UPDATE: 14,
  CHANNEL_OVERWRITE_DELETE: 15,
  MEMBER_KICK: 20,
  MEMBER_PRUNE: 21,
  MEMBER_BAN_ADD: 22,
  MEMBER_BAN_REMOVE: 23,
  MEMBER_UPDATE: 24,
  MEMBER_ROLE_UPDATE: 25,
  ROLE_CREATE: 30,
  ROLE_UPDATE: 31,
  ROLE_DELETE: 32,
  WEBHOOK_CREATE: 50,
  WEBHOOK_UPDATE: 51,
  WEBHOOK_DELETE: 52,
  MESSAGE_DELETE: 72,
  MESSAGE_BULK_DELETE: 73,
} as const;

/** Permission flag names used in managed overwrites. */
export const DISCORD_PERMISSION = {
  VIEW_CHANNEL: "ViewChannel",
  SEND_MESSAGES: "SendMessages",
  ADD_REACTIONS: "AddReactions",
  ATTACH_FILES: "AttachFiles",
  EMBED_LINKS: "EmbedLinks",
  MANAGE_MESSAGES: "ManageMessages",
  MANAGE_CHANNELS: "ManageChannels",
  MANAGE_ROLES: "ManageRoles",
  MANAGE_GUILD: "ManageGuild",
  KICK_MEMBERS: "KickMembers",
  BAN_MEMBERS: "BanMembers",
  MODERATE_MEMBERS: "ModerateMembers",
  ADMINISTRATOR: "Administrator",
  VIEW_AUDIT_LOG: "ViewAuditLog",
  READ_MESSAGE_HISTORY: "ReadMessageHistory",
  MENTION_EVERYONE: "MentionEveryone",
  CONNECT: "Connect",
  SPEAK: "Speak",
} as const;
