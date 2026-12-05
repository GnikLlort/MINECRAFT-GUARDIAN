import { Pool } from "pg";

/**
 * Fail-closed evidence preflight for a future restricted-role hostile-tenant
 * suite. This deliberately refuses DATABASE_URL and never runs SET ROLE.
 * It is not, by itself, a cross-tenant penetration test.
 */
const connectionString = process.env.GUARDIAN_SECURITY_DATABASE_URL;
const expectedRole = process.env.GUARDIAN_SECURITY_EXPECTED_ROLE;
const migrationConnectionString = process.env.GUARDIAN_SECURITY_MIGRATION_DATABASE_URL;
const expectedMigrationRole = process.env.GUARDIAN_SECURITY_EXPECTED_MIGRATOR_ROLE;
const expectedSchemaOwner = process.env.GUARDIAN_SECURITY_SCHEMA_OWNER;
if (
  !connectionString ||
  !expectedRole ||
  !migrationConnectionString ||
  !expectedMigrationRole ||
  !expectedSchemaOwner
) {
  console.error(
    "SECURITY PREFLIGHT FAILED: set GUARDIAN_SECURITY_DATABASE_URL, GUARDIAN_SECURITY_EXPECTED_ROLE, GUARDIAN_SECURITY_MIGRATION_DATABASE_URL, GUARDIAN_SECURITY_EXPECTED_MIGRATOR_ROLE, and GUARDIAN_SECURITY_SCHEMA_OWNER. No DATABASE_URL fallback is allowed.",
  );
  process.exit(2);
}

