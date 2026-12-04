# Minecraft Guardian — Compatibility report

Researched on 2026-12-03 against the primary sources listed in the
specification. Versions are pinned in `pnpm-lock.yaml`.

## 1. Selected versions

| Component | Version | Why this version |
|---|---|---|
| Node.js | 24 LTS (containers) | Required runtime. Local development also works on 22.12+. |
| TypeScript | 7.0.2 | Current stable (native `tsc`). Strict mode. |
| discord.js | 14.28.1 | Current stable v14; no v15 exists. Node ≥ 18. |
| Next.js | 16.5.0 | Current stable App Router release; supports TypeScript 7 through the CLI type-checker. |
| React | 19.3.1 | Required by Next.js 16. |
| Tailwind CSS | 4.3.5 | Current stable v4 with `@tailwindcss/postcss`. |
| Drizzle ORM | 0.45.4 | Current stable. v1.0 is still RC/beta and was deliberately not used. |
| drizzle-kit | 0.31.11 | Matching stable migration tool. |
| pg | 8.23.1 | node-postgres driver used by Drizzle and pg-boss. |
| pg-boss | 12.40.1 | Current stable; requires Node ≥ 22.12 and PostgreSQL ≥ 13. |
| PostgreSQL | 18 (development and tests) | Current stable major; 16, 17 and 18 are supported in production. |
| Zod | 4.6.7 | Current stable v4. |
| Pino | 10.4.0 | Structured JSON logging. |
| Vitest | 5.1.2 | Current stable; Node 22.12 / 24. |
| tsx | 4.23.15 | Runs the TypeScript sources of bot/worker/scripts without a build step. |
| Caddy | 2-alpine | Automatic HTTPS, reverse proxy. |

## 2. Deployment baseline

The multi-tenant deployment target is a native Ubuntu 24.04 LTS VPS: Node.js
24 LTS, pnpm 12.26, PostgreSQL 16+, systemd and a reverse proxy
([docs/DEPLOYMENT.md](DEPLOYMENT.md)). Docker is optional; the Compose files
remain for development and for operators who prefer them, and nothing in the
application requires a container runtime.

Requirements that come from the tenancy work:

| Requirement              | Why                                                                                          |
| ------------------------ | -------------------------------------------------------------------------------------------- |
| PostgreSQL ≥ 16          | `gen_random_uuid()`, row-level security policies, `ON CONFLICT` and partial indexes.          |
| Node.js 24 LTS           | `AsyncLocalStorage` request scoping, `node:test`-free test runner, Next.js 16.                |
| Role is database owner   | The application connects as the owner so RLS does not apply to it; repository scoping is the primary control. RLS protects every other connection. |
| `TRUST_PROXY_HOPS` matches the proxy chain | Rate limiting and audit rows key on the client address.                     |

Java Minecraft servers only: Bedrock is not supported, and the install flow
does not ask for permissions that would be used for it.

## 3. Decisions that deviate from the obvious choice (and why)

### 2.1 TypeScript 7 and no ESLint

TypeScript 7.0 ships the native compiler but **no JavaScript compiler API**.
`typescript-eslint` requires that API, so it cannot run against TS 7, and
`eslint-config-next` depends on it. Next.js 16.5 type-checks with the
project-local `tsc` CLI by default, which is exactly what TS 7 provides, so
`next build` works unmodified.

Decision: use `tsc` (strict) + Vitest + Prettier as the quality gate and do not
install ESLint. The alternative (pinning TypeScript 6 through
`@typescript/typescript6` only to keep ESLint) would run an older compiler for
a linter that adds little beyond strict type-checking in this codebase. This is
a documented, deliberate omission, not a missing step.

### 2.2 No ESLint `next lint`

`next lint` was removed in Next.js 16. See 2.1.

### 2.3 `tsx` instead of a compiled `dist`

Packages export their TypeScript sources; `tsx` runs the bot, worker and
scripts, and Next.js compiles the packages through `transpilePackages`. This
keeps a single source of truth and removes a build-order failure mode. Type
safety is still enforced by `tsc --noEmit` in CI and by `next build`.

### 2.4 No Minecraft protocol library

No maintained Node.js library supports the current Bedrock transport (see
§4). `minecraft-protocol` is a full Java protocol implementation whose status
helper is heavier than the 60 lines of Server List Ping this project needs, and
it does not implement NetherNet. The status clients are therefore implemented
in `packages/minecraft` and tested against protocol-level mock servers
(`tests/minecraft`).

## 4. Discord API

- discord.js 14.28.1 targets REST API v10 and the current Gateway.
- **Gateway intents** (only what is required):
  - `Guilds`, `GuildMembers` (privileged — join/leave detection and member
    management), `GuildMessages`, `GuildModeration`.
  - `MessageContent` (privileged) is **optional** and controlled by
    `DISCORD_ENABLE_MESSAGE_CONTENT_INTENT`. Without it the bot cannot read
    message text; content-based automod rules are skipped and the bot says so
    in `/bot diagnostics`. Metadata-only protections (flood, mention counts)
    keep working.
  - Presence, reactions, invites, webhooks and AutoMod events are **not**
    used.
- **OAuth2**: Authorization Code grant, scopes `identify` and
  `guilds.members.read`. The token endpoint accepts only
  `application/x-www-form-urlencoded`. The client secret is sent with HTTP
  Basic authentication (`client_secret_basic`).
- Command limits respected: ≤ 25 subcommands per command, ≤ 25 options per
  subcommand, option names ≤ 32 characters, descriptions ≤ 100 characters.
- `MESSAGE_CONTENT`, `GUILD_MEMBERS` must be enabled in the Developer Portal
  (see `docs/DISCORD_SETUP.md`).

