# Minecraft Guardian

Discord community management, anti-bot security and Minecraft server
monitoring for **many Discord servers from one deployment**, with a web
dashboard, a per-server server switcher, a public "Add to Discord" install
flow, plan entitlements and a platform-owner console.

Every Discord server that installs the bot becomes a tenant. All
tenant-owned rows carry a tenant id, every request runs inside a tenant scope
derived from the signed-in session, and the database additionally enforces
row-level security for any connection other than the application. See
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#3-tenancy) and the delivery report
in [docs/MULTI_TENANT_REPORT.md](docs/MULTI_TENANT_REPORT.md).

| Part             | What it does                                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/bot`       | Slash commands for moderation, security, Minecraft, community and administration; gateway events for joins, messages, kicks and bans |
| `apps/dashboard` | Next.js admin dashboard for staff and the public member verification flow                                                            |
| `apps/worker`    | Scheduled jobs on pg-boss: Minecraft checks, expiry of bans, timeouts and quarantines, notification retries, encrypted backups       |
| `packages/*`     | The domain logic the bot, the dashboard and the worker share                                                                         |

The design is described in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md);
version and protocol notes are in
[docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

## Requirements

- Ubuntu 24.04 LTS (22.04 works), systemd, no container runtime required
- Node.js 24 LTS and pnpm 12.26
- PostgreSQL 16, 17 or 18
- A domain name that resolves to the host, with ports 80 and 443 reachable
- A Discord application and, optionally, a Cloudflare Turnstile widget
  ([docs/DISCORD_SETUP.md](docs/DISCORD_SETUP.md))

## Deploy

The supported deployment is native: Node.js, PostgreSQL, systemd units and a
reverse proxy. The step-by-step guide, including the one-command migration of
a pre-multi-tenant installation, is
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md). The short version:

```sh
sudo -u guardian git clone https://github.com/GnikLlort/MINECRAFT-GUARDIAN.git /opt/guardian
sudo -u guardian cp /opt/guardian/.env.example /opt/guardian/.env
sudo -u guardian bash -lc 'cd /opt/guardian && pnpm install --frozen-lockfile && pnpm --filter @guardian/dashboard build'
sudo systemctl start guardian-migrate guardian-owner
sudo systemctl enable --now guardian-bot guardian-worker guardian-dashboard
```

The Docker files under `infrastructure/docker/` still build the same three
processes, but Docker is not required and is not what the deployment guide
describes.

Fill in `.env`; [docs/DISCORD_SETUP.md](docs/DISCORD_SETUP.md) explains where the
Discord and Turnstile values come from. Three values are generated:

```sh
openssl rand -hex 24     # POSTGRES_PASSWORD (also used inside DATABASE_URL)
openssl rand -base64 48  # SESSION_SECRET
openssl rand -base64 32  # BACKUP_ENCRYPTION_KEY
```

With Docker instead:

```sh
COMPOSE="docker compose --env-file .env -f infrastructure/docker/compose.yaml"
$COMPOSE up -d --build
```

On the first start PostgreSQL initialises its volume, `migrate` applies the
schema and exits, and the bot, the worker and the dashboard start. The
dashboard is served at `https://<APP_HOSTNAME>`; sign in with the Discord
account named by `OWNER_DISCORD_ID`, then add servers with **Add to Discord**
on `/servers`.

## Configuration

`.env.example` lists every variable with a comment. The ones that shape the
deployment:

| Variable                  | Notes                                                                                                             |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `APP_URL`, `APP_HOSTNAME` | Public origin; the two must agree. Caddy requests a certificate for `APP_HOSTNAME`.                               |
| `DATABASE_URL`            | Must use the same role, database and password as the `POSTGRES_*` variables.                                      |
| `OWNER_DISCORD_ID`        | Immutable platform owner: the only account that can open the read-only platform console. It is not a tenant role. |
| `DISCORD_GUILD_ID`        | Optional. Only fills in the guild of a legacy single-server installation.                                         |
| `BACKUP_ENCRYPTION_KEY`   | Without it a backup cannot be restored. Keep a copy outside the host.                                             |
| `TRUST_PROXY_HOPS`        | Number of proxies in front of the dashboard; 1 for this deployment.                                               |

## Operations

The systemd commands are in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#9-operations).
With Docker:

| Task                    | Command                                                                                  |
| ----------------------- | ---------------------------------------------------------------------------------------- |
| Status                  | `$COMPOSE ps`                                                                            |
| Logs                    | `$COMPOSE logs -f bot worker dashboard`                                                  |
| Apply migrations        | `$COMPOSE run --rm migrate`                                                              |
| Migration status        | `$COMPOSE run --rm --workdir /app migrate node --import tsx scripts/migrate.ts --status` |
| Owner status            | `$COMPOSE run --rm --workdir /app migrate node --import tsx scripts/owner.ts status`     |
| Register slash commands | `$COMPOSE run --rm bot node --import tsx src/register-commands.ts`                       |
| Update                  | `git pull && $COMPOSE run --rm migrate && $COMPOSE up -d --build`                        |
| Stop                    | `$COMPOSE down` (volumes are kept; `down -v` deletes the database and the backups)       |

The worker writes an encrypted backup every night, and the dashboard can
create, verify and prune backups on demand; see
[infrastructure/backups/README.md](infrastructure/backups/README.md).

### Notifications and channels

- **Notifications** (`/notifications`) — choose the channel for each kind of
  notification, switch one off, send a test, or reset it to the default.
  Staff-only notifications can only be sent to channels ordinary members
  cannot read.
- **Notification history** (`/notifications/history`) — every delivery with
  its attempts and errors, and a manual retry.
- **Channels** (`/channels`) — every text channel, who can read it, whether
  the bot can post in it, and which notifications go there.
- **Server Setup** (`/setup`, owner only) — creates the channels the
  notifications need and links them, after a plan you review and confirm.
  Nothing is created before confirmation and nothing is deleted.

The bot needs the _View Channels_, _Send Messages_, _Embed Links_, _Read
Message History_, _Manage Channels_ and _Manage Roles_ permissions. An
installation that predates these pages only needs the migrations
(`pnpm db:migrate`) and a restart of the worker, the dashboard and the bot;
existing settings keep working until a category is configured.

## Local development

```sh
pnpm install
cp .env.example .env   # point DATABASE_URL at a local PostgreSQL 18 (or 17)
pnpm dev:bot           # also: dev:worker, dev:dashboard (http://localhost:3000)
```

With `NODE_ENV=development` and `AUTH_DEV_BYPASS=true` the dashboard's login
page accepts a Discord ID instead of going through Discord.

Quality gate:

```sh
pnpm typecheck     # workspace and dashboard
pnpm test:all      # unit and integration tests; starts its own PostgreSQL 18
pnpm build         # production dashboard build
```

## Repository layout

```
apps/            bot, worker, dashboard
packages/        shared, config, database, permissions, discord, security,
                 moderation, minecraft, community, notifications, analytics, backup
scripts/         console commands: migrate, bootstrap, owner, backup, register-commands
infrastructure/  Dockerfile, Compose file, Caddyfile, backup notes
docs/            architecture, compatibility, Discord setup
tests/           unit, integration, protocol and domain tests
```

## Verification status

- Type-checks, 190 unit tests, 333 integration tests and the production
  dashboard build pass on Node 22.22.3 against PostgreSQL 18.7
  (`pnpm typecheck`, `pnpm test:all`, `pnpm --filter @guardian/dashboard
build`). The runtime target is Node 24 and the code uses no API newer than
  Node 22.
- `prettier --check .` is **not** clean on this tree (151 files, most of them
  untouched by this change); the repository has no ESLint configuration, so
  there is no separate lint gate to run.
- No container image was built: the development sandbox has no Docker. The
  Dockerfile stages were reproduced on the host instead (dependency installs,
  every entry point, the dashboard build and its standalone server).
- The systemd units in `infrastructure/systemd/` are packaged and documented
  but were not started on a VPS from this environment; see the "implemented,
  not live-tested" section of the report.
- No live Discord, Turnstile or Minecraft server was reachable from the
  sandbox. Those paths are covered by tests with fakes and protocol-level
  mock servers.