const pool = new Pool({ connectionString, max: 1, application_name: "guardian-rls-security-preflight" });
const migrationPool = new Pool({
  connectionString: migrationConnectionString,
  max: 1,
  application_name: "guardian-rls-migration-preflight",
});
let failed = false;
function check(label: string, ok: boolean, details = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${details ? `: ${details}` : ""}`);
  if (!ok) failed = true;
}

try {
  const identity = await pool.query<{
    current_user: string;
    session_user: string;
    version: string;
    is_super: boolean;
    bypass_rls: boolean;
    can_login: boolean;
    can_replicate: boolean;
    can_create_role: boolean;
    can_create_database: boolean;
    is_db_owner: boolean;
    identity_matches: boolean;
  }>(
    `SELECT current_user, session_user, current_setting('server_version') AS version,
       r.rolsuper AS is_super, r.rolbypassrls AS bypass_rls, r.rolcanlogin AS can_login,
       r.rolreplication AS can_replicate, r.rolcreaterole AS can_create_role,
       r.rolcreatedb AS can_create_database, d.datdba = r.oid AS is_db_owner,
       current_user = $1 AND session_user = $1 AS identity_matches
     FROM pg_roles r JOIN pg_database d ON d.datname = current_database()
     WHERE r.rolname = current_user`,
    [expectedRole],
  );
  const who = identity.rows[0];
  if (!who) throw new Error("PostgreSQL did not return the current runtime role");
  console.log(
    `PostgreSQL ${who.version}; database=${(await pool.query("SELECT current_database() AS name")).rows[0]?.name}`,
  );
  console.log(`current_user=${who.current_user}; session_user=${who.session_user}; expected=${expectedRole}`);
  check("actual role is the expected direct login (no SET ROLE)", who.identity_matches);
  check("runtime role is not superuser", !who.is_super);
  check("runtime role lacks BYPASSRLS", !who.bypass_rls);
  check("runtime role is a login", who.can_login);
  check("runtime role cannot replicate", !who.can_replicate);
  check("runtime role cannot create roles", !who.can_create_role);
  check("runtime role cannot create databases", !who.can_create_database);
  check("runtime role does not own its database", !who.is_db_owner);

  const elevated = await pool.query<{ rolname: string }>(
    `SELECT rolname FROM pg_roles r
     WHERE (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb)
       AND pg_has_role(session_user, r.oid, 'MEMBER')
     ORDER BY rolname`,
  );
  check(
    "runtime role has no membership in an elevated role",
    elevated.rowCount === 0,
    elevated.rows.map((r) => r.rolname).join(", "),
  );

  const migrationIdentity = await migrationPool.query<{
    current_user: string;
    session_user: string;
    database_name: string;
    is_super: boolean;
    bypass_rls: boolean;
    can_login: boolean;
    can_replicate: boolean;
    can_create_role: boolean;
    is_database_owner: boolean;
  }>(
    `SELECT current_user, session_user, current_database() AS database_name,
       r.rolsuper AS is_super, r.rolbypassrls AS bypass_rls, r.rolcanlogin AS can_login,
       r.rolreplication AS can_replicate, r.rolcreaterole AS can_create_role,
       d.datdba = r.oid AS is_database_owner
     FROM pg_roles r JOIN pg_database d ON d.datname=current_database() WHERE r.rolname=current_user`,
  );
  const migration = migrationIdentity.rows[0];
  if (!migration) throw new Error("Migration login did not return PostgreSQL role attributes");
  check(
    "migration connection uses its dedicated direct login",
    migration.current_user === expectedMigrationRole && migration.session_user === expectedMigrationRole,
    `${migration.current_user}/${migration.session_user}`,
  );
  check("migration and runtime logins differ", migration.current_user !== who.current_user);
  check("migration login is not superuser", !migration.is_super);
  check("migration login lacks BYPASSRLS", !migration.bypass_rls);
  check("migration connection uses a login role", migration.can_login);
  check("migration login cannot replicate", !migration.can_replicate);
  check("migration login cannot create roles", !migration.can_create_role);
  check("migration login does not own the database", !migration.is_database_owner);
  check(
    "runtime and migration connections target the same database",
    migration.database_name === (await pool.query("SELECT current_database() AS name")).rows[0]?.name,
  );

  const schemaOwner = await pool.query<{
    rolname: string;
    can_login: boolean;
    is_super: boolean;
    bypass_rls: boolean;
  }>(
    `SELECT rolname, rolcanlogin AS can_login, rolsuper AS is_super, rolbypassrls AS bypass_rls
     FROM pg_roles WHERE rolname=$1`,
    [expectedSchemaOwner],
  );
  const owner = schemaOwner.rows[0];
  check("dedicated schema owner exists", !!owner);
  check("schema owner is NOLOGIN", owner?.can_login === false);
  check("schema owner is not superuser", owner?.is_super === false);
  check("schema owner lacks BYPASSRLS", owner?.bypass_rls === false);
  if (owner) {
    const memberships = await pool.query<{ member_schema_owner: boolean; member_migrator: boolean }>(
      `SELECT pg_has_role(session_user, $1, 'MEMBER') AS member_schema_owner,
       pg_has_role(session_user, $2, 'MEMBER') AS member_migrator`,
      [expectedSchemaOwner, expectedMigrationRole],
    );
    check("runtime cannot assume schema-owner role", memberships.rows[0]?.member_schema_owner === false);
    check("runtime cannot assume migration role", memberships.rows[0]?.member_migrator === false);
  }

  const schemaAccess = await pool.query<{
    public_usage: boolean;
    public_create: boolean;
    database_create: boolean;
  }>(
    `SELECT has_schema_privilege(current_user, 'public', 'USAGE') AS public_usage,
       has_schema_privilege(current_user, 'public', 'CREATE') AS public_create,
       has_database_privilege(current_user, current_database(), 'CREATE') AS database_create`,
  );
  const schema = schemaAccess.rows[0];
  check("runtime role has public schema USAGE", schema?.public_usage === true);
  check("runtime role cannot CREATE in public schema", schema?.public_create === false);
  check("runtime role cannot CREATE schemas in the database", schema?.database_create === false);

  const identityAcl = await pool.query<{
    table_name: string;
    can_select: boolean;
    can_insert: boolean;
    can_update: boolean;
    can_delete: boolean;
  }>(`
    SELECT table_name,
      has_table_privilege(current_user, format('public.%I', table_name), 'SELECT') AS can_select,
      has_table_privilege(current_user, format('public.%I', table_name), 'INSERT') AS can_insert,
      has_table_privilege(current_user, format('public.%I', table_name), 'UPDATE') AS can_update,
      has_table_privilege(current_user, format('public.%I', table_name), 'DELETE') AS can_delete
    FROM unnest(ARRAY['users', 'dashboard_sessions', 'oauth_states']) AS t(table_name)
    ORDER BY table_name
  `);
  check(
    "runtime role cannot directly access global identity/session/OAuth tables",
    identityAcl.rows.length === 3 &&
      identityAcl.rows.every(
        (row) => !row.can_select && !row.can_insert && !row.can_update && !row.can_delete,
      ),
    identityAcl.rows
      .map(
        (row) => `${row.table_name}=${row.can_select}/${row.can_insert}/${row.can_update}/${row.can_delete}`,
      )
      .join(", "),
  );
  const maintenance = await pool.query<{ can_prune_sessions: boolean; can_prune_oauth: boolean }>(`
    SELECT
      has_function_privilege(current_user, 'guardian_private.prune_expired_dashboard_sessions()', 'EXECUTE') AS can_prune_sessions,
      has_function_privilege(current_user, 'guardian_private.prune_expired_oauth_states()', 'EXECUTE') AS can_prune_oauth
  `);
  const mayPrune = expectedRole === "guardian_worker";
  check(
    "only the worker runtime can execute fixed-window identity cleanup",
    maintenance.rows[0]?.can_prune_sessions === mayPrune && maintenance.rows[0]?.can_prune_oauth === mayPrune,
  );

  const views = await pool.query<{ view_name: string; invoker: boolean }>(
    `SELECT c.relname AS view_name, coalesce(c.reloptions @> ARRAY['security_invoker=true'], false) AS invoker
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('v', 'm') ORDER BY c.relname`,
  );
  console.log(
    `public views/materialized views=${views.rowCount}; names=${views.rows.map((v) => `${v.view_name}[invoker=${v.invoker}]`).join(", ")}`,
  );
  check(
    "public views are absent or all security-invoker views",
    views.rows.every((v) => v.invoker),
  );

  const tables = await pool.query<{
    name: string;
    rls_enabled: boolean;
    force_rls: boolean;
    owner_name: string;
    is_owner: boolean;
    owner_matches: boolean;
    policy_count: number;
    has_permissive_select: boolean;
    has_permissive_insert: boolean;
    has_permissive_update: boolean;
    has_permissive_delete: boolean;
    has_restrictive_policy: boolean;
    unsafe_context_policy: boolean;
  }>(
    `SELECT c.relname AS name, c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS force_rls,
       pg_get_userbyid(c.relowner) AS owner_name,
       pg_get_userbyid(c.relowner) = current_user AS is_owner,
       pg_get_userbyid(c.relowner) = $1 AS owner_matches,
       count(p.policyname)::int AS policy_count,
       coalesce(bool_or(p.permissive = 'PERMISSIVE' AND p.cmd IN ('ALL', 'SELECT')), false) AS has_permissive_select,
       coalesce(bool_or(p.permissive = 'PERMISSIVE' AND p.cmd IN ('ALL', 'INSERT')), false) AS has_permissive_insert,
       coalesce(bool_or(p.permissive = 'PERMISSIVE' AND p.cmd IN ('ALL', 'UPDATE')), false) AS has_permissive_update,
       coalesce(bool_or(p.permissive = 'PERMISSIVE' AND p.cmd IN ('ALL', 'DELETE')), false) AS has_permissive_delete,
       coalesce(bool_or(p.permissive = 'RESTRICTIVE'), false) AS has_restrictive_policy,
       coalesce(bool_or(coalesce(p.qual, '') ILIKE '%app.tenant_id%' OR
                        coalesce(p.qual, '') ILIKE '%app.platform%' OR
                        coalesce(p.with_check, '') ILIKE '%app.tenant_id%' OR
                        coalesce(p.with_check, '') ILIKE '%app.platform%'), false) AS unsafe_context_policy
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN pg_policies p ON p.schemaname = n.nspname AND p.tablename = c.relname
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
       AND (EXISTS (SELECT 1 FROM pg_attribute x WHERE x.attrelid=c.oid AND x.attname='tenant_id' AND x.attnum > 0 AND NOT x.attisdropped) OR c.relname='tenants')
     GROUP BY c.relname, c.relrowsecurity, c.relforcerowsecurity, c.relowner
     ORDER BY c.relname`,
    [expectedSchemaOwner],
  );
  const lacking = tables.rows.filter(
    (t) =>
      !t.rls_enabled ||
      !t.force_rls ||
      t.is_owner ||
      !t.owner_matches ||
      t.policy_count === 0 ||
      !t.has_permissive_select ||
      !t.has_permissive_insert ||
      !t.has_permissive_update ||
      !t.has_permissive_delete ||
      !t.has_restrictive_policy ||
      t.unsafe_context_policy,
  );
  console.log(
    `protected table candidates=${tables.rowCount}; RLS=${tables.rows.filter((t) => t.rls_enabled).length}; FORCE RLS=${tables.rows.filter((t) => t.force_rls).length}; policies=${tables.rows.reduce((n, t) => n + t.policy_count, 0)}`,
  );
  const protectedTableCount = tables.rowCount ?? 0;
  check(
    "expected tenant table coverage is present",
    protectedTableCount >= 59,
    `found ${protectedTableCount}; source audit expects at least 59`,
  );
  check(
    "every protected table is non-owned, RLS+FORCE enabled, has policy, and has no caller-GUC policy",
    lacking.length === 0,
    lacking
      .map(
        (t) =>
          `${t.name}[rls=${t.rls_enabled},force=${t.force_rls},owner=${t.owner_name},ownerMatches=${t.owner_matches},policies=${t.policy_count},permissive=${[t.has_permissive_select, t.has_permissive_insert, t.has_permissive_update, t.has_permissive_delete].join("")},restrictive=${t.has_restrictive_policy},unsafeGuc=${t.unsafe_context_policy}]`,
      )
      .join("; "),
  );

  const routines = await pool.query<{ identity: string; owner: string; search_path: string | null }>(
    `SELECT p.oid::regprocedure::text AS identity, pg_get_userbyid(p.proowner) AS owner,
       array_to_string(p.proconfig, ',') AS search_path
     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.prosecdef ORDER BY identity`,
  );
  console.log(
    `SECURITY DEFINER routines=${routines.rowCount}; functions=${routines.rows.map((r) => `${r.identity}[owner=${r.owner},config=${r.search_path ?? "default search_path"}]`).join(", ")}; role used=${who.current_user}/${who.session_user}`,
  );
  check("no unreviewed SECURITY DEFINER routines are present", routines.rowCount === 0);

  const publicGrants = await pool.query<{ table_name: string; privilege_type: string }>(
    `SELECT table_name, privilege_type FROM information_schema.table_privileges
     WHERE table_schema='public' AND grantee='PUBLIC'
       AND table_name IN (SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
         WHERE n.nspname='public' AND c.relkind IN ('r','p')
           AND (EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attname='tenant_id' AND a.attnum>0 AND NOT a.attisdropped) OR c.relname='tenants'))
     ORDER BY table_name, privilege_type`,
  );
  check(
    "PUBLIC has no privileges on tenant tables",
    publicGrants.rowCount === 0,
    publicGrants.rows.map((r) => `${r.table_name}:${r.privilege_type}`).join(", "),
  );
  check(
    "preflight observed a restricted-role login",
    who.identity_matches && !who.is_super && !who.bypass_rls && !who.is_db_owner,
  );
} catch (error) {
  failed = true;
  console.error(
    `SECURITY PREFLIGHT ERROR: ${error instanceof Error ? error.message : "database check failed"}`,
  );
} finally {
  await Promise.all([pool.end(), migrationPool.end()]);
}

if (failed) {
  console.error("SECURITY PREFLIGHT FAILED. This is not a passing hostile-tenant test report.");
  process.exitCode = 1;
} else {
  console.log("Preflight passed. Run the separate hostile-tenant suite before claiming isolation verified.");
}
