import type { AppRole } from "@guardian/database";

/**
 * Every application permission. Route handlers, server components, Discord
 * commands and background jobs all check these through
 * `AuthorizationService`; the frontend never decides access.
 */
export const PERMISSIONS = [
  "dashboard.view",
  "dashboard.manage",
  "security.view",
  "security.manage",
  "security.lockdown",
  "security.quarantine",
  "verification.view",
  "verification.manage",
  "raid.view",
  "raid.manage",
  "members.view",
  "members.manage",
  "moderation.view",
  "moderation.warn",
  "moderation.timeout",
  "moderation.kick",
  "moderation.ban",
  "moderation.manage_cases",
  "moderation.manage_appeals",
  "moderation.manage_rules",
  "minecraft.view",
  "minecraft.manage",
  "tickets.view",
  "tickets.manage",
  "community.view",
  "community.manage",
  "roles.manage",
  "channels.manage",
  "automation.manage",
  "analytics.view",
  "audit.view",
  "backups.manage",
  "system.view",
  "system.manage",
  "administrators.manage",
  "owner.manage",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export function isPermission(value: unknown): value is Permission {
  return typeof value === "string" && (PERMISSIONS as readonly string[]).includes(value);
}

export const PERMISSION_LABELS: Record<Permission, string> = {
  "dashboard.view": "View dashboard",
  "dashboard.manage": "Manage dashboard settings",
  "security.view": "View security",
  "security.manage": "Manage security configuration",
  "security.lockdown": "Activate and release lockdown",
  "security.quarantine": "Manage quarantined members",
  "verification.view": "View verification",
  "verification.manage": "Manage verification configuration",
  "raid.view": "View anti-raid",
  "raid.manage": "Manage anti-raid configuration",
  "members.view": "View members",
  "members.manage": "Manage members",
  "moderation.view": "View moderation",
  "moderation.warn": "Warn members",
  "moderation.timeout": "Time out members",
  "moderation.kick": "Kick members",
  "moderation.ban": "Ban and unban members",
  "moderation.manage_cases": "Manage moderation cases",
  "moderation.manage_appeals": "Review appeals",
  "moderation.manage_rules": "Manage automod rules",
  "minecraft.view": "View Minecraft servers",
  "minecraft.manage": "Manage Minecraft servers",
  "tickets.view": "View tickets",
  "tickets.manage": "Manage tickets",
  "community.view": "View community modules",
  "community.manage": "Manage community modules",
  "roles.manage": "Manage roles",
  "channels.manage": "Manage channels",
  "automation.manage": "Manage automation",
  "analytics.view": "View analytics",
  "audit.view": "View audit logs",
  "backups.manage": "Create and verify backups",
  "system.view": "View system health",
  "system.manage": "Manage system (modules, maintenance mode)",
  "administrators.manage": "Manage administrators",
  "owner.manage": "Owner-only settings",
};

const ADMINISTRATOR_PERMISSIONS: Permission[] = PERMISSIONS.filter(
  (permission) => permission !== "owner.manage" && permission !== "administrators.manage" && permission !== "system.manage",
);

const HEAD_MODERATOR_PERMISSIONS: Permission[] = [
  "dashboard.view",
  "security.view",
  "security.lockdown",
  "security.quarantine",
  "verification.view",
  "raid.view",
  "raid.manage",
  "members.view",
  "members.manage",
  "moderation.view",
  "moderation.warn",
  "moderation.timeout",
  "moderation.kick",
  "moderation.ban",
  "moderation.manage_cases",
  "moderation.manage_appeals",
  "moderation.manage_rules",
  "minecraft.view",
  "tickets.view",
  "tickets.manage",
  "community.view",
  "analytics.view",
  "audit.view",
  "system.view",
];

const MODERATOR_PERMISSIONS: Permission[] = [
  "dashboard.view",
  "security.view",
  "verification.view",
  "raid.view",
  "members.view",
  "moderation.view",
  "moderation.warn",
  "moderation.timeout",
  "moderation.kick",
  "moderation.manage_cases",
  "moderation.manage_appeals",
  "minecraft.view",
  "tickets.view",
  "tickets.manage",
  "community.view",
];

const SUPPORT_PERMISSIONS: Permission[] = [
  "dashboard.view",
  "members.view",
  "moderation.view",
  "verification.view",
  "minecraft.view",
  "tickets.view",
  "tickets.manage",
  "community.view",
];

/**
 * The role → permission mapping. This is code, not data: changing it is a
 * reviewed deployment, and the OWNER role can never be edited at runtime.
 */
export const ROLE_PERMISSIONS: Record<AppRole, readonly Permission[]> = {
  OWNER: PERMISSIONS,
  ADMINISTRATOR: ADMINISTRATOR_PERMISSIONS,
  HEAD_MODERATOR: HEAD_MODERATOR_PERMISSIONS,
  MODERATOR: MODERATOR_PERMISSIONS,
  SUPPORT: SUPPORT_PERMISSIONS,
  // Baseline role for verified community members. It grants no dashboard
  // access; it exists so that role assignment is uniform and auditable.
  MEMBER: [],
};

export interface RoleMetadata {
  name: string;
  description: string;
  /** Higher ranks can manage lower ranks. */
  rank: number;
}

export const ROLE_METADATA: Record<AppRole, RoleMetadata> = {
  OWNER: {
    name: "Owner",
    description: "Immutable application owner. Full control; cannot be demoted or removed by any application action.",
    rank: 5,
  },
  ADMINISTRATOR: {
    name: "Administrator",
    description: "Full administration except owner settings, administrator management and system-level switches.",
    rank: 4,
  },
  HEAD_MODERATOR: {
    name: "Head Moderator",
    description: "Leads the moderation team: all moderation powers, lockdown, quarantine and rule management.",
    rank: 3,
  },
  MODERATOR: {
    name: "Moderator",
    description: "Day-to-day moderation: warnings, timeouts, kicks, cases and appeals.",
    rank: 2,
  },
  SUPPORT: {
    name: "Support",
    description: "Ticket handling and read-only access to members and moderation.",
    rank: 1,
  },
  MEMBER: {
    name: "Member",
    description: "Verified community member. No dashboard access.",
    rank: 0,
  },
};

export const APP_ROLES: readonly AppRole[] = [
  "OWNER",
  "ADMINISTRATOR",
  "HEAD_MODERATOR",
  "MODERATOR",
  "SUPPORT",
  "MEMBER",
] as const;

/** Roles an administrator may grant or revoke. OWNER is never assignable. */
export const ASSIGNABLE_ROLES: readonly AppRole[] = APP_ROLES.filter((role) => role !== "OWNER");

export function roleRank(role: AppRole): number {
  return ROLE_METADATA[role].rank;
}
