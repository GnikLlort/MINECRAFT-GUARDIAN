# Deployment on a native Ubuntu VPS

> **Security status:** Do not deploy this revision as a public multi-tenant SaaS. Critical isolation and Discord installation issues remain; see [SECURITY_REPAIR_STATUS.md](SECURITY_REPAIR_STATUS.md). The instructions below are an operational reference, not a production-readiness certification.

This is the supported production deployment: Ubuntu 24.04 LTS (or 22.04), Node
24 LTS, pnpm, PostgreSQL and systemd. **Docker is not required.** The Compose
files under `infrastructure/docker/` remain in the repository for development
and for operators who prefer containers, but nothing in this document uses
them.

Everything runs as the unprivileged `guardian` user from `/opt/guardian`:

| Unit                         | Process                                                        |
| ---------------------------- | -------------------------------------------------------------- |
| `guardian-migrate.service`   | one-shot: applies database migrations                          |
| `guardian-owner.service`     | one-shot: bootstraps the immutable owner and the legacy tenant |
| `guardian-bot.service`       | Discord gateway bot (one process, one runtime per guild)       |
| `guardian-worker.service`    | pg-boss worker: Minecraft checks, expiry, retries, backups     |
| `guardian-dashboard.service` | Next.js dashboard currently binds `0.0.0.0:3000`                          |

The current dashboard start script binds `0.0.0.0:3000`; firewall that port from external access and use a local reverse proxy. The script currently hardcodes the host and port. A reverse proxy terminates TLS in front of the dashboard. Caddy and nginx
examples are at the end of this document; any proxy that sets `X-Forwarded-For`
and forwards WebSocket-free HTTP works.

---

## Upgrade safety

Before any upgrade, capture an encrypted off-host backup and verify that it restores
into an isolated PostgreSQL instance. Record the current revision and service
configuration, stop application writers during the migration window, and run
`pnpm db:status` and migration/upgrade tests against a representative restored
copy first. Review every pending migration and the null-tenant legacy notification
records; do not guess their tenant or delete them. Only after validation and the
security blockers are resolved should a reviewed migration be applied. This pass
adds no migration. Do not run a destructive reset to troubleshoot a failure.

## 1. Host prerequisites

```sh
sudo apt update
sudo apt install -y curl ca-certificates git build-essential postgresql postgresql-contrib
```

### Node.js 24

```sh
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
node --version        # v24.x
```

### pnpm

The repository pins `packageManager: pnpm@12.26.0`. Install it once, globally:

```sh
sudo npm install -g corepack
sudo corepack enable
sudo corepack prepare pnpm@12.26.0 --activate
pnpm --version        # 12.26.0
```

The systemd units call `/usr/local/bin/pnpm`; `corepack enable` creates that
symlink. If your image installs pnpm elsewhere, adjust `ExecStart` in the unit
files (`/usr/bin/pnpm`, `/usr/lib/node_modules/corepack/...`).

### PostgreSQL

```sh
sudo systemctl enable --now postgresql
sudo -u postgres psql <<'SQL'
CREATE ROLE guardian LOGIN PASSWORD 'CHANGE_ME';
CREATE DATABASE guardian OWNER guardian;
SQL
```

The current documented application connection owns its tables and bypasses RLS.
The existing RLS policies also trust custom session variables that ordinary SQL
users can set. They are **not** a secure boundary for arbitrary reporting users,
SQL access, or hostile tenants. Fix and independently test database role separation
and trusted tenant context before production; do not assume removing table ownership
alone makes these policies safe.

PostgreSQL 16, 17 and 18 are supported; 18 is what the test suite starts.

---

## 2. Layout and service account

```sh
sudo useradd --system --create-home --home-dir /opt/guardian --shell /usr/sbin/nologin guardian
sudo install -d -o guardian -g guardian /opt/guardian /etc/guardian
sudo install -d -o guardian -g guardian /var/lib/minecraft-guardian/backups
# Only for a new, empty installation directory. Never replace an existing checkout.
sudo -u guardian git clone https://github.com/GnikLlort/MINECRAFT-GUARDIAN.git /opt/guardian
```

For an existing installation, preserve its checkout, configuration and data; back up
and follow a reviewed upgrade plan instead of removing files.

## 3. Configuration

