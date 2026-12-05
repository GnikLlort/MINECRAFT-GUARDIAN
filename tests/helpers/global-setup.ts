import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import { createDatabase, runMigrations } from "../../packages/database/src/index.js";
import { provisionDatabaseRoles } from "../../scripts/security/provision-database-roles.js";

export const TEMPLATE_DB = "guardian_template";

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Could not determine a free port"));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

/**
 * Starts one embedded PostgreSQL cluster for the whole integration run and
 * prepares a migrated template database. Each test file clones the template,
 * so migrations are applied exactly once per run.
 */
export default async function setup({
  provide,
}: {
  provide: (key: "pgAdminUrl", value: string) => void;
}): Promise<() => Promise<void>> {
  const dataDir = mkdtempSync(join(tmpdir(), "guardian-pg-"));
  const port = await findFreePort();
  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    port,
    user: "guardian",
    password: "guardian",
    authMethod: "scram-sha-256",
    persistent: false,
    onLog: () => {},
    onError: (error) => {
      const message = typeof error === "string" ? error : String(error);
      if (!message.includes("database system is ready")) console.error("[embedded-postgres]", message);
    },
  });
  await pg.initialise();
  await pg.start();

  const adminUrl = `postgres://guardian:guardian@127.0.0.1:${port}/postgres`;
  await pg.createDatabase(TEMPLATE_DB);
  const templateUrl = `postgres://guardian:guardian@127.0.0.1:${port}/${TEMPLATE_DB}`;
  const contextSigningKey = Buffer.from("integration-test-tenant-context-key-is-32-bytes-minimum");
  const rolePasswords = {
    migrator: "guardian_migrator_test_only",
    app: "guardian_app_test_only",
    auth: "guardian_auth_test_only",
    bot: "guardian_bot_test_only",
    worker: "guardian_worker_test_only",
  };
  await provisionDatabaseRoles({
    adminUrl: templateUrl,
    passwords: rolePasswords,
    signingKey: contextSigningKey,
    signingKeyId: "current",
    ownerDiscordId: "100000000000000001",
  });

  const template = createDatabase({
    connectionString: templateUrl,
    max: 1,
    applicationName: "guardian-migrate",
    sessionRole: "guardian_schema_owner",
  });
  try {
    await template.pool.query("SET ROLE guardian_schema_owner");
    await runMigrations(template.db);
  } finally {
    await template.close();
  }
  await provisionDatabaseRoles({
    adminUrl: templateUrl,
    passwords: rolePasswords,
    signingKey: contextSigningKey,
    signingKeyId: "current",
    ownerDiscordId: "100000000000000001",
  });

  provide("pgAdminUrl", adminUrl);

  return async () => {
    await pg.stop();
    rmSync(dataDir, { recursive: true, force: true });
  };
}
