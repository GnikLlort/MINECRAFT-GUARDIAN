import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  auditLogs,
  listDiscordIdsWithRole,
  permissionAssignments,
  revokeRole,
  upsertDiscordUser,
  type Database,
} from "@guardian/database";
import {
  AuthorizationService,
  PERMISSIONS,
  bootstrapOwner,
  getOwnerStatus,
  roleRank,
  verifyOwner,
} from "@guardian/permissions";
import { ConfigurationError, ForbiddenError } from "@guardian/shared";
import { createTestDatabase, type TestDatabase } from "../helpers/postgres.js";

const OWNER = "100000000000000001";
const GUILD = "900000000000000001";
const ADMIN = "200000000000000002";
const HEAD_MOD = "350000000000000035";
const MOD = "300000000000000003";
const SUPPORT = "400000000000000004";
const MEMBER = "500000000000000005";

let testDb: TestDatabase;
let db: Database;

async function createUsers(): Promise<void> {
  for (const id of [OWNER, ADMIN, HEAD_MOD, MOD, SUPPORT, MEMBER]) {
    await upsertDiscordUser(db, { discordId: id });
  }
}

beforeAll(async () => {
  testDb = await createTestDatabase();
  db = testDb.handle.db;
  await createUsers();
});

afterAll(async () => {
  await testDb.stop();
});

describe("owner bootstrap", () => {
  it("creates the owner on first run and is idempotent afterwards", async () => {
    const before = await getOwnerStatus(db, OWNER);
    expect(before.consistent).toBe(false);
    expect(before.databaseOwners).toEqual([]);

    const first = await bootstrapOwner(db, { ownerDiscordId: OWNER, discordGuildId: GUILD }, { actor: "console" });
    expect(first.created).toBe(true);
    expect(first.transferredFrom).toEqual([]);
    expect(await listDiscordIdsWithRole(db, "OWNER")).toEqual([OWNER]);

    const second = await bootstrapOwner(db, { ownerDiscordId: OWNER, discordGuildId: GUILD }, { actor: "system" });
    expect(second.created).toBe(false);
    expect(await listDiscordIdsWithRole(db, "OWNER")).toEqual([OWNER]);

    const status = await getOwnerStatus(db, OWNER);
    expect(status.consistent).toBe(true);
    expect(status.guildConfigured).toBe(true);
    expect(status.lastBootstrapAt).toBeInstanceOf(Date);

    const verify = await verifyOwner(db, OWNER);
    expect(verify.ok).toBe(true);
  });

  it("refuses an invalid OWNER_DISCORD_ID", async () => {
    await expect(
      bootstrapOwner(db, { ownerDiscordId: "owner", discordGuildId: GUILD }, { actor: "console" }),
    ).rejects.toThrow(ConfigurationError);
    expect(await listDiscordIdsWithRole(db, "OWNER")).toEqual([OWNER]);
  });

  it("records every bootstrap in the append-only audit log", async () => {
    const entries = await db.query.auditLogs.findMany({ where: eq(auditLogs.action, "owner.bootstrap") });
    expect(entries.length).toBeGreaterThanOrEqual(2);
    expect(entries.every((entry) => entry.result === "success")).toBe(true);
  });
});

