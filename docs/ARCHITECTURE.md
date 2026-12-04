# Minecraft Guardian — Architecture

This document is the short architecture report produced before implementation
(Part 2 of the specification). The companion compatibility report is
[`COMPATIBILITY.md`](./COMPATIBILITY.md).

## 1. Shape of the system

A pnpm monorepo with three long-running applications, shared domain packages,
and one PostgreSQL database.

```
                         ┌──────────────────────────────┐
   Browser ───HTTPS───►  │ Caddy (TLS, headers, proxy)  │
                         └──────────────┬───────────────┘
                                        │
                         ┌──────────────▼───────────────┐        Discord REST
                         │ apps/dashboard (Next.js 16)  │◄──────────────────────► Discord API
                         │ OAuth2 · admin UI · verify   │
                         └──────────────┬───────────────┘
                                        │ SQL (internal network)
                         ┌──────────────▼───────────────┐
                         │ PostgreSQL 18 (Drizzle ORM)  │◄─── pg-boss schema (jobs)
                         └───┬──────────────────────┬───┘
                             │                      │
        ┌────────────────────▼─────┐         ┌──────▼─────────────────────┐
        │ apps/bot (discord.js)    │◄───────►│ apps/worker (pg-boss)      │
        │ Gateway · slash commands │  shared │ Monitoring · schedules     │
        │ events · automod         │   DB    │ backups · retention        │
        └────────────┬─────────────┘         └────────────┬───────────────┘
                     │                                     │
                     └──────────────► Discord API ◄────────┘
                                           │
                              Minecraft Java (TCP SLP) / Bedrock
                              (NetherNet HTTP + RakNet UDP)
```

One Discord guild is configured (`DISCORD_GUILD_ID`). There is no multi-tenant
layer; the internal structure stays modular so that modules can be disabled,
tested and replaced independently.

## 2. Workspace layout

```
apps/
  bot/          discord.js gateway client, slash commands, events, automod
  dashboard/    Next.js App Router administration panel + member verification page
  worker/       pg-boss background jobs (monitoring, schedules, backups, retention)
packages/
  shared/       logger, errors, ids, time, rate limiter, Discord gateway *port* types
  config/       zod environment validation per application
  database/     Drizzle schema, migrations, client, repositories (data access layer)
  discord/      discord.js REST adapter implementing the gateway port + OAuth2 client
  permissions/  owner identity, application roles, central authorization service
  security/     Turnstile, account age, risk engine, anti-raid, lockdown, verification
  moderation/   cases, warnings, escalation, punishments, appeals, automod rules
  minecraft/    Java SLP + Bedrock (NetherNet / RakNet) clients, state machine, uptime
  community/    tickets, giveaways, polls, suggestions, events, leveling, economy, starboard
  notifications/ category catalog, routing, delivery outbox, channel directory, server setup
  analytics/    read models for the dashboard and aggregation jobs
infrastructure/
  docker/       Dockerfiles + entrypoints
  caddy/        Caddyfile
  backups/      backup storage + helper scripts
docs/           guides
tests/          unit, integration, security, minecraft, community, deployment
scripts/        owner / backup / migrate / bootstrap / commands:register CLIs (server console only)
```

Dependency direction is strictly acyclic:

`shared → config → database → permissions → {security, moderation, community} → {notifications, analytics}`.
`discord` depends on `shared` + `config` only. `minecraft` depends on
`shared` + `database`. Applications depend on packages; packages never depend
on applications.

### Why a `discord` package

The domain packages must stay testable without a Discord connection, so they
depend on a narrow `DiscordGateway` **port** (plain TypeScript interfaces in
`packages/shared`). `packages/discord` provides the discord.js REST
implementation of that port plus the OAuth2 client. The bot, the dashboard and
the worker all use the same adapter, so a Discord action behaves identically no
matter which application triggers it, and unit tests inject an in-memory fake.

## 3. Tenancy

One deployment serves many Discord servers. A **tenant** is one Discord guild
(`tenants.id` is a UUID, `tenants.guild_id` the snowflake). Nothing in a
request may name a tenant that the session has not been granted access to.

