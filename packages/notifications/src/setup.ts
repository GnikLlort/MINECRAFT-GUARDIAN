import {
  claimSetupOperation,
  createSetupOperation,
  getManagedChannelByPurpose,
  getSetupOperation,
  listSetupOperations,
  listStaleRunningOperations,
  updateSetupOperation,
  upsertManagedChannel,
  writeAuditLog,
  type ChannelSetupItem,
  type ChannelSetupOperationRow,
  type ChannelSetupRole,
  type ChannelVisibility,
  type Database,
} from "@guardian/database";
import {
  ConflictError,
  DISCORD_CHANNEL_TYPE,
  DISCORD_PERMISSION,
  NotFoundError,
  ValidationError,
  type CreateChannelInput,
  type DiscordGateway,
  type Logger,
} from "@guardian/shared";
import { getNotificationCategory } from "./categories.js";
import type { ChannelDirectory, ChannelInfo, ChannelVisibilityState, GuildChannelSnapshot } from "./channels.js";
import type { NotificationRouter } from "./router.js";

/* -------------------------------------------------------------------------- */
/* Default structure                                                           */
/* -------------------------------------------------------------------------- */

export interface SetupChannelDefinition {
  key: string;
  name: string;
  topic: string;
  visibility: ChannelVisibility;
  /** Notification categories routed to the channel when it is set up. */
  links: string[];
}

export interface SetupGroupDefinition {
  key: string;
  label: string;
  description: string;
  channels: SetupChannelDefinition[];
}

/**
 * The recommended layout. Nothing here is mandatory: the owner picks the
 * groups and can reuse, rename or skip every single channel.
 */
export const DEFAULT_CHANNEL_STRUCTURE: readonly SetupGroupDefinition[] = [
  {
    key: "COMMUNITY",
    label: "Community",
    description: "Public channels for members.",
    channels: [
      { key: "welcome", name: "welcome", topic: "Welcome to the server", visibility: "public_readonly", links: ["community.welcome", "community.goodbye"] },
      { key: "level-ups", name: "level-ups", topic: "Level-up announcements", visibility: "public_readonly", links: ["community.level_up"] },
      { key: "giveaways", name: "giveaways", topic: "Giveaway announcements", visibility: "public_readonly", links: ["community.giveaway", "community.giveaway_ending"] },
      { key: "giveaway-winners", name: "giveaway-winners", topic: "Giveaway winners", visibility: "public_readonly", links: ["community.giveaway_winner"] },
      { key: "suggestions", name: "suggestions", topic: "Member suggestions", visibility: "public_chat", links: ["community.suggestion", "community.suggestion_status"] },
      { key: "polls", name: "polls", topic: "Community polls", visibility: "public_readonly", links: ["community.poll", "community.poll_results"] },
      { key: "events", name: "events", topic: "Community events and reminders", visibility: "public_readonly", links: ["community.event"] },
      { key: "starboard", name: "starboard", topic: "Starred messages", visibility: "public_readonly", links: ["community.starboard"] },
    ],
  },
  {
    key: "SECURITY",
    label: "Security",
    description: "Staff-only security logs.",
    channels: [
      {
        key: "security-alerts",
        name: "security-alerts",
        topic: "Security alerts",
        visibility: "staff_log",
        links: ["security.suspicious_account", "security.bot_detection", "security.suspicious_activity", "security.lockdown", "security.lockdown_restored"],
      },
      { key: "raid-alerts", name: "raid-alerts", topic: "Raid detection alerts", visibility: "staff_log", links: ["security.raid_alert", "security.mass_join"] },
      { key: "verification-logs", name: "verification-logs", topic: "Verification and CAPTCHA alerts", visibility: "staff_log", links: ["security.captcha"] },
    ],
  },
  {
    key: "MODERATION",
    label: "Moderation",
    description: "Staff-only moderation logs.",
    channels: [
      {
        key: "mod-logs",
        name: "mod-logs",
        topic: "Moderation cases and message logs",
        visibility: "staff_log",
        links: ["moderation.ban", "moderation.kick", "moderation.timeout", "moderation.warning", "moderation.case_update", "moderation.message_delete", "moderation.message_edit"],
      },
      { key: "automod-logs", name: "automod-logs", topic: "AutoMod actions", visibility: "staff_log", links: ["moderation.automod"] },
      { key: "appeals", name: "appeals", topic: "Moderation appeals", visibility: "staff_log", links: ["moderation.appeal", "moderation.appeal_decision"] },
    ],
  },
  {
    key: "MINECRAFT",
    label: "Minecraft",
    description: "Server status for members and monitoring alerts for staff.",
    channels: [
      {
        key: "minecraft-status",
        name: "minecraft-status",
        topic: "Minecraft server status",
        visibility: "public_readonly",
        links: ["minecraft.offline", "minecraft.recovery", "minecraft.status_update"],
      },
      { key: "minecraft-alerts", name: "minecraft-alerts", topic: "Monitoring errors and maintenance", visibility: "staff_log", links: ["minecraft.error", "minecraft.maintenance"] },
    ],
  },
  {
    key: "SUPPORT",
    label: "Support",
    description: "Staff-only ticket notifications.",
    channels: [
      { key: "support-logs", name: "support-logs", topic: "Support activity", visibility: "staff_log", links: ["tickets.support_activity"] },
      {
        key: "ticket-notifications",
        name: "ticket-notifications",
        topic: "New, assigned, escalated and closed tickets",
        visibility: "staff_log",
        links: ["tickets.new", "tickets.assignment", "tickets.escalation", "tickets.closure"],
      },
    ],
  },
] as const;