describe("authorization precedence", () => {
  // Created inside beforeAll: `db` is not available during collection.
  let authz: AuthorizationService;

  beforeAll(async () => {
    authz = new AuthorizationService(db, OWNER, { cacheTtlMs: 0 });
    // Assign through the service so the changes are audited like in production.
    await authz.assignRole({ discordId: ADMIN, role: "ADMINISTRATOR", assignedBy: OWNER });
    await authz.assignRole({ discordId: HEAD_MOD, role: "HEAD_MODERATOR", assignedBy: OWNER });
    await authz.assignRole({ discordId: MOD, role: "MODERATOR", assignedBy: OWNER });
    await authz.assignRole({ discordId: SUPPORT, role: "SUPPORT", assignedBy: OWNER });
    await authz.assignRole({ discordId: MEMBER, role: "MEMBER", assignedBy: OWNER });
  });

  it("grants the owner every permission without any database role", async () => {
    expect(await authz.authorize(OWNER, "owner.manage")).toBe(true);
    expect(await authz.authorize(OWNER, "system.manage")).toBe(true);
    expect((await authz.getEffectivePermissions(OWNER)).length).toBe(PERMISSIONS.length);
  });

  it("denies a member without roles", async () => {
    const outsider = "600000000000000006";
    expect(await authz.authorize(outsider, "moderation.ban")).toBe(false);
    expect(await authz.authorize(outsider, "dashboard.view")).toBe(false);
    await expect(authz.require(outsider, "moderation.ban")).rejects.toThrow(ForbiddenError);
  });

  it("applies role permissions", async () => {
    expect(await authz.authorize(ADMIN, "moderation.ban")).toBe(true);
    expect(await authz.authorize(HEAD_MOD, "moderation.ban")).toBe(true);
    // Moderators can kick but not ban; support can only view.
    expect(await authz.authorize(MOD, "moderation.kick")).toBe(true);
    expect(await authz.authorize(MOD, "moderation.ban")).toBe(false);
    expect(await authz.authorize(SUPPORT, "moderation.ban")).toBe(false);
    expect(await authz.authorize(SUPPORT, "moderation.view")).toBe(true);
    expect(await authz.authorize(MEMBER, "moderation.view")).toBe(false);
    expect(await authz.authorize(MEMBER, "dashboard.view")).toBe(false);
  });

  it("never gives owner-only permissions to an administrator", async () => {
    for (const permission of ["owner.manage", "administrators.manage", "system.manage"] as const) {
      expect(await authz.authorize(ADMIN, permission)).toBe(false);
    }
  });

  it("lets an allow override grant a permission the role lacks", async () => {
    await authz.setPermissionOverride({
      discordId: SUPPORT,
      permission: "moderation.ban",
      effect: "allow",
      assignedBy: OWNER,
    });
    expect(await authz.authorize(SUPPORT, "moderation.ban")).toBe(true);
  });

  it("lets a deny override beat both role and allow override", async () => {
    await authz.setPermissionOverride({
      discordId: SUPPORT,
      permission: "moderation.ban",
      effect: "deny",
      assignedBy: OWNER,
    });
    expect(await authz.authorize(SUPPORT, "moderation.ban")).toBe(false);

    // Role alone grants ban to a head moderator; a deny must still win.
    expect(await authz.authorize(HEAD_MOD, "moderation.ban")).toBe(true);
    await authz.setPermissionOverride({
      discordId: HEAD_MOD,
      permission: "moderation.ban",
      effect: "deny",
      assignedBy: OWNER,
    });
    expect(await authz.authorize(HEAD_MOD, "moderation.ban")).toBe(false);

    await authz.revokePermissionOverride({ discordId: HEAD_MOD, permission: "moderation.ban", revokedBy: OWNER });
    expect(await authz.authorize(HEAD_MOD, "moderation.ban")).toBe(true);
  });

  it("refuses to restrict the owner or grant owner-only permissions", async () => {
    await expect(
      authz.setPermissionOverride({
        discordId: OWNER,
        permission: "moderation.ban",
        effect: "deny",
        assignedBy: ADMIN,
      }),
    ).rejects.toThrow(ForbiddenError);
    await expect(
      authz.setPermissionOverride({
        discordId: MEMBER,
        permission: "administrators.manage",
        effect: "allow",
        assignedBy: ADMIN,
      }),
    ).rejects.toThrow(ForbiddenError);
    expect(await authz.authorize(OWNER, "moderation.ban")).toBe(true);
  });

  it("never lets the OWNER role be assigned or revoked through the service", async () => {
    await expect(
      authz.assignRole({ discordId: ADMIN, role: "OWNER", assignedBy: OWNER }),
    ).rejects.toThrow(/immutable/);
    await expect(authz.revokeRole({ discordId: OWNER, role: "OWNER", revokedBy: OWNER })).rejects.toThrow(
      /immutable/,
    );
    expect(await listDiscordIdsWithRole(db, "OWNER")).toEqual([OWNER]);
  });

  it("audits role and override changes", async () => {
    const actions = await db.query.auditLogs.findMany();
    const names = new Set(actions.map((entry) => entry.action));
    expect(names.has("role.assigned")).toBe(true);
    expect(names.has("permission.override_set")).toBe(true);
    expect(names.has("permission.override_revoked")).toBe(true);
  });

  it("audits a denied request when an action context is supplied", async () => {
    const countBefore = await db.query.auditLogs.findMany({
      where: eq(auditLogs.action, "authorization.denied"),
    });
    await authz.require(MEMBER, "moderation.ban", { action: "member.ban", targetId: MEMBER }).catch(() => undefined);
    const countAfter = await db.query.auditLogs.findMany({
      where: eq(auditLogs.action, "authorization.denied"),
    });
    expect(countAfter.length).toBe(countBefore.length + 1);
  });

  it("enforces rank order when managing other accounts", async () => {
    expect(roleRank("OWNER")).toBeGreaterThan(roleRank("ADMINISTRATOR"));
    expect(roleRank("ADMINISTRATOR")).toBeGreaterThan(roleRank("MODERATOR"));
    expect(roleRank("MODERATOR")).toBeGreaterThan(roleRank("SUPPORT"));
    expect(roleRank("SUPPORT")).toBeGreaterThan(roleRank("MEMBER"));

    // Owner can manage anyone.
    await expect(authz.assertCanManageTarget(OWNER, ADMIN)).resolves.toBeUndefined();
    // Administrator can manage a moderator but not another administrator or the owner.
    await expect(authz.assertCanManageTarget(ADMIN, HEAD_MOD)).resolves.toBeUndefined();
    await expect(authz.assertCanManageTarget(HEAD_MOD, MOD)).resolves.toBeUndefined();
    await expect(authz.assertCanManageTarget(ADMIN, ADMIN)).rejects.toThrow(ForbiddenError);
    await expect(authz.assertCanManageTarget(ADMIN, OWNER)).rejects.toThrow(/owner/);
    // A moderator cannot manage an administrator.
    await expect(authz.assertCanManageTarget(MOD, ADMIN)).rejects.toThrow(ForbiddenError);
    await expect(authz.assertCanManageTarget(MOD, HEAD_MOD)).rejects.toThrow(ForbiddenError);
  });

  it("rejects unknown permissions in overrides", async () => {
    await expect(
      authz.setPermissionOverride({
        discordId: MEMBER,
        permission: "moderation.everything" as never,
        effect: "allow",
        assignedBy: OWNER,
      }),
    ).rejects.toThrow(/Unknown permission/);
    const rows = await db.select().from(permissionAssignments).where(eq(permissionAssignments.discordId, MEMBER));
    expect(rows).toHaveLength(0);
  });
});

