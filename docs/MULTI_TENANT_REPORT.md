# Multi-tenant delivery report

Date: 2026-12-04. Branch: `arena/80624067-minecraft-guardian` (based on
`006d609`). This report separates what was **implemented and verified here**,
what is implemented but **was not exercised against live services**, and what
was **not implemented**. Nothing in this file claims a check that did not run.

## 1. Outcome

Minecraft Guardian is now a multi-tenant Discord SaaS: one deployment serves
many Discord servers, every guild that installs the bot becomes a tenant, all
tenant-owned rows carry a tenant id, requests run in a server-derived tenant
scope, the database additionally enforces row-level security for non-owner
connections, plans and entitlements are data, and the platform owner has a
read-only console to monitor every tenant, plan, usage, audit and job health.
The existing single-guild installation upgrades in place: migration `0004`
creates the initial tenant from `guild_config`, backfills every existing row,
migrates the owner and staff roles and copies the settings. No data is deleted
and no feature was rebuilt from scratch.

## 2. Requirement status

| #   | Requirement                                      | Status                                                                                                                           |
| --- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Multi-tenant architecture and isolation          | Implemented and tested (§3, §4)                                                                                                  |
| 2   | Public Discord OAuth2 bot install flow           | Implemented; unit/handler tested with a fake Discord API, not live-tested                                                        |
| 3   | Multi-server dashboard, switcher, analytics      | Implemented and tested (`dashboard-routes`, page build)                                                                          |
| 4   | Tenant onboarding wizard                         | Implemented; handler tested, not live-tested against Discord                                                                     |
| 5   | Database transformation + migrate existing guild | Implemented and tested (`migrations.test.ts`, `backup.test.ts`, `tenant-isolation.test.ts`)                                      |
| 6   | Five-level role model, server-side only          | Implemented and tested                                                                                                           |
| 7   | Several Java Minecraft servers per tenant        | Implemented and tested, slot limit enforced                                                                                      |
| 8   | Every existing feature isolated per tenant       | Implemented; the full pre-existing suite still passes                                                                            |
| 9   | Configurable plans and entitlements              | Implemented and tested; billing **integration only**                                                                             |
| 10  | Tenant-aware, idempotent jobs and limits         | Implemented and tested (`worker.test.ts`)                                                                                        |
| 11  | Platform owner console                           | Implemented and tested — **read-only monitoring** (tenants, plan matrix, usage, audit, job health); no tenant mutation endpoints |
| 12  | Privacy and security                             | Implemented and tested (see §5)                                                                                                  |
| 13  | No rebuild, keep working features and data       | Confirmed: all previous tests still pass, migration is additive                                                                  |
| 14  | Tests + typecheck + build                        | Ran; results in §6. Lint: none is configured (§6.5)                                                                              |
| 15  | Native Ubuntu VPS, Node 24, systemd, no Docker   | Implemented (units + guide); not started on a VPS here                                                                           |
| 16  | This report                                      | This file                                                                                                                        |

## 3. Data migration

Two hand-written migrations, in `packages/database/drizzle/`, both applied by
`pnpm db:migrate` (`scripts/migrate.ts`) and verified by the integration suite:

- **`0004_multi_tenant.sql`** (single transaction):
  1. Creates `plans` and `plan_entitlements` and seeds the four plan codes with
     `price_cents = NULL`. Contrary to drizzle-kit's ordering, the seed runs
     **before** the backfill so the initial tenant can get a free subscription.
  2. Creates the nine tenant tables and the tenant enums.
  3. Adds `tenant_id` to 52 pre-existing tables and replaces the globally
     unique constraints/indexes with per-tenant ones (composite primary keys
     where a natural key existed, partial unique indexes for "one active" rows).
  4. `DO $migration$` block: reads the single row of `guild_config`, inserts the
     tenant, backfills the 45 fully tenant-owned tables, assigns the legacy
     `application_roles` and `permission_assignments`, converts the highest
     legacy role per person into `tenant_members` (`TENANT_ADMIN`,
     `TENANT_MODERATOR`, `TENANT_VIEWER`), makes the legacy owner
     `TENANT_OWNER`, copies `app_settings` into `tenant_settings`, and starts a
     `free` subscription for the tenant.
  5. `SET NOT NULL` on all 52 columns, then composite keys, foreign keys and
     indexes.
  6. Makes `tickets.number` per tenant: drops the global sequence and unique
     constraint, adds a `BEFORE INSERT` trigger that assigns
     `MAX(number) + 1` for the row's tenant under a per-tenant advisory lock,
     and a unique index on `(tenant_id, number)`.
     The seven remaining tables (`dashboard_sessions`, `audit_logs`,
     `scheduled_jobs`, `destructive_action_approvals`, `notification_deliveries`,
     `application_roles`, `permission_assignments`) keep a nullable or specially
     handled tenant id by design: sessions may exist before a tenant is selected,
     the audit log must survive a purge, and the rest are platform-level or
     legacy-compatible.
