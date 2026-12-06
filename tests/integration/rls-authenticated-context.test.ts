import { createHmac, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bootstrapTenant,
  createDatabase,
  discoverBotTenant,
  findOAuthState,
  getActiveWorkerTenant,
  listActiveTenants,
  pruneExpiredOAuthStates,
  pruneExpiredSessions,
  recordBotRemoval,
  runWithPlatformScope,
  runWithTenant,
  tickets,
  type DatabaseHandle,
} from "@guardian/database";
import { AuthorizationService } from "@guardian/permissions";
import { createLogger } from "@guardian/shared";
import { AuthService, hashToken } from "../../apps/dashboard/src/server/auth.js";
import { TenantInstallService } from "../../apps/dashboard/src/server/install.js";
import type { DiscordOAuthClient } from "@guardian/discord";
import {
  createTestDatabase,
  TEST_OWNER_DISCORD_ID,
  TEST_TENANT_GUILD_ID,
  TEST_TENANT_ID,
  type TestDatabase,
} from "../helpers/postgres.js";

const CONTEXT_KEY = Buffer.from("integration-test-tenant-context-key-is-32-bytes-minimum");
const APP_PASSWORD = "guardian_app_test_only";
const AUTH_PASSWORD = "guardian_auth_test_only";
const BOT_PASSWORD = "guardian_bot_test_only";
const WORKER_PASSWORD = "guardian_worker_test_only";
const TENANT_B_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TENANT_B_GUILD = "10000000000000002";
const TENANT_B_OWNER = "100000000000000002";
const SUSPENDED_TENANT_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SUSPENDED_GUILD = "10000000000000003";
const DELETED_TENANT_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const DELETED_GUILD = "10000000000000004";

function urlForRole(databaseUrl: string, role: string, password: string): string {
  const url = new URL(databaseUrl);
  url.username = role;
  url.password = password;
  return url.toString();
}

function signAssertion(input: Record<string, unknown>): string {
  const payload = Buffer.from(JSON.stringify(input)).toString("base64url");
  const signature = createHmac("sha256", CONTEXT_KEY).update(payload, "ascii").digest("base64url");
  return `${payload}.${signature}`;
}