export const VISIBILITY_LABELS: Record<ChannelVisibility, string> = {
  public_readonly: "Public, read-only",
  public_chat: "Public, members can post",
  staff_only: "Staff only, staff can post",
  staff_log: "Staff only, read-only log",
  support_team: "Support team only",
};

export function isPublicVisibility(visibility: ChannelVisibility): boolean {
  return visibility === "public_readonly" || visibility === "public_chat";
}

const PUBLIC_PERMISSIONS = [DISCORD_PERMISSION.VIEW_CHANNEL, DISCORD_PERMISSION.READ_MESSAGE_HISTORY];
const CHAT_PERMISSIONS = [
  DISCORD_PERMISSION.VIEW_CHANNEL,
  DISCORD_PERMISSION.SEND_MESSAGES,
  DISCORD_PERMISSION.ADD_REACTIONS,
  DISCORD_PERMISSION.ATTACH_FILES,
  DISCORD_PERMISSION.EMBED_LINKS,
  DISCORD_PERMISSION.READ_MESSAGE_HISTORY,
  "CreatePublicThreads",
  "SendMessagesInThreads",
];
const STAFF_POST_PERMISSIONS = [
  DISCORD_PERMISSION.VIEW_CHANNEL,
  DISCORD_PERMISSION.SEND_MESSAGES,
  DISCORD_PERMISSION.ADD_REACTIONS,
  DISCORD_PERMISSION.ATTACH_FILES,
  DISCORD_PERMISSION.EMBED_LINKS,
  DISCORD_PERMISSION.READ_MESSAGE_HISTORY,
  DISCORD_PERMISSION.MANAGE_MESSAGES,
];
const BOT_PERMISSIONS = [
  DISCORD_PERMISSION.VIEW_CHANNEL,
  DISCORD_PERMISSION.SEND_MESSAGES,
  DISCORD_PERMISSION.EMBED_LINKS,
  DISCORD_PERMISSION.READ_MESSAGE_HISTORY,
  DISCORD_PERMISSION.ATTACH_FILES,
];
const READ_ONLY_DENY = [
  DISCORD_PERMISSION.SEND_MESSAGES,
  DISCORD_PERMISSION.ADD_REACTIONS,
  "CreatePublicThreads",
  "CreatePrivateThreads",
  "SendMessagesInThreads",
];

export interface OverwriteInput {
  id: string;
  type: "role" | "member";
  allow: string[];
  deny: string[];
}

/**
 * The permission overwrites of a visibility preset. The bot always keeps its
 * own access, and ordinary members never gain access to a staff channel.
 */
export function buildOverwrites(input: {
  visibility: ChannelVisibility;
  staffRoleIds: string[];
  guildId: string;
  botUserId: string;
}): OverwriteInput[] {
  const everyone = (allow: string[], deny: string[]): OverwriteInput => ({ id: input.guildId, type: "role", allow, deny });
  const staff = (allow: string[]): OverwriteInput[] =>
    input.staffRoleIds.map((id) => ({ id, type: "role" as const, allow: [...allow], deny: [] }));
  const bot: OverwriteInput = { id: input.botUserId, type: "member", allow: [...BOT_PERMISSIONS], deny: [] };
  switch (input.visibility) {
    case "public_readonly":
      return [everyone([...PUBLIC_PERMISSIONS], [...READ_ONLY_DENY]), bot];
    case "public_chat":
      return [everyone([...CHAT_PERMISSIONS], []), bot];
    case "staff_only":
      return [everyone([], [DISCORD_PERMISSION.VIEW_CHANNEL]), ...staff(STAFF_POST_PERMISSIONS), bot];
    case "staff_log":
      return [everyone([], [DISCORD_PERMISSION.VIEW_CHANNEL]), ...staff([...PUBLIC_PERMISSIONS]), bot];
    case "support_team":
      return [
        everyone([], [DISCORD_PERMISSION.VIEW_CHANNEL]),
        ...staff(CHAT_PERMISSIONS.filter((name) => name !== "CreatePublicThreads" && name !== "SendMessagesInThreads")),
        bot,
      ];
  }
}

const CHANNEL_NAME = /^[a-z0-9][a-z0-9-_]{0,99}$/;

/** Discord channel names are lower case and hyphenated. */
export function normaliseChannelName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100);
}