**Request scope.** `packages/database/src/tenant-scope.ts` keeps the active
tenant in AsyncLocalStorage. `runWithTenant({tenantId, guildId}, fn)` wraps a
Route Handler (`withServices`), a page (`requirePageSession` →
`enterTenantScope`) and every worker job. Repositories call
`requireTenantId(executor)` and throw `TenantScopeError` when no tenant is
active, so an unscoped code path fails closed instead of reading another
tenant's rows. `runWithPlatformScope` is the only way to query across tenants,
and only the platform-owner routes and the worker fan-out use it.

**Where the tenant comes from.** The session is resolved by the server from
the cookies: the session token identifies the Discord account,
`listAccessibleTenants` derives the guilds that account may administer from
`tenant_members` only, and the `mg_tenant` cookie only selects among that
list. The platform owner is not special here. A browser-supplied
guild id is never used to authorize; `POST /api/tenants/select` revalidates
the choice against the same list before it sets the cookie. A suspended
tenant is refused with 403 on every route, including reads.

**Schema.** Migration `0004_multi_tenant.sql` adds `tenant_id` to the 45
tenant-owned tables (all `NOT NULL`, `ON DELETE CASCADE`), keeps
`audit_logs.tenant_id` unlinked so audit rows survive a purge, replaces
global unique constraints with per-tenant ones
(`economy_accounts(tenant_id, discord_id)`, `achievements(tenant_id, key)`,
`member_birthdays(tenant_id, discord_id)` as the composite key, …) and adds
the tenant tables:

| Table                         | Purpose                                                             |
| ----------------------------- | ------------------------------------------------------------------- |
| `tenants`                     | guild id, name, icon, owner, installation state, status, suspension |
| `tenant_members`              | `TENANT_OWNER/ADMIN/MODERATOR/VIEWER`, source, grant and revoke     |
| `tenant_settings`             | versioned settings per tenant (replaces the single `app_settings`)  |
| `tenant_subscriptions`        | plan, status, period, source, external reference                    |
| `tenant_feature_entitlements` | per-tenant overrides of a plan's features and limits                |
| `tenant_audit_logs`           | tenant-scoped audit trail                                           |
| `tenant_integrations`         | Discord/Minecraft/billing/webhook integration records               |
| `plans`, `plan_entitlements`  | configurable plans: price, interval and feature toggles             |

**Second layer: row-level security.** `0005_tenant_rls.sql` enables RLS with a
`tenant_isolation` policy on every table that has `tenant_id`, plus a policy on
`tenants` itself. The application connects as the table owner, which bypasses
RLS by design — the repositories' scoping is the primary control. The policies
protect every other connection: without `SET app.tenant_id`, or
`SET app.platform = 'on'`, no tenant row is visible or writable.

**Roles.** Platform Owner (`OWNER_DISCORD_ID`, immutable, exactly one) is an
installation-wide identity. Tenant roles are separate: `TENANT_OWNER` (4,
same permissions as the old guild owner), `TENANT_ADMIN` (3), `TENANT_MODERATOR`
(2) and `TENANT_VIEWER` (1). Assignable roles exclude `TENANT_OWNER`: ownership
of a tenant follows the Discord guild owner or the installer and is transferred
by them, not by an administrator. Enforcement is server-side only:
`AuthorizationService` resolves the role from `tenant_members` and falls back to
the legacy `application_roles` only for a legacy single-tenant installation.

**Install and onboarding.** `/api/install/start` issues a 32-byte `state`
(stored hashed, single use), redirects to Discord's authorize URL with
`scope=bot applications.commands` and 13 non-administrator permissions, and
`/api/install/callback` verifies the guild through `GET /users/@me/guilds`
before it records the installation. The installer becomes `TENANT_OWNER` (or
`TENANT_ADMIN` when they only administrate the guild), the guild owner becomes
`TENANT_OWNER`, a free subscription starts and both audit trails are written.
Already-installed, reinstalled, cancelled, invalid-state and missing-permission
cases each have a defined outcome. `/onboarding` then checks permissions,
proposes channels and roles and applies only what the owner confirms.

