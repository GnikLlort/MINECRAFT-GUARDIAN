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
  notifications/ delivery outbox with de-duplication keys, embed builders
  analytics/    read models for the dashboard and aggregation jobs
infrastructure/
  docker/       Dockerfiles + entrypoints
  caddy/        Caddyfile
  backups/      backup storage + helper scripts
docs/           guides
tests/          unit, integration, security, minecraft, community, deployment
scripts/        owner / backup / migrate / bootstrap CLIs (server console only)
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

## 3. Trust boundaries

| Boundary | Rule |
|---|---|
| Browser → Dashboard | Every Route Handler and Server Component treats input as untrusted. Session cookie (HttpOnly, SameSite=Lax, Secure in production) is validated server-side on each request; CSRF token + Origin check on every mutation; Zod validation; rate limiting; server-side authorization through the central permission service. |
| Dashboard → Discord | Bot token stays server-side. The dashboard performs Discord actions through the REST adapter after authorization. |
| Bot → Discord | discord.js handles rate limits and reconnects. Application permissions are enforced before any Discord action; Discord's own hierarchy and permissions still apply and are checked. |
| Worker → PostgreSQL | Jobs are idempotent, use unique de-duplication keys and guarded state transitions. |
| Owner identity | `OWNER_DISCORD_ID` is compared to the authenticated OAuth2 user ID only. It cannot be changed from the dashboard, a Discord command or an HTTP endpoint. |

## 4. Owner model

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
5. The owner cannot be demoted, banned, timed out or quarantined by the
   application. Automated moderation skips the owner identity.

## 5. Authentication and sessions

- Discord OAuth2 Authorization Code flow with the `identify` and
  `guilds.members.read` scopes.
- `state` is a single-use, server-stored value with a 10-minute expiry.
- The redirect URI is built from `APP_URL` and must match the Discord
  Developer Portal entry exactly.
- The access token is used once to read the user and guild member, then
  discarded. Only a SHA-256 hash of the session token is stored.
- Dashboard access requires guild membership **and** at least one application
  role (or the owner identity).
- Sessions expire (default 7 days, sliding), can be revoked individually or in
  bulk, and are invalidated on ownership change.

## 6. Verification pipeline

`GuildMemberAdd` → record join and account creation time → risk assessment →
restricted "New Member" role → DM with a one-time verification link →
`/verify` (Discord OAuth2, session bound to the link) → Cloudflare Turnstile
widget (`action=discord_verification`, `cdata=<verification session id>`) →
server-side Siteverify with an idempotency key, hostname/action/cdata checks,
freshness check and replay protection → risk re-assessment → grant the
Verified role, or quarantine / staff review according to policy. If Cloudflare
is unavailable the member stays restricted and the UI offers a retry.

## 7. Anti-raid and lockdown

Join, leave, ban and kick activity is tracked in sliding windows. Thresholds
are configurable (defaults: 5 joins / 10 s = warning, 10 joins / 10 s =
lockdown candidate). Lockdown is idempotent and uses an **explicit managed
overwrite model**: every overwrite the application creates is recorded with the
previous value for the same target and channel. Unlocking restores only those
recorded values, and only when the overwrite still equals what the application
applied (manual changes made during lockdown are preserved and reported).

## 8. Minecraft monitoring

- Java: Server List Ping over TCP with SRV resolution, VarInt framing, latency
  measurement, favicon, timeouts and malformed-response handling.
- Bedrock: NetherNet HTTP(S) `GET /v1/join` capability check (current default
  transport) and RakNet unconnected ping (legacy). `auto` probes both and takes
  the first valid answer.
- The state machine (`unknown → online ⇄ offline`) uses configurable failure
  and recovery thresholds, creates incidents idempotently, and separates
  worker health from server health. A crashed worker never marks servers
  offline.

## 9. Background jobs (pg-boss)

The worker (`apps/worker`) owns nine queues. Recurring queues use the
`singleton` policy, so two worker processes never run the same pass at once.
Handlers are idempotent and bounded by queue-level concurrency.

| Queue                   | Schedule (UTC)                 | What it does                                                                     |
| ----------------------- | ------------------------------ | -------------------------------------------------------------------------------- |
| `minecraft.dispatch`    | every `MONITOR_DISPATCH_SECONDS` | queues a check for every server that is due                                      |
| `minecraft.check`       | on demand                      | pings one server, records the check, opens or resolves the incident              |
| `moderation.expire`     | every 30 s                     | lifts expired timeouts and bans, expires old warnings                            |
| `security.expire`       | every 30 s                     | releases expired quarantines, expires verification links                         |
| `notifications.retry`   | every 30 s                     | retries notification deliveries that are still pending                           |
| `community.expire`      | every 30 s                     | ends due giveaways and polls, removes expired roles, sends scheduled announcements |
| `maintenance.prune`     | 03:17 daily                    | deletes expired sessions and states and old deliveries, attempts, events, checks |
| `backup.create`         | 03:40 daily                    | writes, verifies and records an encrypted backup                                 |
| `backup.prune`          | 04:05 daily                    | deletes backups past `BACKUP_RETENTION_DAYS`                                     |

A per-server `singletonKey` stops a second dispatcher from queueing the same
server while its previous check is still within the polling interval. The
schedules are mirrored in `scheduled_jobs`, and the worker publishes its own
liveness in `system_health`. The audit log is never pruned.

## 10. Data and retention

UUID primary keys, Discord snowflakes as `text`, `timestamptz` in UTC, foreign
keys, indexes on query paths, partial unique indexes for "one active" rows,
soft deletion for users/servers/cases, and an append-only trigger on
`audit_logs`. Retention policies are configurable: raw checks 90 days, uptime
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

## 11. Deployment

Docker Compose: `postgres`, `migrate` (one-shot), `bot`, `worker`, `dashboard`,
`caddy`. Only ports 80/443 are published. PostgreSQL is reachable only on the
internal network. Health checks and `restart: unless-stopped` are configured
for every long-running service.