function normaliseForMatch(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/* -------------------------------------------------------------------------- */
/* Plan                                                                        */
/* -------------------------------------------------------------------------- */

export interface SetupCandidate {
  id: string;
  name: string;
  visibility: ChannelVisibilityState;
  accessible: boolean;
}

export interface SetupChannelProposal {
  key: string;
  name: string;
  topic: string;
  visibility: ChannelVisibility;
  links: string[];
  action: "create" | "reuse";
  existingChannelId: string | null;
  existingChannelName: string | null;
  /** Why an existing channel is proposed. */
  match: "managed" | "routed" | "name" | null;
  candidates: SetupCandidate[];
  /** The existing channel's visibility differs from the preset. */
  visibilityMismatch: boolean;
  /** Applying the preset would replace existing overwrites. */
  hasOverwrites: boolean;
  isNew: boolean;
}

export interface SetupGroupProposal {
  key: string;
  label: string;
  description: string;
  category: {
    key: string;
    name: string;
    action: "create" | "reuse";
    existingChannelId: string | null;
    existingChannelName: string | null;
    candidates: SetupCandidate[];
  };
  channels: SetupChannelProposal[];
}

export interface SetupPlan {
  guild: { id: string; name: string; memberCount: number };
  botPermissions: Record<string, boolean>;
  missingPermissions: string[];
  canCreateChannels: boolean;
  canCreateRoles: boolean;
  roles: { id: string; name: string; managed: boolean; position: number; suggested: boolean }[];
  groups: SetupGroupProposal[];
  running: boolean;
  operations: { id: string; status: string; createdAt: Date; finishedAt: Date | null; created: number; reused: number; failed: number }[];
}

export interface SetupItemOverride {
  key: string;
  action?: "create" | "reuse" | "skip";
  existingChannelId?: string | null;
  visibility?: ChannelVisibility;
  applyPermissions?: boolean;
  name?: string;
}

export interface SetupDraftInput {
  groups: string[];
  staffRoleIds: string[];
  rolesToCreate: string[];
  items?: SetupItemOverride[];
}

export interface SetupSummary {
  created: number;
  reused: number;
  skipped: number;
  failed: number;
  rolesCreated: number;
  routesLinked: number;
}

export interface ServerSetupOptions {
  db: Database;
  discord: DiscordGateway;
  logger: Logger;
  directory: ChannelDirectory;
  router: NotificationRouter;
  /** A run that has not progressed for this long is treated as crashed. */
  staleRunMs?: number;
}

export interface CreateChannelRequest {
  kind: "text" | "category";
  name: string;
  parentId?: string | null;
  topic?: string | null;
  visibility: ChannelVisibility;
  staffRoleIds: string[];
  links?: string[];
}

function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 300);
}

function summaryOf(operation: ChannelSetupOperationRow): SetupSummary {
  const items = operation.items;
  return {
    created: items.filter((item) => item.status === "created").length,
    reused: items.filter((item) => item.status === "reused").length,
    skipped: items.filter((item) => item.status === "skipped").length,
    failed: items.filter((item) => item.status === "failed" || (item.error !== null && item.status !== "skipped")).length,
    rolesCreated: operation.roles.filter((role) => role.status === "created").length,
    routesLinked: items.reduce((sum, item) => sum + (item.status === "created" || item.status === "reused" ? item.links.length : 0), 0),
  };
}

/**
 * Automatic Server Setup.
 *
 * The service never changes Discord before the owner has seen a plan and
 * confirmed it: `createDraft` only writes a plan to the database, `confirm`
 * records the approval, and `apply` performs the approved work. Applying is
 * resumable and idempotent: finished items are verified instead of repeated,
 * and a channel that already exists is adopted rather than duplicated.
 */
export class ServerSetupService {
  private readonly staleRunMs: number;

  constructor(private readonly options: ServerSetupOptions) {
    this.staleRunMs = options.staleRunMs ?? 5 * 60_000;
  }

  /* --------------------------------- plan --------------------------------- */

  /** Inspects the guild and proposes what setup would do. Read-only. */
  async plan(): Promise<SetupPlan> {
    const { db, directory } = this.options;
    const snapshot = await directory.snapshot(true);
    const claimed = new Set<string>();
    const operations = await listSetupOperations(db, snapshot.guild.id, 5);
    const groups: SetupGroupProposal[] = [];

    for (const group of DEFAULT_CHANNEL_STRUCTURE) {
      const categoryKey = `category:${group.key}`;
      const managedCategory = await getManagedChannelByPurpose(db, snapshot.guild.id, categoryKey);
      const categoryCandidates = snapshot.categories.map((category) => ({
        id: category.id,
        name: category.name,
        visibility: category.visibility,
        accessible: category.accessible,
      }));
      const categoryMatch =
        (managedCategory && snapshot.categories.find((category) => category.id === managedCategory.channelId)) ||
        snapshot.categories.find((category) => normaliseForMatch(category.name) === normaliseForMatch(group.key));
      if (categoryMatch) claimed.add(categoryMatch.id);

      const channels: SetupChannelProposal[] = [];
      for (const definition of group.channels) {
        const candidates = snapshot.channels
          .filter((channel) => channel.selectable && !claimed.has(channel.id))
          .map((channel) => ({ id: channel.id, name: channel.name, visibility: channel.visibility, accessible: channel.accessible }));
        let match: { channel: ChannelInfo; reason: SetupChannelProposal["match"] } | null = null;
        const managed = await getManagedChannelByPurpose(db, snapshot.guild.id, `channel:${definition.key}`);
        if (managed) {
          const channel = snapshot.channels.find((candidate) => candidate.id === managed.channelId);
          if (channel) match = { channel, reason: "managed" };
        }
        if (!match) {
          const routed = snapshot.channels.find(
            (channel) => channel.selectable && !claimed.has(channel.id) && definition.links.some((category) => channel.routes.includes(category)),
          );
          if (routed) match = { channel: routed, reason: "routed" };
        }
        if (!match) {
          const byName = snapshot.channels.find(
            (channel) => channel.selectable && !claimed.has(channel.id) && normaliseForMatch(channel.name) === normaliseForMatch(definition.name),
          );
          if (byName) match = { channel: byName, reason: "name" };
        }
        if (match) claimed.add(match.channel.id);
        const expectPublic = isPublicVisibility(definition.visibility);
        channels.push({
          key: definition.key,
          name: definition.name,
          topic: definition.topic,
          visibility: definition.visibility,
          links: [...definition.links],
          action: match ? "reuse" : "create",
          existingChannelId: match?.channel.id ?? null,
          existingChannelName: match?.channel.name ?? null,
          match: match?.reason ?? null,
          candidates,
          visibilityMismatch: match ? (match.channel.visibility === "public") !== expectPublic : false,
          hasOverwrites: (match?.channel.overwriteCount ?? 0) > 0,
          isNew: match === null,
        });
      }

      groups.push({
        key: group.key,
        label: group.label,
        description: group.description,
        category: {
          key: categoryKey,
          name: group.key,
          action: categoryMatch ? "reuse" : "create",
          existingChannelId: categoryMatch?.id ?? null,
          existingChannelName: categoryMatch?.name ?? null,
          candidates: categoryCandidates,
        },
        channels,
      });
    }

    return {
      guild: { id: snapshot.guild.id, name: snapshot.guild.name, memberCount: snapshot.guild.memberCount },
      botPermissions: snapshot.botPermissions,
      missingPermissions: snapshot.missingGuildPermissions,
      canCreateChannels: snapshot.botPermissions[DISCORD_PERMISSION.MANAGE_CHANNELS] === true,
      canCreateRoles: snapshot.botPermissions[DISCORD_PERMISSION.MANAGE_ROLES] === true,
      roles: snapshot.roles.map((role) => ({
        id: role.id,
        name: role.name,
        managed: role.managed,
        position: role.position,
        suggested: !role.managed && /staff|mod|admin|support|team|manager/i.test(role.name),
      })),
      groups,
      running: operations.some((operation) => operation.status === "running"),
      operations: operations.map((operation) => {
        const summary = summaryOf(operation);
        return {
          id: operation.id,
          status: operation.status,
          createdAt: operation.createdAt,
          finishedAt: operation.finishedAt,
          created: summary.created,
          reused: summary.reused,
          failed: summary.failed,
        };
      }),
    };
  }