**Plans and entitlements.** `EntitlementService` resolves the active
subscription's plan, applies `tenant_feature_entitlements` overrides and
answers `hasFeature(feature)` and `limit(feature)`. Routes declare the feature
they need (`guard({feature: "tickets.support"})`) and over-limit actions raise
`402`. Prices and features live in the database, never in code; see
[docs/BILLING.md](BILLING.md).

## 4. Trust boundaries

| Boundary                   | Rule                                                                                                                                                                                                                                                                                                                      |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser → Dashboard        | Every Route Handler and Server Component treats input as untrusted. Session cookie (HttpOnly, SameSite=Lax, Secure in production) is validated server-side on each request; CSRF token + Origin check on every mutation; Zod validation; rate limiting; server-side authorization through the central permission service. |
| Dashboard → Discord        | Bot token stays server-side. The dashboard performs Discord actions through the REST adapter after authorization.                                                                                                                                                                                                         |
| Bot → Discord              | discord.js handles the gateway, rate limits and reconnects; every Discord mutation goes through the REST adapter. Application permissions are enforced before any Discord action; Discord's own hierarchy and permissions still apply and are checked.                                                                    |
| Worker → PostgreSQL        | Jobs are idempotent, use unique de-duplication keys and guarded state transitions.                                                                                                                                                                                                                                        |
| Owner identity             | `OWNER_DISCORD_ID` is compared to the authenticated OAuth2 user ID only. It cannot be changed from the dashboard, a Discord command or an HTTP endpoint.                                                                                                                                                                  |
| Platform console ↔ tenants | `/platform` manages tenancy (status, plan, entitlement matrix, purge) and never becomes a way into a tenant's dashboard, data or Discord server. Inside a tenant the platform owner needs a membership and is bound by that role; the owner bypass exists only outside a tenant.                                          |

## 5. Owner model

`OWNER_DISCORD_ID` identifies the **platform owner** — the operator of this
deployment, not the owner of any Discord server. Tenant ownership is a
separate, per-guild role (`TENANT_OWNER`).

The console is **read-only monitoring**. The platform owner sees every tenant
in `/platform` — plan, usage, status, members, tenant audit, job health, the
plan feature matrix and the platform audit trail — and cannot change another
server from the product: no suspend, re-plan, entitlement override, plan edit
or purge, and no route into a tenant's dashboard or Discord. Those operations
are performed from the server shell against the database. The console is
gated by `session.isOwner`; to open a tenant's dashboard the owner needs a
membership there, and that membership's role — not the owner flag — decides
what they may do. A server's own owner can start and release its lockdown, and
only that server's owner is protected from moderation; both checks are
tenant-relative.

1. `OWNER_DISCORD_ID` is validated at startup (Discord snowflake format).
   Production startup fails if it is missing or invalid.
2. Bootstrap (run by every application at startup, idempotent) creates the
   owner user record, assigns the immutable `OWNER` application role, verifies
   the stored record against the environment variable and writes an audit
   event.
3. If the database holds a different owner than the environment variable, the
   change is treated as an ownership transfer: the previous owner's `OWNER`
   role and sessions are revoked, the new owner is assigned, and the operation
   is audited. Restart or `pnpm owner:sync` performs it; nothing else can.
4. No first-visitor promotion exists. If the database has no owner, only the
   environment variable can create one.
5. Tenant-relative owner protection: the server's owner cannot be warned,
   timed out, kicked, banned or quarantined, and only they may change its
   lockdown. Automated moderation skips that identity. Outside a tenant
   (legacy single-server mode) the platform owner keeps these privileges.

## 6. Authentication and sessions

- Discord OAuth2 Authorization Code flow with the `identify` and
  `guilds.members.read` scopes.
- `state` is a single-use, server-stored value with a 10-minute expiry.
- The redirect URI is built from `APP_URL` and must match the Discord
  Developer Portal entry exactly.
- The access token is used once to read the user and guild member, then
  discarded. Only a SHA-256 hash of the session token is stored.