- **`0005_tenant_rls.sql`**: enables row-level security and creates a
  `tenant_isolation` policy on every table with a `tenant_id`, plus a policy on
  `tenants`. Access is granted when `app.platform = 'on'` or when
  `tenant_id = current_setting('app.tenant_id')`; the policy also applies to
  `WITH CHECK`, so a scoped connection cannot write another tenant's row.

**Restore/backup compatibility**: the backup format is unchanged, the dumped
schema now has 67 public tables, and `backup.test.ts` restores a dump into a
fresh database and verifies the row counts, digests and sequence continuation.

**Legacy single-tenant compatibility** is deliberate and bounded:

- `requireTenantId()` falls back to the only live tenant when **exactly one**
  exists. With zero or several tenants an unscoped query throws
  `TenantContextError`.
- `SettingsRepository` reads the legacy `app_settings` row while the
  deployment still looks like a single-tenant installation.
- `AuthorizationService` falls back to `application_roles` in the same case.
- The dashboard and bot resolve the legacy guild from `DISCORD_GUILD_ID`.
  Remove that variable once every guild is installed through the dashboard.

## 4. Isolation: five layers

1. **Schema**: `tenant_id` on every tenant-owned row, composite keys and
   per-tenant unique indexes, foreign keys cascade on tenant deletion.
2. **Repository**: every tenant-owned query calls `requireTenantId(executor)`
   and filters on it; platform-wide helpers are named `listAll*` and only used
   by the platform console and the worker fan-out.
3. **Request scope**: `withServices` wraps every Route Handler and
   `requirePageSession` every page in `runWithTenant`; the tenant comes from
   `listAccessibleTenants(session)`, never from a request parameter. The
   `mg_tenant` cookie only selects among the tenants that account may access,
   and `/api/tenants/select` revalidates. Bot events and worker jobs enter the
   same scope.
4. **Authorization**: `AuthorizationService` resolves the role inside the
   tenant (`tenant_members`). Being the platform owner (`OWNER_DISCORD_ID`) is
   not a tenant role: inside a tenant the owner has exactly the permissions of
   their membership (or none), and `session.isOwner` only unlocks `/platform`.
   The owner bypass survives solely outside a tenant, for a legacy
   single-server installation. `guard()` refuses a suspended tenant before any
   handler runs.
5. **Row-level security** for any connection that is not the table owner
   (reporting roles, `psql`, future replicas), proven by
   `tests/integration/tenant-isolation.test.ts`: a non-owner role sees zero
   rows without `app.tenant_id`, one tenant's rows with it, cannot insert a row
   for another tenant, and sees everything with `app.platform = 'on'`.

## 5. Security changes

