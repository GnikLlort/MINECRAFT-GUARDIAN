import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dashboardSessions, users as usersTable, type Database } from "@guardian/database";
import { AuthorizationService } from "@guardian/permissions";
import { runBackupCommand } from "../../scripts/backup.js";
import { runBootstrapCommand } from "../../scripts/bootstrap.js";
import { isMain } from "../../scripts/lib/cli.js";
import { runMigrateCommand, runMigrateStatus } from "../../scripts/migrate.js";
import { runOwnerCommand } from "../../scripts/owner.js";
import { createTestDatabase, type TestDatabase } from "../helpers/postgres.js";

const OWNER = "100000000000000001";
const NEW_OWNER = "100000000000000002";
const GUILD = "900000000000000001";

let testDb: TestDatabase;
let db: Database;

beforeAll(async () => {
  testDb = await createTestDatabase();
  db = testDb.handle.db;
});

afterAll(async () => {
  await testDb.stop();
});

beforeEach(async () => {
  await testDb.reset();
});

function env(ownerDiscordId: string | null = OWNER): Record<string, string | undefined> {
  return {
    NODE_ENV: "test",
    LOG_LEVEL: "fatal",
    APP_URL: "http://localhost:3000",
    DATABASE_URL: testDb.url,
    DISCORD_GUILD_ID: GUILD,
    OWNER_DISCORD_ID: ownerDiscordId ?? undefined,
  };
}

function run(command: string, ownerDiscordId: string | null = OWNER) {
  return runOwnerCommand(command, { env: env(ownerDiscordId), write: () => undefined });
}

describe("owner CLI", () => {
  it("reports an empty database as inconsistent", async () => {
    const result = await run("status");
    expect(result.exitCode).toBe(1);
    expect(result.lines.join("\n")).toContain("Database owners  : (none)");
    expect(result.lines.join("\n")).toContain(`OWNER_DISCORD_ID : ${OWNER}`);
  });

  it("creates the owner with sync and then reports it as consistent", async () => {
    const sync = await run("sync");
    expect(sync.exitCode).toBe(0);
    expect(sync.lines.join("\n")).toContain(`Owner ${OWNER} created.`);

    const status = await run("status");
    expect(status.exitCode).toBe(0);
    expect(status.lines.join("\n")).toContain("Consistent       : yes");
    expect(status.lines.join("\n")).toContain("Guild configured : yes");

    const again = await run("sync");
    expect(again.exitCode).toBe(0);
    expect(again.lines.join("\n")).toContain(`Owner ${OWNER} already present.`);
  });

  it("verifies a consistent owner and flags a mismatch", async () => {
    expect((await run("verify")).exitCode).toBe(1);
    await run("sync");
    const ok = await run("verify");
    expect(ok.exitCode).toBe(0);
    expect(ok.lines.join("\n")).toContain(`Owner ${OWNER} is consistent`);

    const mismatch = await run("verify", NEW_OWNER);
    expect(mismatch.exitCode).toBe(1);
    expect(mismatch.lines.join("\n")).toContain("pnpm owner:sync");
  });

  it("transfers ownership and revokes the previous owner's sessions", async () => {
    await run("sync");
    await db.insert(dashboardSessions).values({
      tokenHash: "a".repeat(64),
      userId: (await db.query.users.findFirst())?.id ?? "",
      discordId: OWNER,
      csrfToken: "csrf",
      expiresAt: new Date(Date.now() + 3_600_000),
    });

    const transfer = await run("sync", NEW_OWNER);
    expect(transfer.exitCode).toBe(0);
    expect(transfer.lines.join("\n")).toContain(`Ownership transferred from: ${OWNER}`);

    const authz = new AuthorizationService(db, NEW_OWNER, { cacheTtlMs: 0 });
    expect(await authz.getRoles(NEW_OWNER)).toEqual(["OWNER"]);
    expect(await authz.getRoles(OWNER)).toEqual([]);
    const [session] = await db.select().from(dashboardSessions);
    expect(session?.revokedReason).toBe("ownership_change");
    expect((await run("status", NEW_OWNER)).exitCode).toBe(0);
  });

  it("rejects unknown commands and invalid owner IDs", async () => {
    const unknown = await run("promote");
    expect(unknown.exitCode).toBe(2);
    expect(unknown.lines.join("\n")).toContain("Usage: pnpm owner:status");

    const missing = await run("sync", null);
    expect(missing.exitCode).toBe(1);
    expect(missing.lines.join("\n")).toContain("OWNER_DISCORD_ID");

    const invalid = await run("sync", "not-a-snowflake");
    expect(invalid.exitCode).toBe(1);
    expect(invalid.lines.join("\n")).toContain("17-20 digits");
  });
});

describe("migrate CLI", () => {
  it("reports every migration as applied", async () => {
    const status = await runMigrateStatus({ env: env(), write: () => undefined });
    expect(status.exitCode).toBe(0);
    expect(status.pending).toEqual([]);
    expect(status.lines.join("\n")).toContain("0000_initial_schema");
    expect(status.lines.join("\n")).toContain("0001_audit_log_immutability");
    expect(status.lines.join("\n")).toContain("Database is up to date.");
  });

  it("applies migrations idempotently", async () => {
    const result = await runMigrateCommand([], { env: env(), write: () => undefined });
    expect(result.exitCode, result.lines.join("\n")).toBe(0);
    expect(result.lines.join("\n")).toContain("Migrations applied.");
  });

  it("fails clearly when the database is unreachable", async () => {
    const result = await runMigrateCommand([], {
      env: { ...env(), DATABASE_URL: "postgres://guardian:guardian@127.0.0.1:1/guardian" },
      write: () => undefined,
    });
    expect(result.exitCode).toBe(1);
    expect(result.lines.join("\n")).toContain("migration failed");
  });
});