- Sign-in itself is public: any Discord account can authenticate, which the
  install flow needs. Without membership of a tenant and a tenant role, the
  session simply has no permissions and every dashboard route answers 403.
- The session records the accessible tenants and the active one. Permissions
  are computed from the active tenant's role, so switching servers switches
  the permission set; `POST /api/tenants/select` revalidates the choice against
  the accessible list.
- Sessions expire (default 7 days, sliding), can be revoked individually or in
  bulk, and are invalidated on ownership change and when a role is revoked.
- Mutations require the CSRF token (`mg_csrf` cookie echoed in the
  `x-csrf-token` header, compared with the value stored on the session) and an
  `Origin` header equal to `APP_URL`.
- `AUTH_DEV_BYPASS` adds a sign-in form that skips Discord for local work. It
  is refused in production by the configuration loader and by the service.

## 7. Verification pipeline

`GuildMemberAdd` → record join and account creation time → risk assessment →
restricted "New Member" role → DM with a one-time verification link →
`/verify` (Discord OAuth2, session bound to the link) → Cloudflare Turnstile
widget (`action=discord_verification`, `cdata=<verification session id>`) →
server-side Siteverify with an idempotency key, hostname/action/cdata checks,
freshness check and replay protection → risk re-assessment → grant the
Verified role, or quarantine / staff review according to policy. If Cloudflare
is unavailable the member stays restricted and the UI offers a retry.

The link in the direct message points at `/verify/<token>`, which exchanges the
token for an HttpOnly `mg_verify` cookie and redirects to `/verify`. Later
steps read only the cookie, so a page that merely knows the URL cannot submit
a CAPTCHA for the member.

## 8. Anti-raid and lockdown

Join, leave, ban and kick activity is tracked in sliding windows. Thresholds
are configurable (defaults: 5 joins / 10 s = warning, 10 joins / 10 s =
lockdown candidate). Lockdown is idempotent and uses an **explicit managed
overwrite model**: every overwrite the application creates is recorded with the
previous value for the same target and channel. Unlocking restores only those
recorded values, and only when the overwrite still equals what the application
applied (manual changes made during lockdown are preserved and reported).

## 9. Minecraft monitoring

- Java: Server List Ping over TCP with SRV resolution, VarInt framing, latency
  measurement, favicon, timeouts and malformed-response handling.
- Bedrock: NetherNet HTTP(S) `GET /v1/join` capability check (current default
  transport) and RakNet unconnected ping (legacy). `auto` probes both and takes
  the first valid answer.
- The state machine (`unknown → online ⇄ offline`) uses configurable failure
  and recovery thresholds, creates incidents idempotently, and separates
  worker health from server health. A crashed worker never marks servers
  offline.

## 10. Discord bot

`apps/bot` keeps a discord.js gateway connection for events and interactions
and uses the REST adapter for every action. Commands are declared once
(`apps/bot/src/commands`): the name, description and options sent to Discord,
the required application permission, a Zod schema for the option values and
the handler are defined together, so they cannot drift apart.

- `CommandRouter` checks the permission through `AuthorizationService` before
  it parses options or calls a service, and answers ephemerally unless a
  command opts in to a public reply. Application errors are shown; anything
  else becomes a generic message and a log entry.
- The interaction is deferred before the handler runs, so a slow command
  (a server ping, a bulk delete) cannot hit Discord's three-second limit.
- `default_member_permissions` is not set: the application role model decides
  who may run a command, and hiding commands from staff who hold the
  application permission but not the Discord one would be misleading.
- Lockdown is owner-only even for roles that hold `security.lockdown`, because
  it rewrites channel permissions for the whole server.

Commands: `/help`, `/status`, `/mod` (warn, timeout, untimeout, kick, ban,
unban, purge, slowmode, case, cases, case-reason, case-delete, warnings,
warning-remove, appeals, appeal-review), `/security` (lockdown, raid,
quarantine, release, review), `/mc` (list, status, check, add, remove),
`/ticket` (open, claim, close, list), `/giveaway` (start, enter, list, end,
cancel), `/economy` (balance, daily, weekly, transfer, shop, buy, adjust) and
`/level` (rank, leaderboard). `pnpm commands:register` publishes them.

