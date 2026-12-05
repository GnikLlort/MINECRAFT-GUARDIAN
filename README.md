# Minecraft Guardian

Minecraft Guardian is a multi-tenant Discord community-management bot and web dashboard. It combines moderation, anti-abuse controls, community features, and externally hosted **Minecraft Java Edition** server monitoring. One deployment can serve multiple Discord guilds, each isolated as its own tenant.

> **Production status: not approved.** Tenant-isolation and database security work is implemented and covered by tests, but the production catalog/data review, role and queue ACL review, and restored-database upgrade/rollback rehearsal are still required. The owner/bootstrap flow is also a deployment blocker. Read [the security repair status](docs/SECURITY_REPAIR_STATUS.md) and [the database security deployment guide](docs/DATABASE_SECURITY_DEPLOYMENT.md) before attempting a production rollout. Passing tests is not production approval.

## What is included

| Component        | Responsibilities                                                                                                                                               |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/bot`       | Discord slash commands, moderation/security workflows, guild events, automod, and tenant-scoped runtime routing                                                |
| `apps/dashboard` | Next.js staff dashboard, Discord OAuth, tenant-aware administration, Minecraft configuration, community/security/analytics views, and member verification flow |
| `apps/worker`    | Scheduled Minecraft checks, expirations, notification retries, retention, and encrypted backups using pg-boss                                                  |
| `packages/*`     | Shared persistence, tenant permissions and entitlements, security, moderation, Minecraft monitoring, community, notifications, analytics, and backup services  |

The dashboard, bot, and worker use shared persisted backend services. Dashboard onboarding reports saved configuration progress; **a configured item is not proof that a Discord channel, bot permission, or external service is currently healthy**.

### Discord commands

The command registry includes:

- `/guardian` — show this tenant's plan, status, and enabled capabilities.
- `/help` and `/status` — discover commands available to you and view component health.
- `/mc list|status|check|history|incidents|add|remove` — view servers, run checks, review persisted check/incident history, and manage monitored servers. Add operations currently expose **Java Edition** only.
- `/moderation` and the preserved `/mod` command — warnings, timeouts, kicks/bans, case and warning lookup/management, appeals, purge, and slowmode.
- `/security` — owner-only lockdown, anti-raid status, quarantine, and verification review.
- `/ticket` — open, claim, close, and list support tickets.
- `/giveaway` — start, enter, list, end, and cancel giveaways.
- `/economy` — balances, daily/weekly rewards, transfers, shop, purchases, and permissioned adjustments.
- `/level` — rank and leaderboard.
- `/admin members|audit` — tenant-local staff roster and audit history. These are **not** platform-owner controls; platform administration remains separately restricted.

Authorization is checked on the server, and feature-dependent commands also check the tenant's central subscription entitlement. `/help` filters out commands the caller cannot use or the tenant's plan does not enable. Discord guild administrators do not receive platform-owner privileges or cross-tenant access.

Command registration is a separate operational step: run `pnpm commands:register` from the repository with the intended Discord application configuration. Use `--global` only when global registration is intended. Registration was **not** performed as part of the code/test work documented here.

### Minecraft monitoring

Monitoring is performed externally by the worker and bot using the Minecraft Java Server List Ping protocol. **No server-side Minecraft plugin is required.** Checks, incidents, maintenance windows, uptime history, and notification routing use persisted tenant-scoped data. Network destinations are validated and guarded against unsafe/private targets. A real live server check still depends on outbound reachability and the target server's configuration.

### Dashboard and backend areas

Existing dashboard/backend areas include Minecraft server configuration and history, moderation and cases, security and verification, notifications and delivery history, community features, analytics, audit/admin operations, tenant onboarding, and a platform-owner console. Tenant permissions, subscription plans, and feature entitlements are enforced by backend services rather than by UI visibility alone. See [the tenant-isolation model](docs/TENANT_ISOLATION_MODEL.md) and [the database role model](docs/DATABASE_ROLE_MODEL.md).

## Requirements

The supported deployment target is **native Ubuntu with systemd**; Docker is not required or part of the deployment procedure.

- Ubuntu 24.04 LTS (22.04 is also documented)
- Node.js 24 LTS and the repository-pinned pnpm version (`pnpm@12.26.0`)
- PostgreSQL 16, 17, or 18 (the test suite uses PostgreSQL 18)
- A public HTTPS hostname and reverse proxy for the dashboard
- A Discord application and bot; Cloudflare Turnstile is optional

See [Discord application setup](docs/DISCORD_SETUP.md) and the [native Ubuntu deployment guide](docs/DEPLOYMENT.md) for the full setup, service-account, systemd, environment, proxy, and upgrade procedures.

## Database security and deployment warning

The repository includes migrations `0000` through `0008`, including multi-tenant data migration, tenant-safe Minecraft references, and authenticated tenant database context. **Do not run migrations against production as a shortcut.** Review the pending migrations, provision separate runtime database roles using the protected procedure, validate database state and ACLs, and rehearse migration/restore/rollback against a representative restored copy first.

Production must use separate restricted database credentials for the dashboard, bot, worker, and migrator, plus the separately controlled auth database role and signed tenant-context key. Do not put privileged provisioning credentials in application environment files. The legacy `guardian-owner.service` and `pnpm bootstrap` path are not approved for use with restricted runtime credentials; owner bootstrap and first-tenant creation remain blockers. The migration unit is one-shot and should only be run after the rehearsal and security gates are approved.

Detailed procedures and threat-model material:

- [Security repair status and open gates](docs/SECURITY_REPAIR_STATUS.md)
- [Database security deployment and rehearsal](docs/DATABASE_SECURITY_DEPLOYMENT.md)
- [Database security audit](docs/DATABASE_SECURITY_AUDIT.md)
- [Database role model](docs/DATABASE_ROLE_MODEL.md)
- [Tenant isolation model](docs/TENANT_ISOLATION_MODEL.md)
- [Hostile-tenant test approach](docs/HOSTILE_TENANT_TESTING.md)
- [Multi-tenant migration report](docs/MULTI_TENANT_REPORT.md)

## Configuration

`.env.example` documents the application settings and is suitable as a **local development reference**, not as one shared production secrets file. The production guide describes protected per-service environment files and role-specific database URLs. Keep runtime, migration, and provisioning credentials separate and root-protected.

Important settings include:

| Setting                                                       | Purpose                                                                                 |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `APP_URL`, `APP_HOSTNAME`                                     | Public HTTPS dashboard origin and hostname; must agree                                  |
| `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `DISCORD_TOKEN` | Discord OAuth application and bot credentials                                           |
| `OWNER_DISCORD_ID`                                            | Immutable platform owner identity; does not grant tenant membership or access by itself |
| `SESSION_SECRET`                                              | Signs dashboard sessions; rotating it invalidates current sessions                      |
| `TENANT_CONTEXT_SIGNING_KEY`, `TENANT_CONTEXT_KEY_ID`         | Signed tenant context for the restricted database runtime roles                         |
| `BACKUP_ENCRYPTION_KEY`, `BACKUP_DIR`                         | Encryption key and destination for database backups; keep an off-host key copy          |
| `TRUST_PROXY_HOPS`                                            | Number of trusted reverse proxies in front of the dashboard                             |
| `DISCORD_GUILD_ID`                                            | Optional compatibility setting for legacy single-guild installations only               |

Generate secrets using the procedures in [the deployment guide](docs/DEPLOYMENT.md); do not reuse example values or commit secrets.

## Native Ubuntu operations

The operational guide covers installation, protected environment files, PostgreSQL role provisioning, the one-shot migration unit, systemd services, reverse proxy/TLS, backups, slash-command registration, and updates. Common commands after a deployment has passed its approval gates include:

```sh
systemctl status guardian-dashboard guardian-bot guardian-worker
journalctl -u guardian-bot -f
pnpm commands:register
pnpm backup:create
pnpm backup:list
```

`pnpm commands:register` and the backup CLI must be run from the repository with the appropriate environment and permissions. Do not start `guardian-owner.service`; do not run production migrations or upgrades until the security rehearsal and owner/bootstrap blockers are resolved. For detailed, approved sequencing, follow [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md), not a generic quick-start script.

Backups are encrypted and scheduled by the worker. Follow [the backup operations guide](infrastructure/backups/README.md) to verify, copy off-host, and restore them. Stop application writers before a restore.

## Local development and checks

Install workspace dependencies, configure a local PostgreSQL database, and create a local `.env` based on `.env.example`:

```sh
pnpm install
cp .env.example .env
pnpm dev:bot
```

Other application entry points are `pnpm dev:worker` and `pnpm dev:dashboard`. Local authentication bypass options, when used, must remain development-only; never enable them for a public deployment.

Repository checks:

```sh
pnpm typecheck
pnpm test:all
pnpm build
pnpm format:check
```

The integration suite provisions its own PostgreSQL test environment. The full formatting command covers the entire repository; changed files may also be checked selectively with Prettier.

### Latest verification recorded for this update

- Workspace and dashboard TypeScript checks passed.
- `pnpm test:all`: **616 tests passed across 40 files**.
- Prettier checks on the changed feature files and `git diff --check` passed.
- A fresh production dashboard build, live Discord command registration, live Minecraft probes, and an Ubuntu deployment were **not** performed for this update. No production database migration or service start was performed.

These results describe local automated verification only and do not close the production security gates above.

## Repository layout

```text
apps/            bot, worker, dashboard
packages/        shared, config, database, permissions, discord, security,
                 moderation, minecraft, community, notifications, analytics, backup
scripts/         migrations, security role checks/provisioning, backups, command registration
infrastructure/  systemd units, reverse-proxy examples, backup guidance
                 (Docker assets may remain in the repository but are not needed for deployment)
docs/            deployment, security, tenant isolation, compatibility, Discord setup, billing
tests/           unit and integration tests, including tenant/security boundaries
```