| Area                | Change                                                                                                                                                                                                                                                         |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Login               | Sign-in is public (required for the install flow); permissions come only from tenant membership and role. Unauthenticated dashboard routes answer 401, accounts without a tenant role 403.                                                                     |
| Tenant selection    | Server-side list of accessible tenants; a browser-supplied guild id is verified against it. Suspended tenants are refused on reads as well.                                                                                                                    |
| Install flow        | 32-byte single-use `state` stored hashed in the `mg_install` cookie, 10-minute expiry, purpose `bot_install`; the guild is verified with `GET /users/@me/guilds`; the installer and the guild owner get `TENANT_OWNER`; both audit trails are written.         |
| Discord permissions | Install requests 13 non-administrator flags (`bot applications.commands`); `Administrator` is never requested.                                                                                                                                                 |
| Roles               | `TENANT_OWNER/ADMIN/MODERATOR/VIEWER`, assignable roles exclude `TENANT_OWNER`; enforcement is server-side only, no UI-only checks.                                                                                                                            |
| Platform owner      | `OWNER_DISCORD_ID` remains immutable and environment-only; `/platform` is gated by `session.isOwner`. The owner sees every tenant's metadata there but gets **no** tenant dashboard access or tenant action without a membership; with one, that role applies. |
| Tenant-only powers  | Starting/releasing a lockdown, immunity from moderation and verification denial, and target-rank checks are scoped to the server's `TENANT_OWNER`, not to the deployment operator.                                                                             |
| Platform backups    | `GET/POST /api/admin/backups` are platform-owner only. A backup snapshots the whole cluster, so it is not a tenant permission.                                                                                                                                 |
| Read-only console   | `/platform` and its API expose GET only: tenant list/detail, plan matrix, job health, platform audit. The suspend, re-plan, override, plan-edit and purge handlers were removed; operator maintenance is SQL, not HTTP.                                        |
| Tenant export       | `GET /api/tenants/export` returns tenant metadata, members, settings, Minecraft servers and the last 100 audit rows as a JSON download.                                                                                                                        |
| Secrets             | Bot token, OAuth secret, session secret and backup key stay in the environment; no route serializes `Services`, so no token can appear in a response. Sessions store only the SHA-256 hash of the token.                                                       |
| Audit               | Tenant actions go to `tenant_audit_logs`; platform-owner logins and any operator action performed through the console go to `audit_logs`, with the platform audit feed at `/platform/audit`.                                                                   |
| Rate limits         | Keyed per account/address and per tenant-prefixed key, so one tenant cannot exhaust another's budget (tested).                                                                                                                                                 |
| Data deletion       | In-product deletion requests store `privacy.deletion_requested_at` in the tenant settings and are audited. The purge itself is an operator SQL action, not a dashboard control.                                                                                |

## 6. Verification — what actually ran

Environment: this Linux sandbox, Node **22.22.3** (the deployment target is
Node 24; the code uses no API newer than Node 22), pnpm 12.26 via corepack,
PostgreSQL 18.7 started by the test harness (`embedded-postgres`).

### 6.1 Type checking

```sh
corepack pnpm -s exec tsc --noEmit -p tsconfig.json   # clean
cd apps/dashboard && corepack pnpm -s exec tsc --noEmit # clean
```

The root `pnpm typecheck` script itself could not run here because it invokes
`pnpm --filter …` and this sandbox has no global `pnpm` shim; the two commands
it composes were run directly and both pass. (On a normal install with pnpm on
`PATH`, `pnpm typecheck` runs them.)

### 6.2 Unit tests

```sh
corepack pnpm -s test     # 13 files, 190 tests passed
```

### 6.3 Integration tests (real PostgreSQL, fake Discord)

```sh
corepack pnpm -s test:integration   # 21 files, 338 tests passed
```

Notable additions this round:

- `tests/integration/legacy-upgrade.test.ts`: starts a database at the
  pre-multi-tenant schema (`0000`–`0003`), inserts a legacy guild, owner,
  staff roles, `app_settings`, a moderation case and a Minecraft server, then
  applies `0004`/`0005` for real and asserts the tenant, backfill, role
  mapping, settings move, free subscription, NOT NULL columns and RLS
  policies.
- `tests/integration/tenant-isolation.test.ts` (12 tests): scope fail-closed,
  cross-tenant ticket/settings separation, scope mismatch, platform scope,
  per-tenant rate-limit keys, **RLS with a real non-owner role**, tenant
  uniqueness, and the **platform-owner boundary**: super-admin only outside a
  tenant, no permissions in a tenant without a membership, a viewer membership
  stays a viewer, and no rank over a higher-ranked member.
- `tests/community/tickets.test.ts`: per-tenant ticket numbering restarts at 1
  and continues per tenant.
- `tests/integration/dashboard-routes.test.ts` (58 tests): feature refused with
  402 when the plan switches it off, Minecraft slot limit enforced before
  creation, the platform console readable only by the owner and **without an
  editing endpoint** (the route files under `app/api/platform` are asserted to
  have no PATCH/DELETE), install/session/authorization regressions, and the
  cross-tenant boundary: an owner without membership gets 409/403 while
  `/platform` still works, the `mg_tenant` cookie cannot redirect a request to
  another tenant, and a viewer membership cannot ban.

### 6.4 Dashboard build

```sh
corepack pnpm --filter @guardian/dashboard build   # success, incl. /platform/plans
```

### 6.5 Lint / formatting