  /* -------------------------------- drafts -------------------------------- */

  /** Validates the owner's choices and stores them as a draft. Nothing is sent to Discord. */
  async createDraft(input: SetupDraftInput, actorId: string, ipAddress: string | null = null): Promise<ChannelSetupOperationRow> {
    const { db, directory } = this.options;
    const snapshot = await directory.snapshot(true);
    const groups = DEFAULT_CHANNEL_STRUCTURE.filter((group) => input.groups.includes(group.key));
    if (groups.length === 0) throw new ValidationError("Select at least one channel group");

    const overrides = new Map((input.items ?? []).map((item) => [item.key, item]));
    const staffRoleIds = [...new Set(input.staffRoleIds)];
    for (const roleId of staffRoleIds) {
      if (!snapshot.roles.some((role) => role.id === roleId)) {
        throw new ValidationError("One of the selected staff roles does not exist in this server");
      }
    }
    const roleNames = [...new Set(input.rolesToCreate.map((name) => name.trim()).filter((name) => name.length > 0))];
    if (roleNames.length > 5) throw new ValidationError("At most five roles can be created in one setup");
    const roles: ChannelSetupRole[] = roleNames.map((name) => {
      if (name.length < 2 || name.length > 100) throw new ValidationError("Role names must be between 2 and 100 characters");
      const existing = snapshot.roles.find((role) => role.name.toLowerCase() === name.toLowerCase());
      return existing
        ? { name, roleId: existing.id, status: "existing", error: null }
        : { name, roleId: null, status: "pending", error: null };
    });
    const pendingRoleCount = roles.filter((role) => role.status === "pending").length;
    if (pendingRoleCount > 0 && !snapshot.botPermissions[DISCORD_PERMISSION.MANAGE_ROLES]) {
      throw new ValidationError("The bot does not have the Manage Roles permission, so it cannot create the requested roles");
    }

    const items: ChannelSetupItem[] = [];
    for (const group of groups) {
      const categoryKey = `category:${group.key}`;
      const categoryOverride = overrides.get(categoryKey);
      const categoryItem: ChannelSetupItem = {
        key: categoryKey,
        kind: "category",
        name: group.key,
        parentKey: null,
        topic: null,
        visibility: group.channels.every((channel) => !isPublicVisibility(channel.visibility)) ? "staff_log" : "public_chat",
        staffRoleIds,
        action: "create",
        existingChannelId: null,
        applyPermissions: categoryOverride?.applyPermissions ?? false,
        links: [],
        status: "pending",
        channelId: null,
        error: null,
      };
      // A category is only reused when the owner says so; the plan already
      // tells them which one would be picked.
      if (categoryOverride?.action === "reuse") {
        const target = snapshot.categories.find((category) => category.id === categoryOverride.existingChannelId);
        if (!target) throw new ValidationError(`Choose an existing category for ${group.label}`);
        categoryItem.existingChannelId = target.id;
      } else if (categoryOverride?.action === "create" || categoryOverride === undefined) {
        const managed = await getManagedChannelByPurpose(db, snapshot.guild.id, categoryKey);
        const existing = managed ? snapshot.categories.find((category) => category.id === managed.channelId) : null;
        if (existing) {
          categoryItem.action = "reuse";
          categoryItem.existingChannelId = existing.id;
        } else {
          categoryItem.action = "create";
        }
      } else {
        categoryItem.action = "skip";
      }
      this.assertStaffRolesAvailable(categoryItem, staffRoleIds, roles);
      items.push(categoryItem);

      for (const definition of group.channels) {
        const override = overrides.get(definition.key);
        const item: ChannelSetupItem = {
          key: `channel:${definition.key}`,
          kind: "text",
          name: override?.name ? normaliseChannelName(override.name) : definition.name,
          parentKey: categoryKey,
          topic: definition.topic,
          visibility: override?.visibility ?? definition.visibility,
          staffRoleIds,
          action: "create",
          existingChannelId: null,
          applyPermissions: override?.applyPermissions ?? false,
          links: [...definition.links],
          status: "pending",
          channelId: null,
          error: null,
        };
        if (!CHANNEL_NAME.test(item.name)) throw new ValidationError(`"${item.name}" is not a valid channel name`);
        const action = override?.action ?? "create";
        if (action === "skip") {
          item.action = "skip";
        } else if (action === "reuse") {
          const target = snapshot.channels.find((channel) => channel.id === override?.existingChannelId);
          if (!target || !target.selectable) throw new ValidationError(`Choose an existing text channel for #${definition.name}`);
          item.action = "reuse";
          item.existingChannelId = target.id;
        } else {
          const managed = await getManagedChannelByPurpose(db, snapshot.guild.id, item.key);
          const existing = managed ? snapshot.channels.find((channel) => channel.id === managed.channelId) : null;
          if (existing) {
            item.action = "reuse";
            item.existingChannelId = existing.id;
          }
        }
        this.assertStaffRolesAvailable(item, staffRoleIds, roles);
        this.assertLinksAllowed(item, snapshot, override?.applyPermissions ?? false);
        items.push(item);
      }
    }

    const operation = await createSetupOperation(db, {
      guildId: snapshot.guild.id,
      items,
      roles,
      staffRoleIds,
      createdBy: actorId,
    });
    await writeAuditLog(db, {
      actorId,
      actorType: "discord_user",
      action: "channel_setup.draft_created",
      targetType: "channel_setup",
      targetId: operation.id,
      result: "success",
      metadata: { groups: groups.map((group) => group.key), items: items.length, rolesToCreate: roleNames },
      ipAddress,
    });
    return operation;
  }