```sh
sudo -u guardian cp /opt/guardian/.env.example /opt/guardian/.env
sudo -u guardian chmod 600 /opt/guardian/.env
sudo -u guardian ln -s /opt/guardian/.env /etc/guardian/guardian.env
```

Fill in every value. The multi-tenant deployment needs:

| Variable                                                      | Notes                                                                                                                                                                  |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_URL`, `APP_HOSTNAME`                                     | Public HTTPS origin. The OAuth2 redirect URI is derived from it.                                                                                                       |
| `DATABASE_URL`                                                | `postgres://guardian:PASSWORD@127.0.0.1:5432/guardian`                                                                                                                 |
| `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `DISCORD_TOKEN` | Discord application and bot credentials.                                                                                                                               |
| `OWNER_DISCORD_ID`                                            | Immutable platform owner. It is the only account that can open the read-only `/platform` console. It is not a tenant role and gives no access to a server's dashboard. |
| `SESSION_SECRET`                                              | `openssl rand -base64 48`. Rotating it signs every session out.                                                                                                        |
| `BACKUP_ENCRYPTION_KEY`                                       | `openssl rand -base64 32`. Store a copy off-host.                                                                                                                      |
| `TRUST_PROXY_HOPS`                                            | `1` behind Caddy/nginx on the same host.                                                                                                                               |
| `DISCORD_GUILD_ID`                                            | **Optional.** Only for a single-server (pre-multi-tenant) installation; see §8.                                                                                        |

Generate the three secrets with:

```sh
openssl rand -hex 24     # POSTGRES password
openssl rand -base64 48  # SESSION_SECRET
openssl rand -base64 32  # BACKUP_ENCRYPTION_KEY
```

The dashboard reads `.env` through `dotenv` from the working directory, which
is why the units `EnvironmentFile` the same file. Keep one source of truth.

## 4. Install dependencies and build

```sh
sudo -u guardian bash -lc 'cd /opt/guardian && pnpm install --frozen-lockfile'
sudo -u guardian bash -lc 'cd /opt/guardian && pnpm --filter @guardian/dashboard build'
```

`pnpm install` compiles nothing; the bot and the worker run TypeScript through
`tsx`. The dashboard build is required once per release (and after any change
to `apps/dashboard` or the workspace packages).

## 5. Database

```sh
sudo -u guardian bash -lc 'cd /opt/guardian && pnpm db:migrate'
sudo -u guardian bash -lc 'cd /opt/guardian && pnpm db:status'
```

The first run applies `0000`–`0005`. Migration `0004_multi_tenant.sql` also
performs the one-time data migration described in
[docs/MULTI_TENANT_REPORT.md](MULTI_TENANT_REPORT.md#3-data-migration).

Bootstrap the immutable owner (idempotent, safe to re-run):

```sh
sudo -u guardian bash -lc 'cd /opt/guardian && pnpm bootstrap'
pnpm owner:verify          # from /opt/guardian, as guardian
```

`bootstrap` also creates the compatibility tenant for the legacy
`DISCORD_GUILD_ID` guild when one is configured, so an existing single-server
installation keeps its data and its owner access without any manual SQL.

## 6. systemd

```sh
sudo install -m 0644 /opt/guardian/infrastructure/systemd/guardian-*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now guardian-bot guardian-worker guardian-dashboard
```

Check:

```sh
systemctl status guardian-dashboard guardian-bot guardian-worker
journalctl -u guardian-dashboard -f
```

The services restart on failure. `guardian-migrate` and `guardian-owner` are
`Type=oneshot`; start them explicitly (see §10) rather than enabling them.

## 7. Reverse proxy and TLS

### Caddy (simplest, automatic certificates)

```caddyfile
guardian.example.com {
	encode gzip
	reverse_proxy 127.0.0.1:3000
}
```

`sudo cp infrastructure/caddy/Caddyfile /etc/caddy/Caddyfile`,
`sudo systemctl reload caddy`.

### nginx

```nginx
server {
	listen 443 ssl http2;
	server_name guardian.example.com;

	ssl_certificate     /etc/letsencrypt/live/guardian.example.com/fullchain.pem;
	ssl_certificate_key /etc/letsencrypt/live/guardian.example.com/privkey.pem;

	location / {
		proxy_pass http://127.0.0.1:3000;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
	}
}
```

`APP_URL` must be the `https://` origin the browser uses: the dashboard checks
the `Origin` header on every mutation and refuses cookies over plain HTTP in
production.