There is no ESLint in this repository by design (see
`docs/COMPATIBILITY.md` §3.1: TypeScript 7 has no JS compiler API for
`typescript-eslint`). The quality gate is `tsc` + Vitest + Prettier. On this
tree:

```sh
corepack pnpm -s exec prettier --check .   # 147 files would be reformatted
```

Those warnings are pre-existing: the baseline commit is not Prettier-clean
either (151 files at the start of this work). Formatting 147 unrelated files
would bury the review, so it was **not** mass-applied. The files created or
substantially changed for this work were formatted individually.

### 6.6 What did not run

- No Docker image build and no Compose stack (no Docker in the sandbox). The
  Docker files were left untouched.
- No systemd unit was started on a VPS; the units are packaged and documented.
- No live Discord OAuth2/install/gateway, no live Minecraft server, no live
  Turnstile, no payment provider.

## 7. Implemented and tested here

- Tenant schema, backfill migration, RLS migration, per-tenant uniqueness and
  ticket numbering.
- Tenant scope in repositories, dashboard Route Handlers, pages, bot events and
  worker jobs.
- Session → accessible tenants → active tenant → role resolution; server
  switcher cookie validation.
- Install start/callback handlers (fake Discord API), onboarding handlers,
  tenant export and deletion-request handlers.
- Platform console: read-only tenant list and detail (plan, usage, status,
  members, tenant audit), the plan feature matrix, audit feed and job health.
- Plan enforcement: feature gate (402), Minecraft slot limit (402), free plan
  on install.
- Worker fan-out with per-tenant failure isolation and preserved single-tenant
  result shapes.
- Bot per-guild runtime cache, install/removal handling, unknown-guild drop.
- Backups/restores against the new schema; CLI counts.
- Platform/tenant separation for write and read: no tenant access without a
  membership, tenant-relative lockdown and moderation immunity, and backups as
  an operator-only capability.

## 8. Implemented, not live-tested

- The real Discord install round-trip (`/api/install/start` →
  discord.com/oauth2/authorize → callback), including Discord's own responses
  for "already installed", cancel and missing permissions. The handler logic is
  covered with a fake Discord API and the state/guild checks are unit-tested.
- The onboarding wizard against a real guild (permission inspection, channel
  proposals, confirmed creation).
- Gateway behaviour with several guilds at once (`GuildCreate`,
  `GuildDelete`, per-guild runtime rebuild) — exercised only through unit-level
  fakes.
- Sending messages/embeds to real Discord channels from a tenant scope.
- Native deployment on a real Ubuntu VPS: systemd units, Caddy/nginx, TLS,
  real `systemd` restarts, journald logs.
- PostgreSQL 16/17 (the suite runs PostgreSQL 18), and RLS under a prepared
  statement pool configured with `force_custom_plan` (not needed with the
  session-level `set_config` used in the test).

## 9. Not implemented

- **Payments.** No provider, checkout, webhook, invoice, tax, proration,
  dunning or refunds; `tenant_subscriptions.source` has a `billing` value and
  `billing_customer_ref`/`billing_subscription_ref` columns, but nothing writes
  them. See `docs/BILLING.md`.
- **Plan price editing UI**: prices are `plans.price_cents` (SQL today).
- **Plan creation/archival UI**: repository functions exist, no console screen.
- **Tenant mutation from the dashboard**: suspend/restore, re-plan, per-tenant
  overrides and purge were removed on request. The console monitors only; the
  operations run from the server shell with SQL (`packages/database` helpers).
- **Automated trial expiry / scheduled plan downgrade.**
- **Distributed rate limiting** (the limiter is in-process per node).
- **Per-tenant job concurrency tuning** beyond the queue defaults.
- **Bedrock**: deliberately out of scope; Java servers only.
- **Bulk tenant export** (the export is per tenant, on demand).
- **Regenerated drizzle snapshots.** Migrations `0004`/`0005` are hand-written
  and correct; `drizzle-kit generate` would need the snapshots rebuilt before
  the next schema change. Use hand-written SQL until then.

## 10. Limitations and risks

- The application connects as the database owner, which bypasses RLS. RLS is a
  second layer for other connections, not the primary control; repository
  scoping is. Do not run the app as a superuser or grant it `BYPASSRLS`.
- The legacy single-tenant fallback (see §3) is intentionally permissive for an
  installation with exactly one tenant. Once a second tenant exists it turns
  off automatically; it cannot leak across tenants.