Gateway events are normalised before they reach the domain code
(`apps/bot/src/events.ts`):

- `GuildMemberAdd` → raid detector, then the verification pipeline. The
  detector result is passed along as `joinedDuringJoinFlood`.
- `MessageCreate` → spam analyser and automod (only with the privileged
  message content intent), then the ticket transcript, then levelling XP. A
  deleted message earns nothing.
- `GuildMemberRemove` → the audit log decides whether it was a kick or a
  voluntary leave; `GuildBanAdd` → ban. All three feed the raid detector.
- A non-empty detector result extends one open `raid_incidents` row per type,
  alerts at most once per cooldown, and activates lockdown automatically when
  `autoLockdown` is on and the lockdown threshold is reached. Raid bookkeeping
  never blocks the primary handler.

The raid and spam windows live in the bot process. A restart clears them,
which is safe because the durable record is the incident row.

## 11. Web dashboard

`apps/dashboard` is a Next.js 16 App Router application with three audiences:

- **Platform owner** — `/platform`, `/platform/tenants/[id]`,
  `/platform/plans` and `/platform/audit`: read-only monitoring of every
  tenant — plan, usage, status, members, tenant audit, job health, the plan
  feature matrix and the platform audit trail. Gated by `session.isOwner`, not
  by a tenant role, and deliberately without mutation endpoints.
- **Staff** — server-rendered pages (`/`, `/moderation`, `/security`,
  `/minecraft`, `/minecraft/[id]`, `/community`, `/notifications`,
  `/notifications/history`, `/channels`, `/setup`, `/admin`) behind a session,
  plus a JSON API under `/api/*`. `/servers` is the server switcher and the
  entry point of the install flow, `/onboarding` the per-tenant setup wizard,
  and `/settings/subscription` shows the tenant's plan and expected entitlements.
- **Members** — the public verification page (`/verify`), which never needs a
  dashboard session.

**Layering.** `src/server/context.ts` builds the same services the bot uses
(`AuthService`, `AuthorizationService`, `ModerationService`,
`VerificationService`, `LockdownService`, `MinecraftMonitor`, the community
services and `AnalyticsService`) on top of the Discord REST adapter and the
OAuth2 client. The handlers in `src/server/routes/*.ts` are plain functions
over `Request`/`Response`; the files in `src/app/api/**/route.ts` only adapt
them to Next.js. The handlers therefore run unchanged in tests against a real
database and a fake Discord gateway.

**Authorization.** Every handler calls `guard()`, which authenticates the
session cookie, resolves the tenant, requires `dashboard.view` for that
tenant, checks the permission the action needs and, for mutations, the
`Origin` header and the CSRF token. Tenant-optional routes (`/servers`,
onboarding, install, `/platform`) skip the tenant requirement, never the
permission check. The mapping that matters:

| Action                                                              | Permission                                   |
| ------------------------------------------------------------------- | -------------------------------------------- |
| warn                                                                | `moderation.warn`                            |
| timeout, untimeout                                                  | `moderation.timeout`                         |
| kick                                                                | `moderation.kick`                            |
| ban, unban                                                          | `moderation.ban`                             |
| verification settings                                               | `verification.manage`                        |
| raid settings                                                       | `raid.manage`                                |
| quarantine release, member review                                   | `security.quarantine`, `verification.manage` |
| other security settings                                             | `security.manage`                            |
| lockdown                                                            | `security.lockdown`, then owner-only         |
| role assignment, permission overrides                               | `administrators.manage` (owner only)         |
| backups                                                             | `backups.manage`                             |
| notification routes, history, channel directory                     | `channels.manage`                            |
| server setup, channel create / rename / visibility                  | owner only                                   |
| add, change, delete, check a Minecraft server; schedule maintenance | owner only                                   |

Revoking a role also revokes that account's sessions. A restore is not
exposed over HTTP; it stays a console operation.