describe("ownership transfer through the console only", () => {
  const NEW_OWNER = "700000000000000007";

  it("moves ownership when OWNER_DISCORD_ID changes, revoking the old owner", async () => {
    await upsertDiscordUser(db, { discordId: NEW_OWNER });
    const result = await bootstrapOwner(
      db,
      { ownerDiscordId: NEW_OWNER, discordGuildId: GUILD },
      { actor: "console", reason: "transfer test" },
    );
    expect(result.created).toBe(false);
    expect(result.transferredFrom).toEqual([OWNER]);
    expect(await listDiscordIdsWithRole(db, "OWNER")).toEqual([NEW_OWNER]);

    const verify = await verifyOwner(db, NEW_OWNER);
    expect(verify.ok).toBe(true);
    const verifyOld = await verifyOwner(db, OWNER);
    expect(verifyOld.ok).toBe(false);

    // Restore the original owner for any later test in this file.
    await bootstrapOwner(db, { ownerDiscordId: OWNER, discordGuildId: GUILD }, { actor: "console" });
    expect(await listDiscordIdsWithRole(db, "OWNER")).toEqual([OWNER]);
  });

  it("leaves no active OWNER row for the previous owner", async () => {
    const rows = await db.query.applicationRoles.findMany();
    const activeOwners = rows.filter((row) => row.role === "OWNER" && row.revokedAt === null);
    expect(activeOwners).toHaveLength(1);
    expect(activeOwners[0]?.discordId).toBe(OWNER);
  });

  it("cannot be reached through the authorization service", async () => {
    const authz = new AuthorizationService(db, OWNER, { cacheTtlMs: 0 });
    await expect(authz.assignRole({ discordId: MEMBER, role: "OWNER", assignedBy: OWNER })).rejects.toThrow(
      ForbiddenError,
    );
    expect(await listDiscordIdsWithRole(db, "OWNER")).toEqual([OWNER]);
  });
});

// Keep the imported revokeRole referenced so a future refactor notices it.
void revokeRole;