  /** Records the owner's explicit approval. Still nothing is created. */
  async confirm(id: string, actorId: string, ipAddress: string | null = null): Promise<ChannelSetupOperationRow> {
    const { db } = this.options;
    const operation = await this.get(id);
    if (operation.status === "running") throw new ConflictError("This setup is already running");
    if (operation.status === "draft") {
      const updated = await updateSetupOperation(db, id, {
        status: "confirmed",
        confirmedBy: actorId,
        confirmedAt: new Date(),
      });
      await writeAuditLog(db, {
        actorId,
        actorType: "discord_user",
        action: "channel_setup.confirmed",
        targetType: "channel_setup",
        targetId: id,
        result: "success",
        metadata: { items: operation.items.length },
        ipAddress,
      });
      if (!updated) throw new NotFoundError("Setup operation not found");
      return updated;
    }
    return operation;
  }

  /* --------------------------------- apply -------------------------------- */

  /**
   * Performs the approved work. Safe to call again after a partial failure:
   * finished items are verified, not repeated, and the guild is re-read
   * before anything is created.
   */
  async apply(id: string, actorId: string, ipAddress: string | null = null): Promise<{ operation: ChannelSetupOperationRow; summary: SetupSummary }> {
    const { db, discord, directory } = this.options;
    const operation = await this.get(id);
    if (operation.status === "draft") throw new ConflictError("Confirm the setup before applying it");
    if (operation.status === "running") throw new ConflictError("This setup is already running");

    let claimed = await claimSetupOperation(db, id);
    if (!claimed) {
      // A run that stopped making progress was left behind by a crashed
      // process; release it so the owner can resume.
      const stale = await listStaleRunningOperations(db, new Date(Date.now() - this.staleRunMs));
      const mine = stale.filter((entry) => entry.guildId === operation.guildId && entry.id !== id);
      if (mine.length === 0) throw new ConflictError("Another setup is already running for this server");
      for (const entry of mine) {
        await updateSetupOperation(db, entry.id, { status: "partial", finishedAt: new Date() });
        this.options.logger.warn({ operationId: entry.id }, "released a stale channel setup run");
      }
      claimed = await claimSetupOperation(db, id);
      if (!claimed) throw new ConflictError("Another setup is already running for this server");
    }

    const items = claimed.items.map((item) => ({ ...item, links: [...item.links], staffRoleIds: [...item.staffRoleIds] }));
    const roles = claimed.roles.map((role) => ({ ...role }));
    const persist = async (): Promise<void> => {
      await updateSetupOperation(db, id, { items, roles });
    };

    try {
      const snapshot = await directory.snapshot(true);
      const guildId = snapshot.guild.id;
      const live = new Map<string, ChannelInfo>([...snapshot.channels, ...snapshot.categories].map((channel) => [channel.id, channel]));
      const staffRoleIds = new Set<string>(claimed.staffRoleIds);
      let routesLinked = 0;

      for (const role of roles) {
        if (role.status === "created" || role.status === "existing") {
          if (role.roleId) staffRoleIds.add(role.roleId);
          continue;
        }
        const existing = snapshot.roles.find((candidate) => candidate.name.toLowerCase() === role.name.toLowerCase());
        if (existing) {
          role.roleId = existing.id;
          role.status = "existing";
          role.error = null;
          staffRoleIds.add(existing.id);
          continue;
        }
        if (!snapshot.botPermissions[DISCORD_PERMISSION.MANAGE_ROLES]) {
          role.status = "failed";
          role.error = "The bot does not have the Manage Roles permission";
          continue;
        }
        try {
          const created = await discord.createRole({ name: role.name, permissions: [], reason: "Guardian server setup" });
          role.roleId = created.id;
          role.status = "created";
          role.error = null;
          staffRoleIds.add(created.id);
        } catch (error) {
          role.status = "failed";
          role.error = describe(error);
        }
      }
      await persist();

      const categoryIds = new Map<string, string>();
      const fail = (item: ChannelSetupItem, message: string): void => {
        item.status = "failed";
        item.error = message;
        this.options.logger.warn({ operationId: id, key: item.key, message }, "channel setup item failed");
      };

      const process = async (item: ChannelSetupItem): Promise<void> => {
        if (item.action === "skip") {
          item.status = "skipped";
          item.error = null;
          return;
        }
        const parentId = item.parentKey ? (categoryIds.get(item.parentKey) ?? null) : null;

        if ((item.status === "created" || item.status === "reused") && item.channelId) {
          // Finished by an earlier run: verify instead of repeating.
          if (live.has(item.channelId)) {
            if (item.kind === "category") categoryIds.set(item.key, item.channelId);
            routesLinked += await this.linkRoutes(item, actorId);
            return;
          }
          item.status = "pending";
          item.channelId = null;
          item.error = "The channel was deleted after it was created; it will be created again";
        }

        if (item.action === "reuse") {
          const target = item.existingChannelId ? live.get(item.existingChannelId) : undefined;
          if (!target) {
            fail(item, "The selected channel no longer exists");
            return;
          }
          item.channelId = target.id;
          item.status = "reused";
          item.error = null;
          if (item.applyPermissions) {
            try {
              await this.applyOverwrites(target.id, item, [...staffRoleIds], guildId, snapshot.botUserId);
            } catch (error) {
              // The channel is adopted and usable; only the permissions failed.
              item.error = `Permissions could not be applied: ${describe(error)}`;
            }
          }
        } else {
          const duplicate = [...live.values()].find(
            (channel) =>
              (item.kind === "category" ? channel.type === DISCORD_CHANNEL_TYPE.GUILD_CATEGORY : channel.selectable) &&
              normaliseForMatch(channel.name) === normaliseForMatch(item.name) &&
              (item.kind === "category" || (channel.parentId ?? null) === parentId),
          );
          if (duplicate) {
            item.channelId = duplicate.id;
            item.status = "reused";
            item.error = null;
          } else {
            if (!snapshot.botPermissions[DISCORD_PERMISSION.MANAGE_CHANNELS]) {
              fail(item, "The bot does not have the Manage Channels permission");
              return;
            }
            if (!isPublicVisibility(item.visibility) && staffRoleIds.size === 0) {
              fail(item, "No staff role is available for a staff-only channel");
              return;
            }
            const body: CreateChannelInput = {
              name: item.name,
              type: item.kind === "category" ? DISCORD_CHANNEL_TYPE.GUILD_CATEGORY : DISCORD_CHANNEL_TYPE.GUILD_TEXT,
              parentId,
              reason: "Guardian server setup",
              permissionOverwrites: buildOverwrites({
                visibility: item.visibility,
                staffRoleIds: [...staffRoleIds],
                guildId,
                botUserId: snapshot.botUserId,
              }),
            };
            if (item.topic) body.topic = item.topic;
            try {
              const created = await discord.createChannel(body);
              item.channelId = created.id;
              item.status = "created";
              item.error = null;
              live.set(created.id, {
                id: created.id,
                name: created.name,
                type: created.type,
                parentId: created.parentId,
                parentName: null,
                position: created.position,
                topic: created.topic,
                selectable: created.type === DISCORD_CHANNEL_TYPE.GUILD_TEXT || created.type === DISCORD_CHANNEL_TYPE.GUILD_ANNOUNCEMENT,
                visibility: isPublicVisibility(item.visibility) ? "public" : "restricted",
                permissions: null,
                accessible: true,
                error: null,
                overwriteCount: body.permissionOverwrites?.length ?? 0,
                managed: null,
                routes: [],
              });
            } catch (error) {
              fail(item, describe(error));
              return;
            }
          }
        }

        if (!item.channelId) {
          fail(item, "The channel could not be resolved");
          return;
        }
        await upsertManagedChannel(db, {
          guildId,
          channelId: item.channelId,
          parentChannelId: parentId,
          kind: item.kind,
          purpose: item.key,
          name: item.name,
          visibility: item.visibility,
          operationId: id,
          createdBy: actorId,
        });
        if (item.kind === "category") categoryIds.set(item.key, item.channelId);
        routesLinked += await this.linkRoutes(item, actorId);
      };

      for (const item of items.filter((candidate) => candidate.kind === "category")) {
        await process(item);
        await persist();
      }
      for (const item of items.filter((candidate) => candidate.kind === "text")) {
        await process(item);
        await persist();
      }

      const unfinished = items.filter((item) => item.status === "pending" || item.status === "failed" || (item.error !== null && item.status !== "skipped"));
      const succeeded = items.some((item) => item.status === "created" || item.status === "reused") || roles.some((role) => role.status === "created");
      const status = unfinished.length === 0 ? "completed" : succeeded ? "partial" : "failed";
      const finished = await updateSetupOperation(db, id, { items, roles, status, finishedAt: new Date() });
      directory.invalidate();
      const summary = summaryOf(finished ?? { ...claimed, items, roles });
      await writeAuditLog(db, {
        actorId,
        actorType: "discord_user",
        action: "channel_setup.applied",
        targetType: "channel_setup",
        targetId: id,
        result: status === "completed" ? "success" : "failure",
        metadata: { status, ...summary, routesLinked },
        ipAddress,
      });
      return { operation: finished ?? { ...claimed, items, roles, status }, summary };
    } catch (error) {
      // Preserve the work that was done; the owner can resume.
      await updateSetupOperation(db, id, { items, roles, status: "partial", finishedAt: new Date() }).catch(() => undefined);
      this.options.logger.error({ err: error, operationId: id }, "channel setup failed");
      throw error;
    }
  }