**Sessions and CSRF.** `mg_session` is HttpOnly, `SameSite=Lax` and `Secure` in
production, and only its hash is stored. `mg_csrf` is readable by the
dashboard's own scripts; `ActionButton` and `src/lib/api.ts` send it as
`x-csrf-token`. Login and the OAuth callback are rate-limited per client
address, which requires `TRUST_PROXY_HOPS` to match the number of proxies in
front of the application. Authenticated mutations are rate-limited per account
and address as well (`mutationRateLimiters` in `src/server/request.ts`), and a
channel ID sent by the browser is never trusted: it is checked against the live
guild before it is stored.

**Health.** `GET /api/health` needs no session. It answers 200 with the
database round-trip time, or 503 when the database is unreachable, and is what
the container health check calls.

**Build.** The dashboard is built with `next build --webpack` and
`experimental.extensionAlias`, because the workspace packages import their
TypeScript sources through `./file.js` specifiers, which Turbopack does not
remap. `pg`, `pino` and `discord.js` stay server-external and the output is
`standalone`.

## 12. Background jobs (pg-boss)

The worker (`apps/worker`) owns nine queues. Recurring queues use the
`singleton` policy, so two worker processes never run the same pass at once.
Handlers are idempotent and bounded by queue-level concurrency.

| Queue                 | Schedule (UTC)                   | What it does                                                                       |
| --------------------- | -------------------------------- | ---------------------------------------------------------------------------------- |
| `minecraft.dispatch`  | every `MONITOR_DISPATCH_SECONDS` | queues a check for every server that is due                                        |
| `minecraft.check`     | on demand                        | pings one server, records the check, opens or resolves the incident                |
| `moderation.expire`   | every 30 s                       | lifts expired timeouts and bans, expires old warnings                              |
| `security.expire`     | every 30 s                       | releases expired quarantines, expires verification links                           |
| `notifications.retry` | every 30 s                       | retries notification deliveries that are still pending                             |
| `community.expire`    | every 30 s                       | ends due giveaways and polls, removes expired roles, sends scheduled announcements |
| `maintenance.prune`   | 03:17 daily                      | deletes expired sessions and states and old deliveries, attempts, events, checks   |
| `backup.create`       | 03:40 daily                      | writes, verifies and records an encrypted backup                                   |
| `backup.prune`        | 04:05 daily                      | deletes backups past `BACKUP_RETENTION_DAYS`                                       |

Every job that touches tenant data is wrapped in a tenant scope. The
dispatcher groups due Minecraft servers by tenant, queues one message per
server carrying `{serverId, tenantId, guildId}` and resolves both from the
database when they are missing, so a replayed old payload still lands in the
right tenant. Global queues (`maintenance.prune`, `backup.*`) run in platform
scope, prune per tenant without ever crossing tenants, and continue with the
next tenant when one fails: `forEachTenant` returns `{tenants, failed}` and a
single broken tenant cannot block the others. Single-tenant deployments get
the historical flat result shape.

A per-server `singletonKey` stops a second dispatcher from queueing the same
server while its previous check is still within the polling interval. The
schedules are mirrored in `scheduled_jobs`, and the worker publishes its own
liveness in `system_health`. The audit log is never pruned.

## 13. Data and retention

UUID primary keys, Discord snowflakes as `text`, `timestamptz` in UTC, foreign
keys, indexes on query paths, partial unique indexes for "one active" rows,
soft deletion for users/servers/cases, and an append-only trigger on
`audit_logs`. Tenant ticket numbers are assigned per tenant by a
`BEFORE INSERT` trigger (`MAX(number) + 1` under a per-tenant advisory lock,
unique on `(tenant_id, number)`), so numbering restarts at 1 for each server
and does not leak another tenant's volume. Retention policies are configurable: raw checks 90 days, uptime
aggregates and incidents long-term, verification attempts limited, ticket
transcripts configurable.

Backups (`packages/backup`, `pnpm backup:*`) are logical dumps of the `public`
schema taken in one read-only repeatable-read transaction. A file starts with
the manifest, then holds one chunk per table in foreign-key order, and ends
with a footer of row counts and SHA-256 digests. Every chunk is compressed and
encrypted with AES-256-GCM, with the chunk type and sequence number
authenticated so chunks cannot be reordered or swapped. A restore verifies the
file, refuses a backup whose schema differs from the live database, and
replaces every table in a single transaction.

