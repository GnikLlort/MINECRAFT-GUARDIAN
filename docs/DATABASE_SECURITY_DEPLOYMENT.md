# Database Security Deployment (native Ubuntu)

**Status: migration and role code implemented; production rollout not yet approved or executed.** The local embedded-PostgreSQL suite passed, but there is no production PostgreSQL access, catalog export, data scan, restore test or Ubuntu deployment evidence. Do not claim the live database is repaired.

## Implemented configuration

The services accept separate production URLs and fail closed if required variables are absent:

- Dashboard tenant data: `APP_DATABASE_URL` (`guardian_app`)
- Dashboard pre-tenant auth/session work: `AUTH_DATABASE_URL` (`guardian_auth`, ACL-limited identity broker)
- Bot: `BOT_DATABASE_URL` (`guardian_bot`)
- Worker: `WORKER_DATABASE_URL` (`guardian_worker`)
- One-shot migration: `MIGRATION_DATABASE_URL` (`guardian_migrator`; migration process only)
- Signed assertion key: `TENANT_CONTEXT_SIGNING_KEY` (minimum 32 bytes) and `TENANT_CONTEXT_KEY_ID`

Production config validates dashboard, bot, worker, and migration URLs against the expected direct-login role name at their respective entry points. The dashboard refuses to start without its separate auth URL. The systemd units use `/etc/guardian/guardian-common.env` plus a service-specific credential file (`guardian-dashboard.env`, `guardian-bot.env`, `guardian-worker.env`, or `guardian-migrate.env`). Keep migration credentials out of runtime files and do not put all database URLs in the common file. Ensure the deployed checkout does not contain a `.env` file that could silently populate missing service credentials.

Role provisioning is an explicit administrative step (`pnpm db:security-provision-roles`). It creates/updates the role model, installs `pgcrypto`, transfers existing object ownership and grants, revokes default runtime grants for new public relations, removes direct runtime access to global identity/session/OAuth tables, and optionally rotates the context key when the authenticated-context schema exists. Migration 0008 requires the provisioned roles and extension. It replaces existing policies and enables/forces RLS without dropping or rewriting tenant rows. Run provisioning again after migrations so the final role ACL state is applied; future migrations must explicitly grant the exact runtime roles for every new relation.

## Required pre-production gates

1. Create an independently stored PostgreSQL backup and complete a restore test to a separate database/host. Do not reset or drop the customer database.
2. Capture before-state catalog evidence with a read-only admin/audit login: PostgreSQL version, role attributes/memberships, database/schema/table/sequence/type/function ownership, ACLs/default ACLs, RLS flags, policies, triggers, views, and pg-boss objects.
3. Run read-only integrity checks on a production-like copy: tenant references, null/ambiguous tenant links, orphan rows, mismatched composite-FK relationships, duplicate guild mappings, and queue/job references. Quarantine ambiguity for operator review; never guess row ownership.
4. Audit all global and non-tenant table access, including owner bootstrap, dashboard sessions, OAuth state, audit records, worker cleanup, backups and pg-boss. `runWithPlatformScope()` is not a database bypass; unresolved unscoped operations can fail closed under RLS.
5. Confirm pool limits and credential boundaries. Store the common and service-specific environment files with root ownership and restrictive modes; each unit should receive only its required database login, and only the migration one-shot may receive the migrator URL. Do not place secrets in logs, command-line arguments or SQL.
6. Apply role provisioning and migrations to the copy first, then run direct-login hostile-tenant tests with the actual restricted URLs. Compare row counts, object ownership, memberships and application behavior before scheduling a production maintenance window.
7. Plan deployment/rollback with a tested restore point and reviewed SQL. Migration `0007` validates composite tenant/server FKs and can scan/lock large tables; schedule accordingly. Migration `0008` changes policies and role assumptions. Do not disable RLS globally as an emergency shortcut.

## Native Ubuntu/systemd principle

Keep PostgreSQL reachable only over a private socket/network ACL. Keep HTTPS termination at the reverse proxy and do not expose PostgreSQL or worker ports publicly. Run migrations as a one-shot service, then start bot/dashboard/worker with their separate credentials. This architecture is supported by source configuration but has not been exercised on a real VPS in this work.

## Verification limits

The embedded cluster verified migrations, legacy upgrade, direct `guardian_app` login role attributes, GUC forgery rejection, tenant boundaries, signed context expiry/replay/revocation, and application/integration paths. It is not production evidence. No production role provisioning, customer-data scan, catalog inspection, upgrade, rollback or native Ubuntu deployment has occurred.