  async get(id: string): Promise<ChannelSetupOperationRow> {
    const operation = await getSetupOperation(this.options.db, id);
    if (!operation) throw new NotFoundError("Setup operation not found");
    return operation;
  }

  /* -------------------------- channel management -------------------------- */

  /** Creates one additional channel or category outside the wizard. */
  async createChannel(input: CreateChannelRequest, actorId: string, ipAddress: string | null = null): Promise<{ channelId: string; linked: string[] }> {
    const { db, discord, directory, router } = this.options;
    const snapshot = await directory.snapshot(true);
    const name = normaliseChannelName(input.name);
    if (!CHANNEL_NAME.test(name)) throw new ValidationError("Channel names use lower-case letters, numbers and hyphens");
    if (input.kind === "text" && input.parentId && !snapshot.categories.some((category) => category.id === input.parentId)) {
      throw new ValidationError("The parent category is not in this server");
    }
    const staffRoleIds = [...new Set(input.staffRoleIds)];
    for (const roleId of staffRoleIds) {
      if (!snapshot.roles.some((role) => role.id === roleId)) throw new ValidationError("One of the selected staff roles does not exist in this server");
    }
    if (!isPublicVisibility(input.visibility) && staffRoleIds.length === 0) {
      throw new ValidationError("A staff-only channel needs at least one staff role");
    }
    const links = [...new Set(input.links ?? [])];
    for (const category of links) {
      const definition = getNotificationCategory(category);
      if (!definition) throw new ValidationError(`Unknown notification category: ${category}`);
      if (definition.sensitive && isPublicVisibility(input.visibility)) {
        throw new ValidationError(`${definition.label} cannot be sent to a public channel`);
      }
    }
    const duplicate = [...snapshot.channels, ...snapshot.categories].find(
      (channel) =>
        (input.kind === "category" ? channel.type === DISCORD_CHANNEL_TYPE.GUILD_CATEGORY : channel.selectable) &&
        normaliseForMatch(channel.name) === normaliseForMatch(name) &&
        (input.kind === "category" || (channel.parentId ?? null) === (input.parentId ?? null)),
    );
    if (duplicate) throw new ConflictError(`#${duplicate.name} already exists`);

    const channel = await discord.createChannel({
      name,
      type: input.kind === "category" ? DISCORD_CHANNEL_TYPE.GUILD_CATEGORY : DISCORD_CHANNEL_TYPE.GUILD_TEXT,
      parentId: input.kind === "text" ? (input.parentId ?? null) : null,
      topic: input.topic ? input.topic.slice(0, 1024) : undefined,
      reason: "Guardian channel management",
      permissionOverwrites: buildOverwrites({
        visibility: input.visibility,
        staffRoleIds,
        guildId: snapshot.guild.id,
        botUserId: snapshot.botUserId,
      }),
    });
    await upsertManagedChannel(db, {
      guildId: snapshot.guild.id,
      channelId: channel.id,
      parentChannelId: channel.parentId,
      kind: input.kind,
      purpose: `custom:${input.kind}:${normaliseForMatch(name)}`,
      name: channel.name,
      visibility: input.visibility,
      operationId: null,
      createdBy: actorId,
    });
    const linked: string[] = [];
    for (const category of links) {
      await router.set(category, { channelId: channel.id, enabled: true }, actorId, { ipAddress });
      linked.push(category);
    }
    directory.invalidate();
    await writeAuditLog(db, {
      actorId,
      actorType: "discord_user",
      action: "channel.created",
      targetType: "channel",
      targetId: channel.id,
      result: "success",
      metadata: { name: channel.name, kind: input.kind, visibility: input.visibility, staffRoleIds, links },
      ipAddress,
    });
    return { channelId: channel.id, linked };
  }

