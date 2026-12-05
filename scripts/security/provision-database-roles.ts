import { Client } from "pg";

export interface DatabaseRoleProvisioningInput {
  adminUrl: string;
  passwords: { migrator: string; app: string; auth: string; bot: string; worker: string };
  signingKey: Buffer;
  signingKeyId: string;
  ownerDiscordId: string;
}

function literal(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function identifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

/**
 * Must be run by a trusted PostgreSQL administrator. It provisions actual
 * restricted logins, moves application objects off those logins, installs
 * pgcrypto for database-side MAC verification, and optionally rotates the
 * context key. No runtime role gets membership in either owner role.
 */
export async function provisionDatabaseRoles(input: DatabaseRoleProvisioningInput): Promise<void> {
  if (input.signingKey.length < 32) throw new Error("tenant context signing key must be at least 32 bytes");
  if (!/^\d{17,20}$/.test(input.ownerDiscordId))
    throw new Error("ownerDiscordId must be a Discord snowflake");
  const client = new Client({
    connectionString: input.adminUrl,
    application_name: "guardian-role-provisioning",
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      DO $roles$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'guardian_schema_owner') THEN
          CREATE ROLE guardian_schema_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'guardian_rls_guard') THEN
          CREATE ROLE guardian_rls_guard NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS NOINHERIT;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'guardian_migrator') THEN
          CREATE ROLE guardian_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'guardian_app') THEN
          CREATE ROLE guardian_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'guardian_auth') THEN
          CREATE ROLE guardian_auth LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS NOINHERIT;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'guardian_bot') THEN
          CREATE ROLE guardian_bot LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'guardian_worker') THEN
          CREATE ROLE guardian_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
        END IF;
      END
      $roles$;
    `);
    const administrator = await client.query<{ role_name: string; has_direct_membership: boolean }>(
      `SELECT current_user AS role_name,
              EXISTS (
                SELECT 1 FROM pg_auth_members m
                JOIN pg_roles target ON target.oid = m.roleid
                JOIN pg_roles member ON member.oid = m.member
                WHERE target.rolname = 'guardian_schema_owner' AND member.rolname = current_user
              ) AS has_direct_membership`,
    );
    const administratorName = administrator.rows[0]!.role_name;
    const addedOwnerMembership =
      administratorName !== "guardian_schema_owner" && !administrator.rows[0]!.has_direct_membership;
    if (addedOwnerMembership) {
      await client.query(`GRANT guardian_schema_owner TO ${identifier(administratorName)}`);
    }
    for (const [role, password] of Object.entries({
      guardian_migrator: input.passwords.migrator,
      guardian_app: input.passwords.app,
      guardian_auth: input.passwords.auth,
      guardian_bot: input.passwords.bot,
      guardian_worker: input.passwords.worker,
    })) {
      await client.query(`ALTER ROLE ${role} PASSWORD ${literal(password)}`);
    }
    for (const runtimeRole of ["guardian_app", "guardian_auth", "guardian_bot", "guardian_worker"]) {
      const memberships = await client.query<{ granted_role: string }>(
        `SELECT granted.rolname AS granted_role
         FROM pg_auth_members membership
         JOIN pg_roles granted ON granted.oid = membership.roleid
         JOIN pg_roles member ON member.oid = membership.member
         WHERE member.rolname = $1`,
        [runtimeRole],
      );
      for (const { granted_role: grantedRole } of memberships.rows) {
        await client.query(`REVOKE ${identifier(grantedRole)} FROM ${runtimeRole}`);
      }
    }
    await client.query("GRANT guardian_schema_owner TO guardian_migrator");
    // Only the separately protected migrator can assign context function owners.
    await client.query("GRANT guardian_rls_guard TO guardian_migrator");
    await client.query("GRANT guardian_rls_guard TO guardian_schema_owner");
    await client.query(
      "ALTER ROLE guardian_schema_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT",
    );
    await client.query(
      "ALTER ROLE guardian_rls_guard NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS NOINHERIT",
    );
    for (const role of ["guardian_migrator", "guardian_app", "guardian_bot", "guardian_worker"]) {
      await client.query(
        `ALTER ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT`,
      );
    }
    await client.query(
      "ALTER ROLE guardian_auth LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS NOINHERIT",
    );
    await client.query("ALTER ROLE guardian_migrator CONNECTION LIMIT 4");
    await client.query("ALTER ROLE guardian_app CONNECTION LIMIT 30");
    await client.query("ALTER ROLE guardian_auth CONNECTION LIMIT 8");
    await client.query("ALTER ROLE guardian_bot CONNECTION LIMIT 12");
    await client.query("ALTER ROLE guardian_worker CONNECTION LIMIT 16");
    await client.query("CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public");

    const dbName = await client.query<{ current_database: string }>(
      "SELECT current_database() AS current_database",
    );
    const database = dbName.rows[0]!.current_database.replaceAll('"', '""');
    await client.query(
      `GRANT CONNECT ON DATABASE "${database}" TO guardian_migrator, guardian_app, guardian_auth, guardian_bot, guardian_worker`,
    );
    await client.query(`GRANT CREATE ON DATABASE "${database}" TO guardian_schema_owner`);
    await client.query("ALTER SCHEMA public OWNER TO guardian_schema_owner");
    await client.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
    await client.query(
      "GRANT USAGE ON SCHEMA public TO guardian_migrator, guardian_app, guardian_auth, guardian_bot, guardian_worker",
    );
    await client.query("GRANT USAGE, CREATE ON SCHEMA public TO guardian_schema_owner");
    const drizzleSchema = await client.query<{ exists: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'drizzle') AS exists",
    );
    if (drizzleSchema.rows[0]?.exists) {
      // Grant the destination owner CREATE before transferring objects. Keep
      // the existing owner of the schema in place until dependent sequences
      // have followed their owning tables to the new role.
      await client.query("GRANT USAGE, CREATE ON SCHEMA drizzle TO guardian_schema_owner");
      await client.query("GRANT USAGE ON SCHEMA drizzle TO guardian_migrator");
    }

    const owned = await client.query<{ schema_name: string; object_name: string; kind: string }>(`
      SELECT n.nspname AS schema_name, c.relname AS object_name, c.relkind::text AS kind
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('public', 'drizzle') AND c.relkind IN ('r','p','v','m','S','f')
      ORDER BY CASE WHEN c.relkind = 'S' THEN 1 ELSE 0 END, n.nspname, c.relname
    `);
    for (const object of owned.rows) {
      const qualified = `"${object.schema_name.replaceAll('"', '""')}"."${object.object_name.replaceAll('"', '""')}"`;
      const command =
        object.kind === "S"
          ? "SEQUENCE"
          : object.kind === "v"
            ? "VIEW"
            : object.kind === "m"
              ? "MATERIALIZED VIEW"
              : object.kind === "f"
                ? "FOREIGN TABLE"
                : "TABLE";
      await client.query(`ALTER ${command} ${qualified} OWNER TO guardian_schema_owner`);
    }
    if (drizzleSchema.rows[0]?.exists) {
      await client.query("ALTER SCHEMA drizzle OWNER TO guardian_schema_owner");
    }
    const types = await client.query<{ schema_name: string; type_name: string }>(`
      SELECT n.nspname AS schema_name, t.typname AS type_name
      FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname IN ('public', 'drizzle') AND t.typtype IN ('e','d','c') AND t.typrelid = 0
      ORDER BY n.nspname, t.typname
    `);
    for (const type of types.rows) {
      await client.query(
        `ALTER TYPE ${identifier(type.schema_name)}.${identifier(type.type_name)} OWNER TO guardian_schema_owner`,
      );
    }
    const functions = await client.query<{ schema_name: string; function_name: string; args: string }>(`
      SELECT n.nspname AS schema_name, p.proname AS function_name,
             pg_get_function_identity_arguments(p.oid) AS args
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname IN ('public', 'drizzle') AND p.prokind = 'f'
        AND NOT EXISTS (
          SELECT 1 FROM pg_depend d
          WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
        )
    `);
    for (const fn of functions.rows) {
      const schema = fn.schema_name.replaceAll('"', '""');
      const name = fn.function_name.replaceAll('"', '""');
      await client.query(`ALTER FUNCTION "${schema}"."${name}"(${fn.args}) OWNER TO guardian_schema_owner`);
    }

    if (drizzleSchema.rows[0]?.exists) {
      await client.query(
        "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA drizzle TO guardian_migrator",
      );
      await client.query("GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA drizzle TO guardian_migrator");
    }
    // New relations must be denied by default. Tenant migrations must explicitly
    // grant the exact runtime roles they need; a future global table must never
    // inherit cross-tenant DML merely because it was created under the owner.
    await client.query(
      "ALTER DEFAULT PRIVILEGES FOR ROLE guardian_schema_owner IN SCHEMA public REVOKE ALL ON TABLES FROM guardian_app, guardian_bot, guardian_worker, guardian_auth",
    );
    await client.query(
      "ALTER DEFAULT PRIVILEGES FOR ROLE guardian_schema_owner IN SCHEMA public REVOKE ALL ON SEQUENCES FROM guardian_app, guardian_bot, guardian_worker, guardian_auth",
    );

    // Authentication records are intentionally accessed through the isolated
    // guardian_auth identity connection and by the private RLS verifier only.
    // The tenant runtime roles have no direct need to enumerate sessions,
    // OAuth state, or user records (none of these tables is protected by RLS).
    await client.query(`
      DO $runtime_identity_acl$
      DECLARE relation_name text;
      BEGIN
        FOREACH relation_name IN ARRAY ARRAY['users', 'dashboard_sessions', 'oauth_states'] LOOP
          IF to_regclass(format('public.%I', relation_name)) IS NOT NULL THEN
            EXECUTE format(
              'REVOKE ALL PRIVILEGES ON TABLE public.%I FROM guardian_app, guardian_bot, guardian_worker',
              relation_name
            );
          END IF;
        END LOOP;
      END
      $runtime_identity_acl$;
    `);
    await client.query("REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM guardian_auth");
    await client.query("REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM guardian_auth");
    await client.query("REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA public FROM guardian_auth");
    await client.query(
      "ALTER DEFAULT PRIVILEGES FOR ROLE guardian_schema_owner IN SCHEMA public REVOKE ALL ON TABLES FROM guardian_auth",
    );
    await client.query(
      "ALTER DEFAULT PRIVILEGES FOR ROLE guardian_schema_owner IN SCHEMA public REVOKE ALL ON SEQUENCES FROM guardian_auth",
    );
    await client.query(`
      DO $auth_grants$
      BEGIN
        IF to_regclass('public.users') IS NOT NULL THEN
          GRANT SELECT, INSERT ON public.users TO guardian_auth;
          GRANT UPDATE (username, global_name, avatar_url, is_bot, last_seen_at, last_login_at, updated_at)
            ON public.users TO guardian_auth;
        END IF;
        IF to_regclass('public.dashboard_sessions') IS NOT NULL THEN
          GRANT SELECT, INSERT, UPDATE ON public.dashboard_sessions TO guardian_auth;
        END IF;
        IF to_regclass('public.oauth_states') IS NOT NULL THEN
          GRANT SELECT, INSERT, UPDATE ON public.oauth_states TO guardian_auth;
        END IF;
        IF to_regclass('public.tenants') IS NOT NULL THEN
          GRANT SELECT ON public.tenants TO guardian_auth;
        END IF;
        IF to_regclass('public.tenant_members') IS NOT NULL THEN
          GRANT SELECT ON public.tenant_members TO guardian_auth;
          GRANT INSERT (tenant_id, discord_id, role, source, granted_by, reason, verified_at, last_verified_at)
            ON public.tenant_members TO guardian_auth;
        END IF;
        IF to_regclass('public.application_roles') IS NOT NULL THEN
          GRANT SELECT ON public.application_roles TO guardian_auth;
        END IF;
        IF to_regclass('public.permission_assignments') IS NOT NULL THEN
          GRANT SELECT ON public.permission_assignments TO guardian_auth;
        END IF;
        IF to_regclass('public.audit_logs') IS NOT NULL THEN
          GRANT INSERT ON public.audit_logs TO guardian_auth;
        END IF;
      END
      $auth_grants$;
    `);

    const keyTable = await client.query<{ exists: boolean }>(
      "SELECT to_regclass('guardian_private.context_signing_keys') IS NOT NULL AS exists",
    );
    if (keyTable.rows[0]?.exists) {
      await client.query(
        `UPDATE guardian_private.context_signing_keys
         SET valid_until = clock_timestamp() + interval '1 minute'
         WHERE key_id <> $1 AND valid_until = 'infinity'`,
        [input.signingKeyId],
      );
      await client.query(
        `INSERT INTO guardian_private.context_signing_keys (key_id, key_material, valid_until)
         VALUES ($1, $2, 'infinity')
         ON CONFLICT (key_id) DO UPDATE SET key_material = EXCLUDED.key_material, valid_until = 'infinity'`,
        [input.signingKeyId, input.signingKey],
      );
      await client.query(
        `INSERT INTO guardian_private.platform_owners (discord_id) VALUES ($1)
         ON CONFLICT (discord_id) DO NOTHING`,
        [input.ownerDiscordId],
      );
      await client.query(
        "REVOKE ALL ON ALL TABLES IN SCHEMA guardian_private FROM PUBLIC, guardian_app, guardian_bot, guardian_worker, guardian_migrator",
      );
    }
    if (addedOwnerMembership) {
      await client.query(`REVOKE guardian_schema_owner FROM ${identifier(administratorName)}`);
    }
    await client.query("COMMIT");
    console.log(
      `Provisioned restricted PostgreSQL roles for ${database}; run again after migration to install/rotate the context key.`,
    );
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

function readKey(value: string): Buffer {
  const trimmed = value.trim();
  return /^[0-9a-fA-F]{64}$/.test(trimmed) ? Buffer.from(trimmed, "hex") : Buffer.from(trimmed, "base64");
}

async function main(): Promise<void> {
  const adminUrl = process.env.GUARDIAN_SECURITY_ADMIN_DATABASE_URL;
  const passwords = {
    migrator: process.env.GUARDIAN_MIGRATOR_PASSWORD,
    app: process.env.GUARDIAN_APP_PASSWORD,
    auth: process.env.GUARDIAN_AUTH_PASSWORD,
    bot: process.env.GUARDIAN_BOT_PASSWORD,
    worker: process.env.GUARDIAN_WORKER_PASSWORD,
  };
  const key = process.env.TENANT_CONTEXT_SIGNING_KEY;
  const ownerDiscordId = process.env.OWNER_DISCORD_ID;
  if (!adminUrl || Object.values(passwords).some((value) => !value) || !key || !ownerDiscordId) {
    throw new Error(
      "Set GUARDIAN_SECURITY_ADMIN_DATABASE_URL, five GUARDIAN_*_PASSWORD values, TENANT_CONTEXT_SIGNING_KEY and OWNER_DISCORD_ID.",
    );
  }
  await provisionDatabaseRoles({
    adminUrl,
    passwords: {
      migrator: passwords.migrator!,
      app: passwords.app!,
      auth: passwords.auth!,
      bot: passwords.bot!,
      worker: passwords.worker!,
    },
    signingKey: readKey(key),
    signingKeyId: process.env.TENANT_CONTEXT_KEY_ID ?? "current",
    ownerDiscordId,
  });
}

if (
  process.argv[1]?.endsWith("provision-database-roles.ts") ||
  process.argv[1]?.endsWith("provision-database-roles.js")
) {
  await main();
}
