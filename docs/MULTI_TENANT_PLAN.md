> Status (2026-12-04): this plan has been executed. See
> [MULTI_TENANT_REPORT.md](MULTI_TENANT_REPORT.md) for what shipped, what was
> verified and what remains open. The plan below is kept as the design record.
>
> Revision: the platform console is read-only monitoring. It has no endpoint
> that suspends, re-plans, overrides, edits a plan or purges a tenant; those
> are operator SQL actions. An earlier draft of this plan assumed a management
> console.

# Multi-tenant transformation plan

Status: implementation plan produced before the change, kept in the repository as
the audit trail required by the specification.

## What exists today (inspected)

The application is a pnpm monorepo (`apps/bot`, `apps/dashboard`, `apps/worker`,
`packages/*`) backed by one PostgreSQL database. Every domain table stores a
Discord guild snowflake in `guild_id`, but the application assumes exactly one
guild: `DISCORD_GUILD_ID` is injected into every service at construction time,
and repositories such as `getCaseById(db, id)` do not filter by guild. The
single-guild assumption therefore lives in three places:

1. **Configuration** — `DISCORD_GUILD_ID` is required and passed to every
   service constructor.
2. **Repositories** — most queries are not scoped by guild; callers rely on the
   process being bound to one guild.
3. **Authentication** — login requires membership of the one configured guild
   and authorisation comes from the global `application_roles` table.

Working functionality that must be preserved: moderation cases/warnings/
punishments/appeals, automod, anti-raid and lockdown, verification + Turnstile,
Minecraft Java monitoring (status, incidents, maintenance, uptime), tickets,
leveling, economy, giveaways, polls, suggestions, events, starboard, role
reaction menus, scheduled announcements, notifications routing/outbox,
audit log, backups, health, setup wizard, owner bootstrap and the dashboard,
bot and worker processes.

## Target model

- `tenants` — one row per Discord guild, UUID primary key, unique `guild_id`,
  installation state, suspension state, lifecycle timestamps.
- `tenant_members` — the authoritative dashboard role of a Discord account in
  one tenant (`TENANT_OWNER`, `TENANT_ADMIN`, `TENANT_MODERATOR`,
  `TENANT_VIEWER`), with source (`discord_permission` or `manual`).
- `tenant_settings` — tenant-scoped key/value configuration, replacing the
  global `app_settings` rows for guild configuration.
- `plans`, `plan_entitlements` — configurable plans and their feature limits;
  no price or limit is hardcoded in application code.
- `tenant_subscriptions`, `tenant_feature_entitlements` — the plan a tenant is
  on plus per-tenant overrides, written by the operator via SQL.
- `tenant_audit_logs` and `tenant_integrations` — per-tenant audit and external
  integration records.
- Every tenant-owned table gains `tenant_id uuid NOT NULL` with an indexed
  foreign key. Global uniqueness constraints become tenant-scoped
  (`(tenant_id, name)`, `(tenant_id, discord_id)`, ...). `audit_logs` gains a
  nullable `tenant_id`, where NULL means a platform-level event, so the
  append-only log is not destroyed by a tenant deletion.

## Isolation strategy

Isolation is enforced in layers; no layer alone is trusted.

1. **Session → tenant**: the guild ID in a URL, API parameter or cookie is never
   trusted. The dashboard resolves the tenant from the session's selected
   tenant and re-checks the tenant membership row and the Discord guild list
   server-side.
2. **Application scope**: every request, bot event and background job runs in
   an explicit tenant scope (AsyncLocalStorage). Repository helpers require a
   tenant id and fail closed when none is present, so a forgotten scope cannot
   silently return another tenant's rows.
3. **Service composition**: tenant-scoped services (settings, Discord gateway,
   notification router, monitor, moderation, ...) are constructed per tenant
   from the tenant's guild id. No service holds a global guild anymore.
4. **Database**: `tenant_id` foreign keys plus PostgreSQL row-level security
   policies (see `0004_multi_tenant.sql`); the runtime still enforces checks
   because RLS is not a substitute for application authorisation.
5. **Authorisation**: a single tenant authorisation service maps tenant roles
   to permissions; the platform owner (`OWNER_DISCORD_ID`) is separate and can
   never be granted through tenant data.

## Migration approach

`0004_multi_tenant.sql` is additive and idempotent where possible:

1. Create the tenant tables, plans and default plan/entitlement rows.
2. Promote each existing `guild_config` row to a tenant. If more than one row
   exists (an inconsistent legacy state) the migration aborts instead of
   guessing.
3. Add nullable `tenant_id` columns to every tenant-owned table, backfill from
   the owning tenant (directly by `guild_id`, or through the parent case /
   server / ticket / poll / giveaway), then set `NOT NULL`.
4. Copy the existing `app_settings` rows to `tenant_settings` for the initial
   tenant, and existing `application_roles` rows to `tenant_members`.
5. Replace global unique indexes with tenant-scoped ones.
6. Create indexes and RLS policies.

No table is truncated. If a deployment has no `guild_config` row, no data is
assigned; the first tenant is created explicitly by bootstrap from
`DISCORD_GUILD_ID` (legacy single-guild mode) or by the Discord installation
flow (SaaS mode).

## Execution order

1. Schema + migration + tenant repositories.
2. Tenant scope (database helpers) and repository scoping.
3. Permissions: tenant roles, plans/entitlements enforcement.
4. Dashboard: sessions, server selection, install flow, per-tenant services,
   platform administration, onboarding, subscription and data controls.
5. Bot: multi-guild context registry and installation lifecycle.
6. Worker: tenant-aware jobs and per-tenant contexts.
7. Tests, typecheck, lint/format check, production build, documentation.
