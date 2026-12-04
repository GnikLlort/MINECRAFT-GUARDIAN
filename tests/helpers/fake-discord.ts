import type {
  CreateChannelInput,
  CreateRoleInput,
  DiscordAuditLogEntry,
  DiscordChannel,
  DiscordGateway,
  DiscordGuild,
  DiscordMember,
  DiscordMessage,
  DiscordMessagePayload,
  DiscordPermissionOverwrite,
  DiscordRole,
  DiscordUser,
  FetchAuditLogsOptions,
  FetchMessagesOptions,
  OverwritePermissions,
  UpdateChannelInput,
} from "@guardian/shared";
import { NotFoundError } from "@guardian/shared";

export interface RecordedCall {
  method: string;
  args: unknown[];
}

interface FakeChannel extends DiscordChannel {
  overwrites: DiscordPermissionOverwrite[];
}

/**
 * In-memory implementation of the Discord gateway port. It records every
 * mutation so tests can assert on the exact Discord side effects.
 */
export class FakeDiscordGateway implements DiscordGateway {
  readonly calls: RecordedCall[] = [];
  readonly roles = new Map<string, DiscordRole>();
  readonly memberRoles = new Map<string, Set<string>>();
  readonly channels = new Map<string, FakeChannel>();
  readonly messages: { channelId: string; payload: DiscordMessagePayload; id: string }[] = [];
  readonly dms: { userId: string; payload: DiscordMessagePayload }[] = [];
  readonly members = new Map<string, DiscordMember>();
  readonly timeouts = new Map<string, Date>();
  readonly bans = new Set<string>();
  /** Methods that should throw, keyed by method name. */
  readonly failures = new Map<string, Error>();
  /** When false, `sendDirectMessage` behaves like a closed DM. */
  dmsOpen = true;

  constructor(
    readonly guild: DiscordGuild = {
      id: "900000000000000001",
      name: "Test Guild",
      ownerId: "100000000000000001",
      memberCount: 10,
      iconUrl: null,
    },
  ) {}

  private record(method: string, ...args: unknown[]): void {
    this.calls.push({ method, args });
    const failure = this.failures.get(method);
    if (failure) throw failure;
  }

  callsTo(method: string): RecordedCall[] {
    return this.calls.filter((call) => call.method === method);
  }

  private requireChannel(channelId: string): FakeChannel {
    const channel = this.channels.get(channelId);
    if (!channel) throw new NotFoundError(`Channel ${channelId} not found`);
    return channel;
  }

  addChannel(channel: Partial<FakeChannel> & { id: string; name: string; type: number }): FakeChannel {
    const full: FakeChannel = {
      guildId: this.guild.id,
      parentId: null,
      position: 0,
      topic: null,
      overwrites: [],
      ...channel,
    };
    this.channels.set(full.id, full);
    return full;
  }

  addMember(member: DiscordMember): void {
    this.members.set(member.user.id, member);
    if (!this.memberRoles.has(member.user.id)) this.memberRoles.set(member.user.id, new Set(member.roleIds));
  }

  async getGuild(): Promise<DiscordGuild> {
    this.record("getGuild");
    return this.guild;
  }

  async getBotUser(): Promise<{ id: string; username: string }> {
    this.record("getBotUser");
    return { id: "999999999999999999", username: "Guardian" };
  }

  async getUser(userId: string): Promise<DiscordUser | null> {
    this.record("getUser", userId);
    return this.members.get(userId)?.user ?? null;
  }

  async getMember(userId: string): Promise<DiscordMember | null> {
    this.record("getMember", userId);
    const member = this.members.get(userId);
    if (!member) return null;
    return { ...member, roleIds: [...(this.memberRoles.get(userId) ?? new Set())] };
  }

  async getRoles(): Promise<DiscordRole[]> {
    this.record("getRoles");
    return [...this.roles.values()];
  }

  async getRole(roleId: string): Promise<DiscordRole | null> {
    this.record("getRole", roleId);
    return this.roles.get(roleId) ?? null;
  }

  async createRole(input: CreateRoleInput): Promise<DiscordRole> {
    this.record("createRole", input);
    const role: DiscordRole = {
      // Snowflake-shaped, because the database checks the format.
      id: String(930000000000000000n + BigInt(this.roles.size + 1)),
      name: input.name,
      position: this.roles.size,
      managed: false,
      mentionable: input.mentionable ?? false,
      hoist: input.hoist ?? false,
      color: input.color ?? 0,
      permissions: input.permissions ?? [],
    };
    this.roles.set(role.id, role);
    return role;
  }

  async deleteRole(roleId: string, reason: string): Promise<void> {
    this.record("deleteRole", roleId, reason);
    this.roles.delete(roleId);
  }

  async addMemberRole(userId: string, roleId: string, reason?: string): Promise<void> {
    this.record("addMemberRole", userId, roleId, reason);
    const set = this.memberRoles.get(userId) ?? new Set<string>();
    set.add(roleId);
    this.memberRoles.set(userId, set);
  }

  async removeMemberRole(userId: string, roleId: string, reason?: string): Promise<void> {
    this.record("removeMemberRole", userId, roleId, reason);
    this.memberRoles.get(userId)?.delete(roleId);
  }

  async kickMember(userId: string, reason: string): Promise<void> {
    this.record("kickMember", userId, reason);
    this.members.delete(userId);
  }

  async banMember(userId: string, reason: string, deleteMessageSeconds?: number): Promise<void> {
    this.record("banMember", userId, reason, deleteMessageSeconds);
    this.bans.add(userId);
  }

  async unbanMember(userId: string, reason: string): Promise<void> {
    this.record("unbanMember", userId, reason);
    this.bans.delete(userId);
  }

