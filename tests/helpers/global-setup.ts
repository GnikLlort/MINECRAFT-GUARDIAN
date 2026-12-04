import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import { createDatabase, runMigrations } from "../../packages/database/src/index.js";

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

  const template = createDatabase({
    connectionString: `postgres://guardian:guardian@127.0.0.1:${port}/${TEMPLATE_DB}`,
    max: 2,
    applicationName: "guardian-migrate",
  });
  try {
    await runMigrations(template.db);
  } finally {
    await template.close();
  }

  provide("pgAdminUrl", adminUrl);

  return async () => {
    await pg.stop();
    rmSync(dataDir, { recursive: true, force: true });
  };
}