  /** Renames a channel. An explicit action; nothing else changes. */
  async renameChannel(channelId: string, name: string, actorId: string, ipAddress: string | null = null): Promise<void> {
    const { db, discord, directory } = this.options;
    const snapshot = await directory.snapshot(true);
    const channel = [...snapshot.channels, ...snapshot.categories].find((candidate) => candidate.id === channelId);
    if (!channel) throw new ValidationError("That channel is not in the configured Discord server");
    const next = normaliseChannelName(name);
    if (!CHANNEL_NAME.test(next)) throw new ValidationError("Channel names use lower-case letters, numbers and hyphens");
    if (next === channel.name) return;
    await discord.updateChannel(channelId, { name: next }, "Guardian channel management");
    await upsertManagedChannel(db, {
      guildId: snapshot.guild.id,
      channelId,
      parentChannelId: channel.parentId,
      kind: channel.type === DISCORD_CHANNEL_TYPE.GUILD_CATEGORY ? "category" : "text",
      purpose: channel.managed?.purpose ?? `adopted:${normaliseForMatch(channel.name)}`,
      name: next,
      visibility: channel.managed?.visibility ?? (channel.visibility === "public" ? "public_chat" : "staff_only"),
      operationId: channel.managed?.operationId ?? null,
      createdBy: actorId,
    });
    directory.invalidate();
    await writeAuditLog(db, {
      actorId,
      actorType: "discord_user",
      action: "channel.renamed",
      targetType: "channel",
      targetId: channelId,
      result: "success",
      metadata: { previousName: channel.name, name: next },
      ipAddress,
    });
  }