  async timeoutMember(userId: string, until: Date, reason: string): Promise<void> {
    this.record("timeoutMember", userId, until, reason);
    this.timeouts.set(userId, until);
  }

  async clearTimeout(userId: string, reason: string): Promise<void> {
    this.record("clearTimeout", userId, reason);
    this.timeouts.delete(userId);
  }

  async sendDirectMessage(userId: string, payload: DiscordMessagePayload): Promise<string | null> {
    this.record("sendDirectMessage", userId, payload);
    if (!this.dmsOpen) return null;
    this.dms.push({ userId, payload });
    return `dm-${this.dms.length}`;
  }

  async getChannels(): Promise<DiscordChannel[]> {
    this.record("getChannels");
    return [...this.channels.values()].map(({ overwrites: _overwrites, ...channel }) => channel);
  }

  async getChannel(channelId: string): Promise<DiscordChannel | null> {
    this.record("getChannel", channelId);
    const channel = this.channels.get(channelId);
    // A channel of another guild is invisible, like in the REST gateway.
    if (!channel || channel.guildId !== this.guild.id) return null;
    const { overwrites: _overwrites, ...rest } = channel;
    return rest;
  }

  async createChannel(input: CreateChannelInput): Promise<DiscordChannel> {
    this.record("createChannel", input);
    const channel = this.addChannel({
      // Snowflake-shaped, because the database checks the format.
      id: String(940000000000000000n + BigInt(this.channels.size + 1)),
      name: input.name,
      type: input.type,
      parentId: input.parentId ?? null,
      topic: input.topic ?? null,
      overwrites: (input.permissionOverwrites ?? []).map((overwrite) => ({
        id: overwrite.id,
        type: overwrite.type,
        allow: [...(overwrite.allow ?? [])],
        deny: [...(overwrite.deny ?? [])],
      })),
    });
    const { overwrites: _overwrites, ...rest } = channel;
    return rest;
  }

  async updateChannel(channelId: string, input: UpdateChannelInput, reason: string): Promise<DiscordChannel> {
    this.record("updateChannel", channelId, input, reason);
    const channel = this.requireChannel(channelId);
    if (input.name !== undefined) channel.name = input.name;
    if (input.topic !== undefined) channel.topic = input.topic;
    if (input.parentId !== undefined) channel.parentId = input.parentId;
    if (input.position !== undefined) channel.position = input.position;
    const { overwrites: _overwrites, ...rest } = channel;
    return rest;
  }

  async deleteChannel(channelId: string, reason: string): Promise<void> {
    this.record("deleteChannel", channelId, reason);
    this.channels.delete(channelId);
  }

  async sendChannelMessage(channelId: string, payload: DiscordMessagePayload): Promise<string> {
    this.record("sendChannelMessage", channelId, payload);
    this.requireChannel(channelId);
    const id = `message-${this.messages.length + 1}`;
    this.messages.push({ channelId, payload, id });
    return id;
  }

  async editChannelMessage(channelId: string, messageId: string, payload: DiscordMessagePayload): Promise<void> {
    this.record("editChannelMessage", channelId, messageId, payload);
    const message = this.messages.find((entry) => entry.id === messageId);
    if (message) message.payload = payload;
  }

  async deleteChannelMessage(channelId: string, messageId: string, reason?: string): Promise<void> {
    this.record("deleteChannelMessage", channelId, messageId, reason);
  }

  async bulkDeleteMessages(channelId: string, messageIds: string[], reason?: string): Promise<number> {
    this.record("bulkDeleteMessages", channelId, messageIds, reason);
    return messageIds.length;
  }

  async getChannelMessages(channelId: string, options?: FetchMessagesOptions): Promise<DiscordMessage[]> {
    this.record("getChannelMessages", channelId, options);
    void options;
    return [];
  }

  async getChannelOverwrites(channelId: string): Promise<DiscordPermissionOverwrite[]> {
    this.record("getChannelOverwrites", channelId);
    return this.requireChannel(channelId).overwrites.map((overwrite) => ({ ...overwrite, allow: [...overwrite.allow], deny: [...overwrite.deny] }));
  }

  async setChannelOverwrite(
    channelId: string,
    targetId: string,
    type: "role" | "member",
    permissions: OverwritePermissions,
    reason: string,
  ): Promise<void> {
    this.record("setChannelOverwrite", channelId, targetId, type, permissions, reason);
    const channel = this.requireChannel(channelId);
    const next: DiscordPermissionOverwrite = { id: targetId, type, allow: [...(permissions.allow ?? [])], deny: [...(permissions.deny ?? [])] };
    const index = channel.overwrites.findIndex((overwrite) => overwrite.id === targetId);
    if (index >= 0) channel.overwrites[index] = next;
    else channel.overwrites.push(next);
  }

  async deleteChannelOverwrite(channelId: string, targetId: string, reason: string): Promise<void> {
    this.record("deleteChannelOverwrite", channelId, targetId, reason);
    const channel = this.requireChannel(channelId);
    channel.overwrites = channel.overwrites.filter((overwrite) => overwrite.id !== targetId);
  }

  async setChannelSlowmode(channelId: string, seconds: number, reason: string): Promise<void> {
    this.record("setChannelSlowmode", channelId, seconds, reason);
  }

  async setChannelTopic(channelId: string, topic: string, reason: string): Promise<void> {
    this.record("setChannelTopic", channelId, topic, reason);
  }

  async getAuditLogs(options?: FetchAuditLogsOptions): Promise<DiscordAuditLogEntry[]> {
    this.record("getAuditLogs", options);
    return [];
  }
}