## 5. Minecraft protocol compatibility

### 4.1 Java Edition — supported

Server List Ping (1.7+): handshake → status request → JSON response →
ping/pong latency. Implemented with SRV resolution, custom ports, IPv4/IPv6,
timeouts, response-size limits and malformed-response classification.
Servers with `enable-status=false` are reported as `status_disabled` (offline
with an explicit reason), never as a generic failure.

### 4.2 Bedrock Edition — two transports, documented limits

Research (Mojang's *NetherNet HTTP Signaling — Partner Onboarding Guide*,
minecraft.wiki, Open Collaboration, Geyser/Cloudburst notes):

- NetherNet (WebRTC) became the **default transport for Bedrock Dedicated
  Server in 26.50** (15 Sep 2026). In **26.60** (27 Oct 2026) RakNet was
  deprecated and the server's warning became an error; the 26.60 client no
  longer connects over RakNet.
- Status query for NetherNet: `GET {serverUrl}/v1/join` on the server-port
  **TCP** socket. `2xx` + `application/json` means NetherNet is available and
  the body carries `name`, `protocol`, `version`, `level`, `players`,
  `maxPlayers`, `gameType`. A non-2xx answer means NetherNet is not supported.
- Legacy RakNet: unconnected ping `0x01` over **UDP** → unconnected pong
  `0x1c` with the semicolon-delimited MOTD string. Reports from late 2026 show
  that recent BDS builds forced to `transport=raknet` answer with a bare
  33-byte pong that has **no MOTD string**; such answers are classified as
  `unsupported_protocol`, not as "online".

Implemented transports: `auto` (default; probes NetherNet and RakNet
concurrently, first valid answer wins), `nethernet`, `raknet`.

| Bedrock release / setup | Status query support |
|---|---|
| BDS ≥ 26.50 with `transport=nethernet` (default) | Supported via NetherNet HTTP. |
| BDS < 26.50 or `transport=raknet` with MOTD pong | Supported via RakNet UDP. |
| BDS ≥ 26.60 forced to `transport=raknet` (bare pong) | Reported `unsupported_protocol`; not claimed online. |
| Geyser / Cloudburst Network with NetherNet signalling | Supported when the HTTP signalling port is reachable. |
| NetherNet External Signaling (NXS) providers | Not probed; the provider's status endpoint is not part of the documented `/v1/join` contract. Configure the game's own signalling address or `raknet` explicitly. |

Limitations that are disclosed rather than hidden:

- The NetherNet status response has **no player sample and no favicon**.
  Player counts and latency are provided; the player list is not.
- Latency for NetherNet is the HTTP round-trip to the signalling port, not the
  WebRTC gameplay path.
- The project does **not** open a WebRTC/NetherNet gameplay connection and
  therefore cannot verify that a server accepts players, only that it answers
  the documented capability check.
- A reverse proxy in front of the signalling port may answer `502`/`503` when
  the game server is down. Those answers are treated as offline
  (`proxy_error`), and a proxy that returns `200` for a dead server cannot be
  detected by any status protocol.

### 4.3 Verification performed

Automated protocol tests run against local mock servers (Java TCP, RakNet UDP,
NetherNet HTTP) covering: online, offline/refused, timeout, DNS failure,
custom port, SRV resolution, malformed responses, unsupported protocol, bare
pong, recovery after outage and worker failure. No public Minecraft server was
reachable from the build sandbox, so **no live-server validation was
performed**; this is stated in the final report as well.

## 6. Database and migrations

- Drizzle ORM 0.45.4 with `drizzle-kit generate` producing versioned SQL
  migrations under `packages/database/drizzle`. Migrations are applied by
  `pnpm db:migrate` (a dedicated one-shot container in Compose) and are
  forward-only; no migration drops or overwrites production data.
- pg-boss 12 installs its own `pgboss` schema and is independent of the
  application schema.
- Verified against PostgreSQL 18.7 (embedded instance used by the integration
  suite). PostgreSQL 17 is supported by the same migrations.

## 7. Container images

- `node:24-alpine` for the app image (bot, worker, migration job) and the
  dashboard image; `postgres:18-alpine` for the database; `caddy:2-alpine` for
  the proxy. The tags are not pinned to a digest.
- `postgres:18-alpine` sets `PGDATA=/var/lib/postgresql/18/docker` and declares
  `/var/lib/postgresql` as its volume, so the data volume is mounted there and
  not at `/var/lib/postgresql/data`.
- Backups do not use `pg_dump`: the worker streams a logical dump through the
  `pg` driver, so the app image contains no PostgreSQL client tools.
- No image was built in the build sandbox (Docker is unavailable there). The
  Dockerfile stages were reproduced on the host instead: a manifest-only
  `pnpm install --frozen-lockfile` with and without `--prod`, every entry
  point started from the resulting trees, and a production dashboard build
  whose standalone server was probed over HTTP.

## 8. Security advisories and maintenance status

- pnpm's supply-chain policy is enabled (minimum release age); only two
  explicitly reviewed packages are excluded from it.
- Lifecycle scripts are blocked by default; only `esbuild` and the embedded
  PostgreSQL test binary are approved.
- `pg-boss` is maintained by a single author; this is a maintenance risk that
  is mitigated by the small surface used (create queue, send, work, schedule)
  and by the dead-letter queue.
- Drizzle ORM v1.0 was not adopted because it is still pre-release.

## 9. Local verification environment

The build sandbox provides Node.js 22.22.3, not Node.js 24, and has no Docker.
The code targets Node 24 in production and uses no API newer than Node 22.
All tests, type-checks and the production dashboard build — including the
multi-tenant suite (190 unit, 333 integration) — were executed on Node 22
against PostgreSQL 18.7.