describe("bootstrap CLI", () => {
  it("migrates and creates the owner", async () => {
    const result = await runBootstrapCommand({ env: env(), write: () => undefined });
    expect(result.exitCode).toBe(0);
    expect(result.lines.join("\n")).toContain("Migrations applied.");
    expect(result.lines.join("\n")).toContain(`Owner ${OWNER} created.`);

    const again = await runBootstrapCommand({ env: env(), write: () => undefined });
    expect(again.exitCode).toBe(0);
    expect(again.lines.join("\n")).toContain(`Owner ${OWNER} verified.`);
  });
});

describe("backup CLI", () => {
  const KEY = randomBytes(32).toString("base64");
  let directory: string;

  function backupEnv(key = KEY): Record<string, string | undefined> {
    return { ...env(), DISCORD_TOKEN: "t".repeat(40), BACKUP_ENCRYPTION_KEY: key };
  }

  function backup(argv: string[], key = KEY, now?: Date) {
    return runBackupCommand(argv, { env: backupEnv(key), write: () => undefined, directory, now });
  }

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "guardian-backup-cli-"));
  });

  afterAll(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it("creates, lists, verifies, restores and prunes a backup", async () => {
    await db.insert(dashboardSessions).values({
      tokenHash: "c".repeat(64),
      userId:
        (await db.query.users.findFirst())?.id ??
        (await db.insert(usersTable).values({ discordId: OWNER }).returning())[0]?.id ??
        "",
      discordId: OWNER,
      csrfToken: "csrf",
      expiresAt: new Date(Date.now() + 3_600_000),
    });

    const created = await backup(["create"]);
    expect(created.exitCode).toBe(0);
    expect(created.lines.join("\n")).toContain("Backup written:");
    expect(created.lines.join("\n")).toContain("Tables    : 67");
    expect(created.lines.join("\n")).toContain("Rows      : 23");

    const listed = await backup(["list"]);
    expect(listed.exitCode).toBe(0);
    expect(listed.lines.join("\n")).toMatch(/guardian-\d{8}T\d{6}Z\.mgbak .* 67 tables/);

    const verified = await backup(["verify"]);
    expect(verified.exitCode).toBe(0);
    expect(verified.lines.join("\n")).toContain("OK  ");
    expect(verified.lines.join("\n")).toContain("Rows      : 23");

    // The database changes after the backup.
    await db.delete(dashboardSessions);
    expect((await db.select().from(dashboardSessions)).length).toBe(0);

    const planned = await backup(["restore", "latest.mgbak"]);
    expect(planned.exitCode).toBe(1);
    expect(planned.lines.join("\n")).toContain("Backup file not found");
    expect((await db.select().from(dashboardSessions)).length).toBe(0);

    const fileName = listed.lines[0]?.split(" ")[0] ?? "";
    const refused = await backup(["restore", fileName]);
    expect(refused.exitCode).toBe(2);
    expect(refused.lines.join("\n")).toContain("Re-run the command with --confirm");
    expect((await db.select().from(dashboardSessions)).length).toBe(0);

    const restored = await backup(["restore", fileName, "--confirm"]);
    expect(restored.exitCode).toBe(0);
    expect(restored.lines.join("\n")).toMatch(/Restored 23 rows into 67 tables/);
    expect((await db.select().from(dashboardSessions)).length).toBe(1);
    const audit = await db.query.auditLogs.findFirst({
      where: (table, { eq: equals }) => equals(table.action, "backup.restored"),
    });
    expect(audit?.actorType).toBe("console");

    // Thirty-one days later the default retention has passed.
    const pruned = await backup(["prune", "--dir", directory], KEY, new Date(Date.now() + 31 * 86_400_000));
    expect(pruned.exitCode).toBe(0);
    expect(pruned.lines.join("\n")).toContain("Deleted 1 file(s), kept 0.");
    expect((await backup(["list"])).lines.join("\n")).toContain("No backups in");
  });

  it("reports a wrong key, a missing file and an unknown command", async () => {
    expect((await backup(["verify"])).exitCode).toBe(1);
    expect((await backup(["verify"])).lines.join("\n")).toContain("No backup found");
    expect((await backup(["verify", "missing.mgbak"])).lines.join("\n")).toContain("Backup file not found");
    await backup(["create"]);
    const wrongKey = await backup(["verify"], randomBytes(32).toString("base64"));
    expect(wrongKey.exitCode).toBe(1);
    expect(wrongKey.lines.join("\n")).toContain("FAILED");
    expect(wrongKey.lines.join("\n")).toContain("encryption key is wrong");
    expect((await backup(["restore"])).exitCode).toBe(2);
    expect((await backup(["dump"])).exitCode).toBe(2);
    expect((await backup([])).lines.join("\n")).toContain("Missing command.");
  });

  it("fails when the configuration is incomplete", async () => {
    const result = await runBackupCommand(["list"], { env: env(), write: () => undefined, directory });
    expect(result.exitCode).toBe(1);
    expect(result.lines.join("\n")).toContain("backup list failed");
    expect(result.lines.join("\n")).toContain("DISCORD_TOKEN");
  });
});

describe("isMain", () => {
  it("detects the process entry point", () => {
    expect(isMain("file:///srv/app/scripts/owner.ts", ["node", "/srv/app/scripts/owner.ts"])).toBe(true);
    expect(isMain("file:///srv/app/scripts/owner.ts", ["node", "/srv/app/scripts/migrate.ts"])).toBe(false);
    expect(isMain("file:///srv/app/scripts/owner.ts", ["node"])).toBe(false);
    expect(isMain("not-a-url", ["node", "/srv/app/scripts/owner.ts"])).toBe(false);
  });
});
