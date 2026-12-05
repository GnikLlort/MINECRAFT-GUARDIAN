# Hostile Tenant Testing

**Status: NOT COMPLETE.** Existing unit/integration tests use embedded PostgreSQL and the cluster-created `guardian` user. That user runs migrations and owns the test schema. The current probe test uses `SET LOCAL ROLE` from a privileged connection. This is not the required proof using the actual restricted production runtime login.

## Fail-closed role preflight

The new command `corepack pnpm db:security-preflight` is a preflight only. It requires:

```sh
export GUARDIAN_SECURITY_DATABASE_URL='postgresql://guardian_app:<secret>@<test-host>/<test-db>'
export GUARDIAN_SECURITY_EXPECTED_ROLE='guardian_app'
export GUARDIAN_SECURITY_MIGRATION_DATABASE_URL='postgresql://guardian_migrator:<secret>@<test-host>/<test-db>'
export GUARDIAN_SECURITY_EXPECTED_MIGRATOR_ROLE='guardian_migrator'
export GUARDIAN_SECURITY_SCHEMA_OWNER='guardian_schema_owner'
corepack pnpm db:security-preflight
```

It will fail immediately if any required variable is missing; it never falls back to `DATABASE_URL` and never changes role using `SET ROLE`. It connects separately as the supplied runtime and migration logins, reports `current_user` and `session_user`, checks role attributes/memberships/database identity, schema privileges, protected relation ownership, enabled/forced RLS, policy command coverage and permissive/restrictive composition, the known caller-settable `app.*` GUC policy, public grants, views and SECURITY DEFINER routines. It does **not** create fixture tenants or execute the complete hostile-tenant test matrix. With migration `0005` as written, a failure is expected and is evidence of the existing blocker, not a successful security result.

## Required full suite (not yet implemented)

A future required test environment must have separate schema-owner/migrator, app runtime and worker logins. Provision fixtures using the migration/admin fixture path, then start every security assertion using an independent connection authenticated as the expected runtime login; `SET ROLE` is explicitly not accepted. The harness must fail rather than skip if any role credential is unavailable or the connected identity mismatches.

Test matrix must include two tenants and distinct/current/removed membership; direct and indirect SELECT/INSERT/UPDATE/DELETE; tenant-id updates; FK mismatches; views/functions; GUC forgery including `app.platform`; invalid/expired/replayed context; current_user and session_user forgery; pooled connection reuse after success/rollback/error; suspended tenant; queued/retried/duplicate jobs; worker restart; global-owner audit boundaries; role escalation; RLS/force/table ownership/catalog assertions. Record effective login for each test group and exact pass/fail/skip counts.

## Actual evidence this checkout

A one-off adversarial reproduction was run against the embedded PostgreSQL test cluster using a **directly authenticated non-owner LOGIN**, not `SET ROLE`. The disposable login was created with `NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT`, and received only `USAGE` on `public` plus `SELECT` on `tickets`. Test fixtures contained one private ticket per tenant. The client asserted `current_user = session_user = <disposable login>`. The attack SQL was:

```sql
BEGIN;
SELECT set_config('app.tenant_id', '<Tenant B UUID>', true);
SELECT subject FROM public.tickets; -- returned Tenant B's private row
SELECT set_config('app.platform', 'on', true);
SELECT count(*) FROM public.tickets; -- returned both tenants' rows
ROLLBACK;
```

The temporary one-test reproduction **passed its exploit assertions** (1 test passed); that is a reproduced vulnerability, not a security pass. The temporary test file and role were removed at teardown. This proves that the current policies are forgeable by a database session with ordinary table `SELECT` and confirms the security acceptance currently fails. It does not exercise a production credential because none was provided.

- Existing full suite (`corepack pnpm exec vitest run`): 592 passed, but these tests are not hostile-tenant acceptance and do not use a restricted runtime login.
- No production credentials or production database were supplied. No actual production-role test, live PostgreSQL catalog inspection, network isolation test or production data upgrade was performed.
- The preflight command is not a report of hostile-tenant test results. No test group in this branch meets the user requirement that the security assertion use the actual restricted production credentials.

## Do not claim isolation verified

The acceptance classification remains **NOT COMPLETE** until the role model and context mechanism are implemented, the full suite runs through the distinct restricted role, and all adversarial groups pass without skips.