## 8. Migrating an existing single-guild installation

An installation that predates multi-tenancy keeps working:

1. Keep `DISCORD_GUILD_ID` set to the guild the bot already serves.
2. Run `pnpm db:migrate` (applies `0004`/`0005`).
3. Run `pnpm bootstrap`.

The migration creates one tenant for that guild, copies the owner and the
existing staff roles into `tenant_members`, backfills `tenant_id` on all 45
tenant-owned tables, copies `app_settings` into `tenant_settings`, subscribes
the tenant to the `free` plan and links the existing data to it. No rows are
deleted. `DISCORD_GUILD_ID` then only acts as the fallback guild for code
paths that run outside a tenant scope; once every guild has been installed
through the dashboard it can be removed.

## 9. Operations

| Task                    | Command                                                                      |
| ----------------------- | ---------------------------------------------------------------------------- |
| Status                  | `systemctl status guardian-dashboard guardian-bot guardian-worker`           |
| Logs                    | `journalctl -u guardian-bot -f` (repeat for worker/dashboard)                |
| Apply migrations        | `sudo systemctl start guardian-migrate`                                      |
| Migration status        | `sudo -u guardian bash -lc 'cd /opt/guardian && pnpm db:status'`             |
| Owner status / verify   | `pnpm owner:status`, `pnpm owner:verify` (as `guardian`)                     |
| Register slash commands | `pnpm commands:register` (`--global` for all guilds)                         |
| Create a backup now     | `pnpm backup:create`                                                         |
| Verify / list / prune   | `pnpm backup:verify <file>`, `pnpm backup:list`, `pnpm backup:prune`         |
| Restore                 | see `infrastructure/backups/README.md`; stop bot, worker and dashboard first |

Backups are encrypted with `BACKUP_ENCRYPTION_KEY` and written to
`BACKUP_DIR` (`/var/lib/minecraft-guardian/backups` by default) by the worker
every night. Copy them off the host.

### Updating

```sh
sudo -u guardian bash -lc 'cd /opt/guardian && git fetch --all && git checkout <tag-or-commit>'
sudo -u guardian bash -lc 'cd /opt/guardian && pnpm install --frozen-lockfile'
sudo systemctl stop guardian-bot guardian-worker guardian-dashboard
sudo systemctl start guardian-migrate          # wait for it to finish
sudo -u guardian bash -lc 'cd /opt/guardian && pnpm --filter @guardian/dashboard build'
sudo systemctl start guardian-bot guardian-worker guardian-dashboard
```

Take a backup (`pnpm backup:create`) before applying migrations on a
production database. Migrations are forward-only; restoring the backup is the
rollback path.

### Dashboard-only restart

`sudo systemctl restart guardian-dashboard`. The dashboard caches its services
per process; the bot rebuilds a guild runtime on install, removal and status
change without a restart.

## 10. Health checks

| Check                                       | Expected                                  |
| ------------------------------------------- | ----------------------------------------- |
| `curl -sf http://127.0.0.1:3000/api/health` | `{"status":"ok"}` with a database latency |
| `journalctl -u guardian-worker -n 50`       | pg-boss started, no repeating errors      |
| `psql -c "select count(*) from tenants"`    | one row per installed Discord server      |
| `/platform` as the owner                    | tenants, plans, usage, job health         |

## 11. Troubleshooting

| Symptom                                    | Cause and fix                                                                                   |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| Dashboard returns 500 with `CONFIGURATION` | `.env` is missing or invalid; the log line names the failing variable.                          |
| Login loops back to `/login`               | The OAuth2 redirect URI does not exactly match `<APP_URL>/api/auth/callback`.                   |
| 403 `TENANT_REQUIRED` on every page        | The account is not a member of any tenant; install the bot or ask the tenant owner for a role.  |
| `relation "tenants" does not exist`        | `guardian-migrate` has not run.                                                                 |
| Dashboard shows old code after an update   | The build step was skipped; rebuild and restart the dashboard unit.                             |
| `EADDRINUSE` on 3000                       | Another process (or an old `next start`) owns the port: `ss -ltnp \| grep 3000`.                |
| Worker restarts every few seconds          | Check `journalctl -u guardian-worker`; usually a bad `DATABASE_URL` or pg-boss schema mismatch. |