## 14. Deployment

The supported production deployment is native (Ubuntu, Node 24, PostgreSQL,
systemd, reverse proxy); [docs/DEPLOYMENT.md](DEPLOYMENT.md) is the guide and
`infrastructure/systemd/` holds the units. Docker is optional and is not
required by anything in the application.

`infrastructure/docker/compose.yaml` runs six services on one host:

| Service     | Image                | What it runs                                                                     |
| ----------- | -------------------- | -------------------------------------------------------------------------------- |
| `postgres`  | `postgres:18-alpine` | PostgreSQL 18.7 with the `pgdata` volume                                         |
| `migrate`   | app image            | `scripts/migrate.ts` once; every other service waits for it to exit successfully |
| `bot`       | app image            | `apps/bot/src/index.ts`                                                          |
| `worker`    | app image            | `apps/worker/src/index.ts`, with the `backups` volume                            |
| `dashboard` | dashboard image      | the standalone Next.js server, with the `backups` volume                         |
| `caddy`     | `caddy:2-alpine`     | automatic HTTPS and the reverse proxy                                            |

Only Caddy publishes ports (80, 443 and 443/udp for HTTP/3). PostgreSQL, the
bot, the worker and the dashboard are reachable on the `guardian` bridge
network only. Every long-running service uses `restart: unless-stopped`.

**Images.** `infrastructure/docker/Dockerfile` has two targets:

- `app` — bot, worker and the console scripts. The packages ship TypeScript
  sources, so the image holds the sources and the production dependency tree
  (`pnpm install --frozen-lockfile --prod --filter '!@guardian/dashboard'`).
  The root package lists the runtime dependencies of the console scripts
  under `dependencies`, which keeps the test tooling out of the image. The
  entry points run as `node --import tsx <entry>`, so the application is PID 1
  and receives `SIGTERM` directly.
- `dashboard` — `pnpm --filter @guardian/dashboard build`, then the standalone
  output plus `.next/static`. It contains no package manager and no sources.

Both images run as the unprivileged `node` user. `PORT` and `HOSTNAME` are set
for the standalone server; Docker replaces `HOSTNAME` with the container name
at run time, so Compose sets it back to `0.0.0.0`.

**Configuration.** Every service reads the repository-root `.env` through
`env_file`; `.env.example` documents each variable. The proxy gets only
`APP_HOSTNAME` and `DASHBOARD_PORT` through Compose interpolation, so the
secrets in `.env` never enter the container that faces the internet. Compose
must therefore be run with `--env-file .env`.

**Proxy.** `infrastructure/caddy/Caddyfile` serves one site,
`{$APP_HOSTNAME}`, with automatic HTTPS and HTTP-to-HTTPS redirection. The
upstream is a dynamic `A` lookup of the `dashboard` service, so a recreated
container with a new address is picked up without restarting Caddy. Caddy sets
`X-Forwarded-For`; the dashboard reads the last entry as the client address
because `TRUST_PROXY_HOPS` is 1. Request logging is disabled: `/verify/<token>`
is a capability URL and must not be written to a log.

**Health checks.** The bot and the worker expose `/healthz` and `/readyz` on
their health ports; Compose polls `/readyz`. The dashboard answers
`GET /api/health`. PostgreSQL is checked with `pg_isready` over TCP, because
the entry point runs a temporary server on the Unix socket while it
initialises. `migrate` must exit with code 0 before the bot, the worker and
the dashboard start.

**Storage.** Four volumes: `pgdata` at `/var/lib/postgresql` (PostgreSQL 18
keeps `PGDATA` in `/var/lib/postgresql/18/docker`), `backups` at
`/var/lib/minecraft-guardian/backups`, and Caddy's `caddy_data` and
`caddy_config`. `infrastructure/backups/README.md` describes the backup
schedule, off-host copies and the bind-mount alternative.