describe("authenticated PostgreSQL tenant context using direct restricted logins", () => {
  let db: TestDatabase;
  let appUrl: string;
  let authUrl: string;
  let authRuntime: DatabaseHandle;
  let runtime: ReturnType<typeof createDatabase>;
  let botRuntime: ReturnType<typeof createDatabase>;
  let workerRuntime: ReturnType<typeof createDatabase>;
  let actorSessions = new Map<string, string>();
  let revokedSessionId: string;

  beforeAll(async () => {
    db = await createTestDatabase();
    appUrl = urlForRole(db.url, "guardian_app", APP_PASSWORD);
    authUrl = urlForRole(db.url, "guardian_auth", AUTH_PASSWORD);
    const botUrl = urlForRole(db.url, "guardian_bot", BOT_PASSWORD);
    const workerUrl = urlForRole(db.url, "guardian_worker", WORKER_PASSWORD);
    await db.handle.pool.query(
      `INSERT INTO tenants (id, guild_id, name, status, bot_installed)
       VALUES ($1, $2, 'Tenant B', 'active', true)`,
      [TENANT_B_ID, TENANT_B_GUILD],
    );
    await db.handle.pool.query(
      `INSERT INTO tenant_members (tenant_id, discord_id, role, verified_at, last_verified_at)
       VALUES ($1, $2, 'TENANT_OWNER', now(), now())`,
      [TENANT_B_ID, TENANT_B_OWNER],
    );
    await db.handle.pool.query(
      `INSERT INTO tenants (id, guild_id, name, status, bot_installed, deleted_at)
       VALUES ($1, $2, 'Suspended tenant', 'suspended', true, NULL),
              ($3, $4, 'Deleted tenant', 'deleted', false, now())`,
      [SUSPENDED_TENANT_ID, SUSPENDED_GUILD, DELETED_TENANT_ID, DELETED_GUILD],
    );
    const scopedActors: Array<[string, string]> = [
      [TEST_OWNER_DISCORD_ID, TEST_TENANT_ID],
      [TENANT_B_OWNER, TENANT_B_ID],
    ];
    for (const [discordId, tenantId] of scopedActors) {
      const user = await db.handle.pool.query<{ id: string }>(
        `INSERT INTO users (discord_id) VALUES ($1) RETURNING id`,
        [discordId],
      );
      const session = await db.handle.pool.query<{ id: string }>(
        `INSERT INTO dashboard_sessions (token_hash, user_id, discord_id, tenant_id, csrf_token, expires_at)
         VALUES ($1, $2, $3, $4, 'csrf-test', now() + interval '1 day') RETURNING id`,
        [`session-hash-${discordId}`, user.rows[0]!.id, discordId, tenantId],
      );
      actorSessions.set(discordId, session.rows[0]!.id!);
    }
    const ownerUser = await db.handle.pool.query<{ id: string }>(
      "SELECT id FROM users WHERE discord_id = $1",
      [TEST_OWNER_DISCORD_ID],
    );
    const revokedSession = await db.handle.pool.query<{ id: string }>(
      `INSERT INTO dashboard_sessions (token_hash, user_id, discord_id, tenant_id, csrf_token, expires_at)
       VALUES ('revoked-session-hash', $1, $2, $3, 'csrf-test', now() + interval '1 day') RETURNING id`,
      [ownerUser.rows[0]!.id, TEST_OWNER_DISCORD_ID, TEST_TENANT_ID],
    );
    revokedSessionId = revokedSession.rows[0]!.id;
    await db.handle.pool.query(
      `INSERT INTO tickets (tenant_id, guild_id, type, owner_discord_id, subject)
       VALUES ($1, $2, 'general', $3, 'Tenant A confidential'),
              ($4, $5, 'general', $3, 'Tenant B confidential')`,
      [TEST_TENANT_ID, TEST_TENANT_GUILD_ID, TEST_OWNER_DISCORD_ID, TENANT_B_ID, TENANT_B_GUILD],
    );
    authRuntime = createDatabase({
      connectionString: authUrl,
      max: 2,
      applicationName: "guardian-hostile-test-auth",
    });
    runtime = createDatabase({
      connectionString: appUrl,
      max: 4,
      applicationName: "guardian-hostile-test-app",
      tenantContextSecret: CONTEXT_KEY,
      tenantContextRole: "guardian_app",
      tenantContextKeyId: "current",
    });
    botRuntime = createDatabase({
      connectionString: botUrl,
      max: 2,
      applicationName: "guardian-hostile-test-bot",
      tenantContextSecret: CONTEXT_KEY,
      tenantContextRole: "guardian_bot",
      tenantContextKeyId: "current",
    });
    workerRuntime = createDatabase({
      connectionString: workerUrl,
      max: 2,
      applicationName: "guardian-hostile-test-worker",
      tenantContextSecret: CONTEXT_KEY,
      tenantContextRole: "guardian_worker",
      tenantContextKeyId: "current",
    });
  });

  afterAll(async () => {
    await authRuntime?.close();
    await runtime?.close();
    await botRuntime?.close();
    await workerRuntime?.close();
    await db?.stop();
  });

  it("authenticates guardian_app as a distinct non-owner and non-bypass login", async () => {
    const client = new Client({ connectionString: appUrl });
    await client.connect();
    try {
      const identity = await client.query<{
        session_user: string;
        current_user: string;
        is_super: boolean;
        bypass_rls: boolean;
        member_owner: boolean;
        member_guard: boolean;
        is_table_owner: boolean;
      }>(`
        SELECT session_user, current_user,
          (SELECT rolsuper FROM pg_roles WHERE rolname = session_user) AS is_super,
          (SELECT rolbypassrls FROM pg_roles WHERE rolname = session_user) AS bypass_rls,
          pg_has_role(session_user, 'guardian_schema_owner', 'MEMBER') AS member_owner,
          pg_has_role(session_user, 'guardian_rls_guard', 'MEMBER') AS member_guard,
          (SELECT pg_get_userbyid(relowner) = session_user FROM pg_class WHERE oid = 'public.tickets'::regclass) AS is_table_owner
      `);
      expect(identity.rows[0]).toMatchObject({
        session_user: "guardian_app",
        current_user: "guardian_app",
        is_super: false,
        bypass_rls: false,
        member_owner: false,
        member_guard: false,
        is_table_owner: false,
      });
    } finally {
      await client.end();
    }
  });

  it("lets the worker manage global scheduled-job mirrors but not unscoped tenant rows", async () => {
    const jobKey = `worker-global-test-${randomUUID()}`;
    await workerRuntime.pool.query(
      `INSERT INTO scheduled_jobs (queue, job_key, cron, enabled)
       VALUES ('maintenance.prune', $1, '0 0 * * *', true)`,
      [jobKey],
    );
    const globalRow = await workerRuntime.pool.query<{ tenant_id: string | null }>(
      "SELECT tenant_id FROM scheduled_jobs WHERE job_key = $1",
      [jobKey],
    );
    expect(globalRow.rows).toEqual([{ tenant_id: null }]);

    await expect(
      workerRuntime.pool.query(
        `INSERT INTO scheduled_jobs (tenant_id, queue, job_key, cron, enabled)
         VALUES ($1, 'maintenance.prune', $2, '0 0 * * *', true)`,
        [TEST_TENANT_ID, `${jobKey}-tenant`],
      ),
    ).rejects.toThrow(/row-level security/);

    await workerRuntime.pool.query("DELETE FROM scheduled_jobs WHERE job_key = $1", [jobKey]);
  });

  it("discovers only minimal guild and active-tenant metadata through restricted runtime capabilities", async () => {
    expect(await discoverBotTenant(botRuntime.db, TEST_TENANT_GUILD_ID)).toMatchObject({
      id: TEST_TENANT_ID,
      status: "active",
    });
    expect(await discoverBotTenant(botRuntime.db, SUSPENDED_GUILD)).toMatchObject({
      id: SUSPENDED_TENANT_ID,
      status: "suspended",
    });
    expect(await discoverBotTenant(botRuntime.db, DELETED_GUILD)).toBeNull();
    await expect(discoverBotTenant(botRuntime.db, "not-a-guild-id")).rejects.toThrow();

    const active = await listActiveTenants(workerRuntime.db);
    expect(active.map((tenant) => tenant.id).sort()).toEqual([TEST_TENANT_ID, TENANT_B_ID].sort());
    expect(
      active.every((tenant) => tenant.name !== "Suspended tenant" && tenant.name !== "Deleted tenant"),
    ).toBe(true);
    await expect(getActiveWorkerTenant(workerRuntime.db, TEST_TENANT_ID)).resolves.toMatchObject({
      id: TEST_TENANT_ID,
      guildId: TEST_TENANT_GUILD_ID,
    });
    await expect(getActiveWorkerTenant(workerRuntime.db, SUSPENDED_TENANT_ID)).resolves.toBeNull();
    await expect(getActiveWorkerTenant(workerRuntime.db, DELETED_TENANT_ID)).resolves.toBeNull();

    await expect(
      runWithTenant(
        {
          tenantId: TEST_TENANT_ID,
          guildId: TEST_TENANT_GUILD_ID,
          actor: { id: "service:worker", type: "service", purpose: "worker" },
        },
        async () => {
          const visible = await workerRuntime.db.select().from(tickets);
          expect(visible.map((ticket) => ticket.subject)).toEqual(["Tenant A confidential"]);
        },
      ),
    ).resolves.toBeUndefined();
    await expect(
      runWithTenant(
        {
          tenantId: TENANT_B_ID,
          guildId: TENANT_B_GUILD,
          actor: { id: "service:worker", type: "service", purpose: "worker" },
        },
        async () => {
          const visible = await workerRuntime.db.select().from(tickets);
          expect(visible.map((ticket) => ticket.subject)).toEqual(["Tenant B confidential"]);
        },
      ),
    ).resolves.toBeUndefined();

    const appClient = new Client({ connectionString: appUrl });
    await appClient.connect();
    try {
      await expect(
        appClient.query("SELECT * FROM guardian_private.discover_bot_tenant($1)", [TEST_TENANT_GUILD_ID]),
      ).rejects.toThrow(/requires guardian_bot/);
    } finally {
      await appClient.end();
    }
  });

  it("bootstraps and records removal only through bot and session-authorized capabilities", async () => {
    const guildId = "10000000000000005";
    const ownerId = "100000000000000006";
    const bootstrapped = await bootstrapTenant(botRuntime.db, {
      guildId,
      name: "Gateway provisioned guild",
      iconUrl: null,
      guildOwnerDiscordId: ownerId,
      actorId: "system:bot",
      sessionId: null,
      botPermissions: null,
    });
    expect(bootstrapped.created).toBe(true);
    expect(await discoverBotTenant(botRuntime.db, guildId)).toMatchObject({
      id: bootstrapped.tenantId,
      guildId,
      status: "active",
    });
    expect(await recordBotRemoval(botRuntime.db, guildId)).toBe(bootstrapped.tenantId);
    const stored = await db.handle.pool.query<{ bot_installed: boolean }>(
      "SELECT bot_installed FROM tenants WHERE id = $1",
      [bootstrapped.tenantId],
    );
    expect(stored.rows[0]?.bot_installed).toBe(false);

    await expect(
      bootstrapTenant(runtime.db, {
        guildId: "10000000000000007",
        name: "Forged install",
        iconUrl: null,
        guildOwnerDiscordId: ownerId,
        actorId: "system:bot",
        sessionId: null,
        botPermissions: null,
      }),
    ).rejects.toThrow();
  });

  it("denies runtime logins direct access to globally scoped identity records", async () => {
    const client = new Client({ connectionString: appUrl });
    await client.connect();
    try {
      const privileges = await client.query<{ table_name: string; can_select: boolean }>(`
        SELECT table_name,
          has_table_privilege(session_user, format('public.%I', table_name), 'SELECT') AS can_select
        FROM unnest(ARRAY['users', 'dashboard_sessions', 'oauth_states']) AS t(table_name)
        ORDER BY table_name
      `);
      expect(privileges.rows).toEqual([
        { table_name: "dashboard_sessions", can_select: false },
        { table_name: "oauth_states", can_select: false },
        { table_name: "users", can_select: false },
      ]);
      await expect(client.query("SELECT * FROM users LIMIT 1")).rejects.toThrow(/permission denied/);
      await expect(client.query("SELECT * FROM dashboard_sessions LIMIT 1")).rejects.toThrow(
        /permission denied/,
      );
      await expect(client.query("SELECT * FROM oauth_states LIMIT 1")).rejects.toThrow(/permission denied/);
      const servicePrivileges = await db.handle.pool.query<{
        role_name: string;
        table_name: string;
        can_select: boolean;
      }>(`
        SELECT role_name, table_name,
          has_table_privilege(role_name, format('public.%I', table_name), 'SELECT') AS can_select
        FROM unnest(ARRAY['guardian_app', 'guardian_bot', 'guardian_worker']) AS roles(role_name)
        CROSS JOIN unnest(ARRAY['users', 'dashboard_sessions', 'oauth_states']) AS tables(table_name)
        ORDER BY role_name, table_name
      `);
      expect(servicePrivileges.rows).toHaveLength(9);
      expect(servicePrivileges.rows.every((row) => !row.can_select)).toBe(true);
      const defaults = await db.handle.pool.query<{ leaked_default_grants: number }>(`
        SELECT count(*)::int AS leaked_default_grants
        FROM pg_default_acl d
        CROSS JOIN LATERAL aclexplode(d.defaclacl) acl
        JOIN pg_roles grantee ON grantee.oid = acl.grantee
        WHERE d.defaclrole = 'guardian_schema_owner'::regrole
          AND d.defaclnamespace = 'public'::regnamespace
          AND grantee.rolname IN ('guardian_app', 'guardian_bot', 'guardian_worker', 'guardian_auth')
      `);
      expect(defaults.rows[0]?.leaked_default_grants).toBe(0);
    } finally {
      await client.end();
    }
  });

  it("allows the worker only fixed-window cleanup of global identity rows", async () => {
    const workerUrl = urlForRole(db.url, "guardian_worker", "guardian_worker_test_only");
    const worker = new Client({ connectionString: workerUrl });
    const workerRuntime = createDatabase({
      connectionString: workerUrl,
      max: 2,
      applicationName: "guardian-worker-prune-test",
    });
    await worker.connect();
    const stateHash = `expired-state-${randomUUID()}`;
    const tokenHash = `expired-session-${randomUUID()}`;
    try {
      const user = await db.handle.pool.query<{ id: string }>("SELECT id FROM users WHERE discord_id = $1", [
        TEST_OWNER_DISCORD_ID,
      ]);
      await db.handle.pool.query(
        `INSERT INTO dashboard_sessions (token_hash, user_id, discord_id, csrf_token, expires_at)
         VALUES ($1, $2, $3, 'expired-test-csrf', now() - interval '8 days')`,
        [tokenHash, user.rows[0]!.id, TEST_OWNER_DISCORD_ID],
      );
      await db.handle.pool.query(
        `INSERT INTO oauth_states (state_hash, purpose, expires_at)
         VALUES ($1, 'dashboard_login', now() - interval '2 hours')`,
        [stateHash],
      );
      await expect(worker.query("SELECT * FROM dashboard_sessions LIMIT 1")).rejects.toThrow(
        /permission denied/,
      );
      await expect(worker.query("SELECT * FROM oauth_states LIMIT 1")).rejects.toThrow(/permission denied/);
      const capability = await db.handle.pool.query<{
        sessions_delete: boolean;
        oauth_delete: boolean;
        oauth_function_owner: string;
      }>(`
        SELECT
          has_table_privilege('guardian_rls_guard', 'public.dashboard_sessions', 'DELETE') AS sessions_delete,
          has_table_privilege('guardian_rls_guard', 'public.oauth_states', 'DELETE') AS oauth_delete,
          pg_get_userbyid((SELECT proowner FROM pg_proc WHERE oid = 'guardian_private.prune_expired_oauth_states()'::regprocedure)) AS oauth_function_owner
      `);
      expect(capability.rows[0]).toEqual({
        sessions_delete: true,
        oauth_delete: true,
        oauth_function_owner: "guardian_rls_guard",
      });
      expect(await pruneExpiredSessions(workerRuntime.db)).toBe(1);
      expect(await pruneExpiredOAuthStates(workerRuntime.db)).toBe(1);
      const retained = await db.handle.pool.query<{ sessions: number; states: number }>(
        `SELECT
          (SELECT count(*)::int FROM dashboard_sessions WHERE token_hash = $1) AS sessions,
          (SELECT count(*)::int FROM oauth_states WHERE state_hash = $2) AS states`,
        [tokenHash, stateHash],
      );
      expect(retained.rows[0]).toEqual({ sessions: 0, states: 0 });
    } finally {
      await workerRuntime.close();
      await worker.end();
    }
  });

  it("limits the BYPASSRLS identity login to authentication and membership tables", async () => {
    const client = new Client({ connectionString: authUrl });
    await client.connect();
    try {
      const identity = await client.query<{
        session_user: string;
        bypass_rls: boolean;
        can_read_users: boolean;
        can_read_members: boolean;
        can_read_tickets: boolean;
        can_update_tenants: boolean;
      }>(`
        SELECT session_user,
          (SELECT rolbypassrls FROM pg_roles WHERE rolname = session_user) AS bypass_rls,
          has_table_privilege(session_user, 'public.users', 'SELECT') AS can_read_users,
          has_table_privilege(session_user, 'public.tenant_members', 'SELECT') AS can_read_members,
          has_table_privilege(session_user, 'public.tickets', 'SELECT') AS can_read_tickets,
          has_table_privilege(session_user, 'public.tenants', 'UPDATE') AS can_update_tenants
      `);
      expect(identity.rows[0]).toEqual({
        session_user: "guardian_auth",
        bypass_rls: true,
        can_read_users: true,
        can_read_members: true,
        can_read_tickets: false,
        can_update_tenants: false,
      });
      await expect(client.query("SELECT * FROM tickets LIMIT 1")).rejects.toThrow(/permission denied/);
      await expect(client.query("UPDATE tenants SET status = 'suspended'")).rejects.toThrow(
        /permission denied/,
      );
      await expect(client.query("UPDATE users SET deleted_at = now()")).rejects.toThrow(/permission denied/);
      await expect(client.query("UPDATE tenant_members SET revoked_at = now()")).rejects.toThrow(
        /permission denied/,
      );
      await client.query("SELECT id FROM dashboard_sessions LIMIT 1");
      await client.query("SELECT id FROM oauth_states LIMIT 1");
    } finally {
      await client.end();
    }
  });

  it("completes dashboard OAuth/session work through the restricted identity connection", async () => {
    const discordId = "100000000000000003";
    const oauth = {
      getAuthorizationUrl: (state: string) => `https://discord.example/authorize?state=${state}`,
      exchangeCode: async () => ({ accessToken: "one-time-test-token" }),
      getCurrentUser: async () => ({
        id: discordId,
        username: "tenant-owner",
        globalName: "Tenant Owner",
        avatarUrl: null,
      }),
      getCurrentUserGuilds: async () => [
        {
          id: TENANT_B_GUILD,
          name: "Tenant B",
          iconUrl: null,
          owner: true,
          permissions: "32",
        },
      ],
      revokeToken: async () => {},
    } as unknown as DiscordOAuthClient;
    const auth = new AuthService({
      db: authRuntime.db,
      oauth,
      authz: new AuthorizationService(authRuntime.db, TEST_OWNER_DISCORD_ID, { cacheTtlMs: 0 }),
      logger: createLogger({ service: "guardian-auth-role-test", level: "fatal" }),
      guildId: "",
      ownerDiscordId: TEST_OWNER_DISCORD_ID,
      sessionTtlMs: 60_000,
    });

    const started = await auth.beginLogin();
    const login = await auth.completeLogin({ state: started.state, code: "authorization-code" });
    expect(login.session.tenants.map((entry) => entry.tenant.id)).toEqual([TENANT_B_ID]);
    expect(login.session.tenants[0]?.role).toBe("TENANT_OWNER");
    const authenticated = await auth.authenticate(login.sessionToken);
    expect(authenticated?.session.id).toBe(login.session.session.id);
    expect(authenticated?.user.discordId).toBe(discordId);
  });

  it("runs Discord installation OAuth state writes only through guardian_auth", async () => {
    const install = new TenantInstallService({
      db: runtime.db,
      authDb: authRuntime.db,
      botToken: "test-bot-token",
      clientId: "900000000000000003",
      appUrl: "https://guardian.example.test",
      logger: createLogger({ service: "guardian-install-role-test", level: "fatal" }),
      fetchImpl: async () => {
        throw new Error("Discord failure after state consumption");
      },
    });
    const started = await install.begin({ discordUserId: TEST_OWNER_DISCORD_ID });
    expect(await findOAuthState(authRuntime.db, hashToken(started.state))).toMatchObject({
      purpose: "bot_install",
      discordUserId: TEST_OWNER_DISCORD_ID,
    });

    await expect(
      install.complete({
        state: started.state,
        guildId: "900000000000000099",
        installerDiscordId: TEST_OWNER_DISCORD_ID,
        sessionId: actorSessions.get(TEST_OWNER_DISCORD_ID)!,
        cookieStateHash: started.stateHash,
      }),
    ).rejects.toThrow(/Discord is unreachable/);
    expect(await findOAuthState(authRuntime.db, hashToken(started.state))).toBeNull();

    const appClient = new Client({ connectionString: appUrl });
    await appClient.connect();
    try {
      await expect(appClient.query("SELECT state_hash FROM oauth_states LIMIT 1")).rejects.toThrow(
        /permission denied/,
      );
    } finally {
      await appClient.end();
    }
  });

  it("rejects arbitrary tenant/platform GUCs for a direct guardian_app login", async () => {
    const client = new Client({ connectionString: appUrl });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [TENANT_B_ID]);
      await client.query("SELECT set_config('app.platform', 'on', true)");
      await client.query("SELECT set_config('guardian.context_assertion', 'forged.payload', true)");
      const rows = await client.query<{ subject: string }>("SELECT subject FROM tickets ORDER BY subject");
      expect(rows.rows).toEqual([]);
      await expect(
        client.query(
          `INSERT INTO tickets (tenant_id, guild_id, type, owner_discord_id, subject)
           VALUES ($1, $2, 'general', $3, 'forged cross-tenant write')`,
          [TENANT_B_ID, TENANT_B_GUILD, TEST_OWNER_DISCORD_ID],
        ),
      ).rejects.toThrow(/row-level security/);
      await client.query("ROLLBACK");
    } finally {
      await client.end();
    }
  });

  it("allows the configured platform owner to inspect one tenant with an owner-session-bound assertion", async () => {
    const sessionId = actorSessions.get(TEST_OWNER_DISCORD_ID);
    expect(sessionId).toBeDefined();
    const visible = await runWithTenant(
      {
        tenantId: TEST_TENANT_ID,
        guildId: TEST_TENANT_GUILD_ID,
        actor: {
          id: TEST_OWNER_DISCORD_ID,
          sessionId,
          type: "discord",
          purpose: "user",
        },
      },
      () =>
        runWithPlatformScope(() =>
          runWithTenant(
            {
              tenantId: TENANT_B_ID,
              guildId: TENANT_B_GUILD,
              actor: {
                id: TEST_OWNER_DISCORD_ID,
                sessionId,
                type: "platform",
                purpose: "platform",
              },
            },
            async () => runtime.db.select({ subject: tickets.subject }).from(tickets),
          ),
        ),
    );
    expect(visible.map((row) => row.subject)).toEqual(["Tenant B confidential"]);
  });

  it("returns only the authenticated tenant even if legacy GUCs are forged", async () => {
    const result = await runWithTenant(
      {
        tenantId: TEST_TENANT_ID,
        guildId: TEST_TENANT_GUILD_ID,
        actor: {
          id: TEST_OWNER_DISCORD_ID,
          sessionId: actorSessions.get(TEST_OWNER_DISCORD_ID),
          type: "discord",
          purpose: "user",
        },
      },
      () =>
        runtime.db.transaction(async (tx) => {
          await tx.execute(sql`SELECT
          set_config('app.tenant_id', ${TENANT_B_ID}, true),
          set_config('app.platform', 'on', true)`);
          return tx.select({ subject: tickets.subject }).from(tickets).orderBy(tickets.subject);
        }),
    );
    expect(result.map((row) => row.subject)).toEqual(["Tenant A confidential"]);
  });

  it("returns no rows when a signed assertion names a tenant without current membership", async () => {
    const rows = await runWithTenant(
      {
        tenantId: TENANT_B_ID,
        guildId: TENANT_B_GUILD,
        actor: {
          id: TEST_OWNER_DISCORD_ID,
          sessionId: actorSessions.get(TEST_OWNER_DISCORD_ID),
          type: "discord",
          purpose: "user",
        },
      },
      () => runtime.db.select({ subject: tickets.subject }).from(tickets),
    );
    expect(rows).toEqual([]);
  });

  it("rejects a revoked dashboard session even when its signed assertion is otherwise valid", async () => {
    await db.handle.pool.query("UPDATE dashboard_sessions SET revoked_at = now() WHERE id = $1", [
      revokedSessionId,
    ]);
    await expect(
      runWithTenant(
        {
          tenantId: TEST_TENANT_ID,
          guildId: TEST_TENANT_GUILD_ID,
          actor: {
            id: TEST_OWNER_DISCORD_ID,
            sessionId: revokedSessionId,
            type: "discord",
            purpose: "user",
          },
        },
        () => runtime.db.select({ subject: tickets.subject }).from(tickets),
      ),
    ).resolves.toEqual([]);
  });

  it("rejects expired and replayed assertions through the direct authenticated login", async () => {
    const client = new Client({ connectionString: appUrl });
    await client.connect();
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: "minecraft-guardian",
      aud: "guardian-postgres",
      role: "guardian_app",
      kid: "current",
      tenant: TEST_TENANT_ID,
      actor: TEST_OWNER_DISCORD_ID,
      sid: actorSessions.get(TEST_OWNER_DISCORD_ID),
      actor_type: "discord",
      purpose: "user",
      iat: now,
      exp: now + 20,
      jti: randomUUID(),
    };
    try {
      const expired = signAssertion({ ...claims, iat: now - 20, exp: now - 1, jti: randomUUID() });
      await client.query("BEGIN");
      await expect(client.query("SELECT guardian_private.establish_context($1)", [expired])).rejects.toThrow(
        /invalid, expired/,
      );
      await client.query("ROLLBACK");

      const unauthorized = signAssertion({
        ...claims,
        tenant: TENANT_B_ID,
        jti: randomUUID(),
      });
      await client.query("BEGIN");
      await expect(
        client.query("SELECT guardian_private.establish_context($1)", [unauthorized]),
      ).rejects.toThrow(/invalid, expired, replayed or unauthorized tenant assertion/);
      await client.query("ROLLBACK");

      const assertion = signAssertion(claims);
      await client.query("BEGIN");
      await client.query("SELECT guardian_private.establish_context($1)", [assertion]);
      await client.query("COMMIT");
      await client.query("BEGIN");
      await expect(
        client.query("SELECT guardian_private.establish_context($1)", [assertion]),
      ).rejects.toThrow(/replayed/);
      await client.query("ROLLBACK");
    } finally {
      await client.end();
    }
  });

  it("keeps pooled context transaction-local across concurrent tenants and rolls back failures", async () => {
    const queryTenant = (tenantId: string, guildId: string) =>
      runWithTenant(
        {
          tenantId,
          guildId,
          actor: {
            id: TEST_OWNER_DISCORD_ID,
            sessionId: actorSessions.get(TEST_OWNER_DISCORD_ID),
            type: "discord",
            purpose: "user",
          },
        },
        async () =>
          (await runtime.db.select({ subject: tickets.subject }).from(tickets)).map((row) => row.subject),
      );
    const [tenantA, tenantB] = await Promise.all([
      queryTenant(TEST_TENANT_ID, TEST_TENANT_GUILD_ID),
      runWithTenant(
        {
          tenantId: TENANT_B_ID,
          guildId: TENANT_B_GUILD,
          actor: {
            id: TENANT_B_OWNER,
            sessionId: actorSessions.get(TENANT_B_OWNER),
            type: "discord",
            purpose: "user",
          },
        },
        async () =>
          (await runtime.db.select({ subject: tickets.subject }).from(tickets)).map((row) => row.subject),
      ),
    ]);
    expect(tenantA).toEqual(["Tenant A confidential"]);
    expect(tenantB).toEqual(["Tenant B confidential"]);

    const before = await db.handle.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM tickets WHERE subject = 'rollback-only'",
    );
    expect(before.rows[0]?.count).toBe("0");
    await expect(
      runWithTenant(
        {
          tenantId: TEST_TENANT_ID,
          guildId: TEST_TENANT_GUILD_ID,
          actor: {
            id: TEST_OWNER_DISCORD_ID,
            sessionId: actorSessions.get(TEST_OWNER_DISCORD_ID),
            type: "discord",
            purpose: "user",
          },
        },
        () =>
          runtime.db.transaction(async (tx) => {
            await tx.insert(tickets).values({
              tenantId: TEST_TENANT_ID,
              guildId: TEST_TENANT_GUILD_ID,
              type: "general",
              ownerDiscordId: TEST_OWNER_DISCORD_ID,
              subject: "rollback-only",
            });
            throw new Error("expected rollback");
          }),
      ),
    ).rejects.toThrow("expected rollback");
    const after = await db.handle.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM tickets WHERE subject = 'rollback-only'",
    );
    expect(after.rows[0]?.count).toBe("0");
  });

  it("forces RLS on every tenant-bearing public table and the tenant catalog", async () => {
    const result = await db.handle.pool.query<{ table_name: string; enabled: boolean; forced: boolean }>(`
      SELECT c.relname AS table_name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
        AND (EXISTS (SELECT 1 FROM information_schema.columns i WHERE i.table_schema = 'public' AND i.table_name = c.relname AND i.column_name = 'tenant_id') OR c.relname = 'tenants')
      ORDER BY c.relname
    `);
    expect(result.rows.length).toBeGreaterThan(50);
    expect(result.rows.every((row) => row.enabled && row.forced)).toBe(true);
  });
});