- In-process rate limiting and the in-memory tenant cache (`tenant-scope.ts`,
  5 s TTL) assume one application process per role, which matches the documented
  deployment. Running several dashboard replicas is fine for correctness
  (the cache is per process) but rate limits are then per replica.
- Tenant purge (an operator SQL action) is immediate and cascades. There is no
  "trash" period; the platform audit entry survives, the tenant's own audit
  trail does not.
- `prettier --check` is not clean on the tree (§6.5).
- Ticket numbers are assigned by a trigger; a bulk import that sets `number`
  explicitly bypasses it (by design, so restores keep their numbers).
- Self-hosting is the remaining trust boundary. The product no longer gives the
  platform owner power inside a tenant, but whoever holds the server shell, the
  bot token, `OWNER_DISCORD_ID` and the database can still change the code or
  data of any tenant. That is inherent to "one operator runs the deployment",
  not something an application check can remove.

## 11. Deploy and update

The full native procedure is [docs/DEPLOYMENT.md](DEPLOYMENT.md). Short form:

```sh
# once
sudo apt install -y postgresql nodejs git   # Node 24 (NodeSource), PostgreSQL 16+
sudo corepack enable && sudo corepack prepare pnpm@12.26.0 --activate
sudo useradd --system --home /opt/guardian --shell /usr/sbin/nologin guardian
sudo -u guardian git clone https://github.com/GnikLlort/MINECRAFT-GUARDIAN.git /opt/guardian
sudo -u guardian cp /opt/guardian/.env.example /opt/guardian/.env   # fill it in
sudo -u guardian bash -lc 'cd /opt/guardian && pnpm install --frozen-lockfile'
sudo -u guardian bash -lc 'cd /opt/guardian && pnpm --filter @guardian/dashboard build'
sudo install -m 0644 /opt/guardian/infrastructure/systemd/guardian-*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl start guardian-migrate guardian-owner
sudo systemctl enable --now guardian-bot guardian-worker guardian-dashboard
```

```sh
# update
sudo -u guardian bash -lc 'cd /opt/guardian && pnpm backup:create'
sudo -u guardian bash -lc 'cd /opt/guardian && git fetch --all && git checkout <tag>'
sudo -u guardian bash -lc 'cd /opt/guardian && pnpm install --frozen-lockfile'
sudo systemctl stop guardian-bot guardian-worker guardian-dashboard
sudo systemctl start guardian-migrate
sudo -u guardian bash -lc 'cd /opt/guardian && pnpm --filter @guardian/dashboard build'
sudo systemctl start guardian-bot guardian-worker guardian-dashboard
```

Upgrading a pre-multi-tenant installation is the same sequence plus keeping
`DISCORD_GUILD_ID` set for one release; `0004` performs the data migration and
`pnpm bootstrap` reconciles the owner. Take a backup first: migrations are
forward-only, and restoring the backup is the rollback path.

## 12. Where the work lives

| Area              | Files                                                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Tenancy core      | `packages/database/src/tenant-scope.ts`, `schema/tenant.ts`, `repositories/tenants.ts`                                               |
| Migrations        | `packages/database/drizzle/0004_multi_tenant.sql`, `0005_tenant_rls.sql`, `meta/_journal.json`                                       |
| Permissions       | `packages/permissions/src/authorization.ts`, `entitlements.ts`, `bootstrap.ts`                                                       |
| Dashboard tenancy | `apps/dashboard/src/server/{auth,http,page,route,install,context}.ts`, `routes/tenants.ts`                                           |
| Dashboard UI      | `app/(dashboard)/{servers,onboarding,settings/subscription,platform/**}`, `components/{OnboardingActions,TenantPrivacyActions}.tsx`  |
| Bot               | `apps/bot/src/runtime.ts`, `client.ts`, `index.ts`                                                                                   |
| Worker            | `apps/worker/src/{index,jobs,queues}.ts`                                                                                             |
| Deployment        | `docs/DEPLOYMENT.md`, `infrastructure/systemd/guardian-*.service`                                                                    |
| Docs              | `docs/{ARCHITECTURE,DISCORD_SETUP,COMPATIBILITY,BILLING,MULTI_TENANT_PLAN}.md`                                                       |
| Tests             | `tests/integration/{tenant-isolation,dashboard-routes,backup,cli,worker,auth,migrations}.test.ts`, `tests/community/tickets.test.ts` |