**Upgrades.** Migrations are forward-only and are applied by the `migrate`
service before the new containers start. After pulling a new revision, run
`docker compose … run --rm migrate` and then `docker compose … up -d --build`;
the README has the full commands.

**Verification status.** No image was built in the development sandbox,
because Docker is not available there. The stages were reproduced on the host
instead: a manifest-only `pnpm install --frozen-lockfile` with and without
`--prod`, every entry point started from the resulting trees, and a production
dashboard build whose standalone server was started and probed over HTTP.

## 15. Notifications and channels

### Categories

Every notification the application can send belongs to exactly one category
(`packages/notifications/src/categories.ts`, ids such as `security.raid_alert`
or `minecraft.offline`). A category is the unit the dashboard configures: one
destination channel and one switch. Categories in the security, moderation and
ticket groups are _sensitive_: they may only be routed to a channel ordinary
members cannot read.

### Routing

`NotificationRouter` resolves the destination of every notification:

1. A saved route decides. A route that is switched off sends nothing; a route
   without a channel sends nothing either. There is no fallback once a
   category has been configured.
2. A category that was never configured uses the `fallbackChannelId` the
   producer passes (the legacy setting of the feature, or the channel of the
   entity the event belongs to). A producer may also pass `channelOverride`
   (a server's own channel), which wins over everything while the category is
   unconfigured.
3. With no destination at all, a sensitive category is recorded as _skipped_
   so the gap is visible in the history; the others are dropped.

Routes are cached for five seconds, so a change made in the dashboard takes
effect without restarting the bot or the worker.

### Delivery

`NotificationService` is an outbox in `notification_deliveries`. `reserve`
claims the de-duplication key (a unique index) inside the caller's transaction,
so an incident and its notification are committed together and a check can
never be retried into a second alert. `deliver` leases the row for 60 seconds
and posts it through the Discord gateway port. A transient failure (rate limit,
network, 5xx) leaves the row pending with a backoff of 10 seconds to 15
minutes; a deleted channel, a missing permission or an invalid payload fails
it immediately. The worker's `notifications.retry` queue retries pending rows
every 30 seconds, and the history page can retry one row by hand. The message
payload is stored for delivery but never returned by the API.

### Dashboard

| Page                     | What it does                                                                                                                                          |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/notifications`         | One row per category: switch, destination, test, reset. Shows which channels the bot can post in and why a channel cannot be used.                    |
| `/notifications/history` | Every delivery with status, attempts and error; filters by category, status and date; manual retry.                                                   |
| `/channels`              | Every text channel with its visibility, the bot's access and the categories routed to it. The owner can create, rename and apply a visibility preset. |
| `/setup`                 | Automatic Server Setup (owner only).                                                                                                                  |
| `/minecraft/[id]`        | One server: status, daily uptime, incidents, recent checks, maintenance windows and, for the owner, its settings.                                     |

### Automatic Server Setup

`ServerSetupService` never changes Discord before the owner has seen a plan
and confirmed it. `plan` only reads the guild; `createDraft` stores the
owner's choices; `confirm` records the approval; `apply` performs the work.
Applying is resumable and idempotent: finished items are verified instead of
repeated, a channel that already exists is adopted rather than duplicated, and
at most one run per guild can be in progress. Nothing is ever deleted, the
permission overwrites of a reused channel are left untouched unless the owner
approves the preset, and a sensitive category is never linked to a public
channel. Every step is written to the audit log (`channel_setup.*`,
`channel.*`).

### Minecraft

Each server can have its own channel per event (offline, recovery, monitoring
error, maintenance); an event without one uses the server's default channel,
and a server without one uses the category destination. The status of a server
only ever changes as the result of a check that actually ran: the check takes a
row lock, writes the check, the incident and the notification in one
transaction, and delivers after the commit. Dedupe keys (`offline:<incident>`,
`recovery:<incident>`, `maintenance:started:<window>`, …) make every alert
at-most-once.

### Starboard

The bot listens for reactions (`GuildMessageReactions`, a standard intent).
When the configured emoji reaches the threshold, the message is posted to the
starboard category once; the author's own star and bot reactions do not count.
The feature is off until `community.config.starboard.enabled` is set.