  /**
   * Applies a visibility preset to an existing channel. Only the @everyone,
   * staff-role and bot overwrites are replaced; every other overwrite is left
   * exactly as it was.
   */
  async setVisibility(
    channelId: string,
    visibility: ChannelVisibility,
    staffRoleIds: string[],
    actorId: string,
    ipAddress: string | null = null,
  ): Promise<void> {
    const { db, directory } = this.options;
    const snapshot = await directory.snapshot(true);
    const channel = [...snapshot.channels, ...snapshot.categories].find((candidate) => candidate.id === channelId);
    if (!channel) throw new ValidationError("That channel is not in the configured Discord server");
    const roles = [...new Set(staffRoleIds)];
    for (const roleId of roles) {
      if (!snapshot.roles.some((role) => role.id === roleId)) throw new ValidationError("One of the selected staff roles does not exist in this server");
    }
    if (!isPublicVisibility(visibility) && roles.length === 0) {
      throw new ValidationError("A staff-only channel needs at least one staff role");
    }
    // Content that is already routed here must stay protected.
    if (isPublicVisibility(visibility)) {
      const exposed = channel.routes.filter((category) => getNotificationCategory(category)?.sensitive === true);
      if (exposed.length > 0) {
        throw new ValidationError(
          `This channel receives sensitive notifications (${exposed.join(", ")}). Move them to a staff-only channel before making this one public.`,
        );
      }
    }
    const item: ChannelSetupItem = {
      key: channel.managed?.purpose ?? `adopted:${normaliseForMatch(channel.name)}`,
      kind: channel.type === DISCORD_CHANNEL_TYPE.GUILD_CATEGORY ? "category" : "text",
      name: channel.name,
      parentKey: null,
      topic: channel.topic,
      visibility,
      staffRoleIds: roles,
      action: "reuse",
      existingChannelId: channelId,
      applyPermissions: true,
      links: channel.routes,
      status: "reused",
      channelId,
      error: null,
    };
    await this.applyOverwrites(channelId, item, roles, snapshot.guild.id, snapshot.botUserId);
    await upsertManagedChannel(db, {
      guildId: snapshot.guild.id,
      channelId,
      parentChannelId: channel.parentId,
      kind: item.kind,
      purpose: item.key,
      name: channel.name,
      visibility,
      operationId: channel.managed?.operationId ?? null,
      createdBy: actorId,
    });
    directory.invalidate();
    await writeAuditLog(db, {
      actorId,
      actorType: "discord_user",
      action: "channel.visibility_changed",
      targetType: "channel",
      targetId: channelId,
      result: "success",
      metadata: { name: channel.name, previousVisibility: channel.managed?.visibility ?? channel.visibility, visibility, staffRoleIds: roles },
      ipAddress,
    });
  }

  /* -------------------------------- helpers ------------------------------- */

  private assertStaffRolesAvailable(item: ChannelSetupItem, staffRoleIds: string[], roles: ChannelSetupRole[]): void {
    if (item.action === "skip" || isPublicVisibility(item.visibility)) return;
    if (staffRoleIds.length === 0 && roles.length === 0) {
      throw new ValidationError(`#${item.name} is staff-only, so select a staff role or approve the creation of one`);
    }
  }

  /**
   * Sensitive categories may only be linked to a channel ordinary members
   * cannot read: a new staff channel, an existing restricted channel, or an
   * existing channel whose overwrites the owner approved changing.
   */
  private assertLinksAllowed(item: ChannelSetupItem, snapshot: GuildChannelSnapshot, applyPermissions: boolean): void {
    if (item.action === "skip") return;
    const sensitive = item.links.filter((category) => getNotificationCategory(category)?.sensitive === true);
    if (sensitive.length === 0) return;
    if (item.action === "create") {
      if (isPublicVisibility(item.visibility)) {
        throw new ValidationError(`${sensitive.join(", ")} cannot be sent to the public channel #${item.name}`);
      }
      return;
    }
    const target = snapshot.channels.find((channel) => channel.id === item.existingChannelId);
    const willBeRestricted = !isPublicVisibility(item.visibility) && (applyPermissions || target?.visibility === "restricted");
    if (!willBeRestricted) {
      throw new ValidationError(
        `#${target?.name ?? item.name} can be read by every member, so ${sensitive.join(", ")} cannot be sent there. ` +
          "Choose a staff-only channel, or approve applying the staff preset to it.",
      );
    }
  }

  private async applyOverwrites(
    channelId: string,
    item: ChannelSetupItem,
    staffRoleIds: string[],
    guildId: string,
    botUserId: string,
  ): Promise<void> {
    const { discord } = this.options;
    const overwrites = buildOverwrites({ visibility: item.visibility, staffRoleIds, guildId, botUserId });
    for (const overwrite of overwrites) {
      await discord.setChannelOverwrite(
        channelId,
        overwrite.id,
        overwrite.type,
        { allow: overwrite.allow, deny: overwrite.deny },
        `Guardian visibility: ${VISIBILITY_LABELS[item.visibility]}`,
      );
    }
  }

  /** Points the item's categories at its channel. Returns how many changed. */
  private async linkRoutes(item: ChannelSetupItem, actorId: string): Promise<number> {
    if (!item.channelId || item.links.length === 0) return 0;
    let linked = 0;
    for (const category of item.links) {
      if (!getNotificationCategory(category)) continue;
      const current = await this.options.router.get(category);
      if (current.channelId === item.channelId && current.enabled) continue;
      await this.options.router.set(category, { channelId: item.channelId, enabled: true }, actorId);
      linked += 1;
    }
    return linked;
  }
}
