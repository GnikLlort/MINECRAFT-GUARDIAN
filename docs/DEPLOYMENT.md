# Deployment on a native Ubuntu VPS

> **Security status:** The tenant isolation repair is incomplete and not production-approved. Production catalog/data inspection, global operations, queue ACLs and upgrade/rollback rehearsal remain open. See [SECURITY_REPAIR_STATUS.md](SECURITY_REPAIR_STATUS.md). The instructions below are an operational reference, not a production-readiness certification.

This is the supported production deployment: Ubuntu 24.04 LTS (or 22.04), Node
24 LTS, pnpm, PostgreSQL and systemd. **Docker is not required.** The Compose
files under `infrastructure/docker/` remain in the repository for development
and for operators who prefer containers, but nothing in this document uses
them.

Everything runs as the unprivileged `guardian` user from `/opt/guardian`:

| Unit                         | Process                                                            |
| ---------------------------- | ------------------------------------------------------------------ |
| `guardian-migrate.service`   | one-shot: applies database migrations                              |
| `guardian-owner.service`     | legacy one-shot; blocked pending a restricted bootstrap capability |
| `guardian-bot.service`       | Discord gateway bot (one process, one runtime per guild)           |
| `guardian-worker.service`    | pg-boss worker: Minecraft checks, expiry, retries, backups         |
| `guardian-dashboard.service` | Next.js dashboard currently binds `0.0.0.0:3000`                   |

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

Create `/etc/guardian/guardian-common.env` for non-database settings, then create separate root-owned files for each direct database login. Do not deploy a repository `.env`: the application loads it as a local development fallback and it could silently repopulate credentials that a unit is meant to lack.

- `guardian-dashboard.env`: `APP_DATABASE_URL` and `AUTH_DATABASE_URL`
- `guardian-bot.env`: `BOT_DATABASE_URL`
- `guardian-worker.env`: `WORKER_DATABASE_URL`
- `guardian-migrate.env`: `MIGRATION_DATABASE_URL` only

The common file contains the Discord credentials, owner ID, dashboard/session/backup settings, and signed tenant-context key. Install all files as `root:root`, mode `0600`; systemd reads them before dropping privileges. Keep the migration file inaccessible to bot, worker, and dashboard units. The legacy owner unit is blocked and is not part of the approved startup sequence.

Use `.env.example` as a reference for values, not as a shared production environment file. Production URLs must connect directly as `guardian_app`, `guardian_auth`, `guardian_bot`, `guardian_worker`, and `guardian_migrator` respectively. `AUTH_DATABASE_URL` is dashboard-only and uses a separate, ACL-limited identity role. `DATABASE_URL` is a local/development fallback, not a production runtime login.

Shared settings include:

| Variable                                                      | Notes                                                                                                                                        |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_URL`, `APP_HOSTNAME`                                     | Public HTTPS origin. The OAuth2 redirect URI is derived from it.                                                                             |
| `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `DISCORD_TOKEN` | Discord application and bot credentials.                                                                                                     |
| `OWNER_DISCORD_ID`                                            | Immutable platform owner. It is the only account that can open `/platform`; this gives no access to a server's dashboard without membership. |
| `SESSION_SECRET`                                              | `openssl rand -base64 48`. Rotating it signs every session out.                                                                              |
| `TENANT_CONTEXT_SIGNING_KEY`, `TENANT_CONTEXT_KEY_ID`         | At least 32 random bytes and a key ID; store only in protected service credentials.                                                          |
| `BACKUP_ENCRYPTION_KEY`                                       | `openssl rand -base64 32`. Store a copy off-host.                                                                                            |
| `TRUST_PROXY_HOPS`                                            | `1` behind Caddy/nginx on the same host.                                                                                                     |
| `DISCORD_GUILD_ID`                                            | **Optional.** Only for a single-server (pre-multi-tenant) installation; see §8.                                                              |

Use separate random passwords for each PostgreSQL role. The provisioning-only `GUARDIAN_*_PASSWORD` values and trusted administrator URL must be supplied through a protected one-shot procedure, never stored in the common/runtime environment files.

## 4. Install dependencies and build

```sh
sudo -u guardian bash -lc 'cd /opt/guardian && pnpm install --frozen-lockfile'
sudo -u guardian bash -lc 'cd /opt/guardian && pnpm --filter @guardian/dashboard build'
```

`pnpm install` compiles nothing; the bot and the worker run TypeScript through
`tsx`. The dashboard build is required once per release (and after any change
to `apps/dashboard` or the workspace packages).

## 5. Database

**Do not run this against production until the security deployment gates are approved.** The role provisioner must run under a trusted PostgreSQL administrator against a backup-restored rehearsal database before the migrator can execute migration `0008`. It creates direct runtime logins and installs `pgcrypto`; after migrations, provision again to load the signed context key. See [DATABASE_SECURITY_DEPLOYMENT.md](DATABASE_SECURITY_DEPLOYMENT.md) for catalog snapshots, data checks, backup/restore, upgrade and rollback gates. Do not use the application's `guardian` database login to provision roles unless its PostgreSQL capabilities have been separately reviewed.

On a rehearsal database, first run `pnpm db:security-provision-roles` with a protected, temporary provisioning environment containing the trusted admin URL, five distinct `GUARDIAN_*_PASSWORD` values, owner ID, and signing key. Then use the migrator-only environment file for:

```sh
sudo systemctl start guardian-migrate.service
sudo journalctl -u guardian-migrate.service -n 100 --no-pager
```

The migrations include `0000`–`0008`. Migration `0004_multi_tenant.sql` performs the legacy data migration described in [docs/MULTI_TENANT_REPORT.md](MULTI_TENANT_REPORT.md#3-data-migration); `0007` checks and adds same-tenant Minecraft parent references; `0008` replaces caller-GUC RLS policies with verified signed context. Provision roles again after `0008` so private verification keys are installed. Validate the exact sequence, ownership handoff, and rollback on a restored production-like copy before scheduling live work.

**Do not run `guardian-owner.service` or `pnpm bootstrap` with the restricted runtime URLs.** That legacy command still combines migrations and global owner writes; no reviewed bootstrap-only database capability is implemented. Dashboard and bot startup no longer attempt unscoped owner writes. Existing installations must preserve/verify their migrated owner and tenant records using a separately reviewed administrator procedure; first-tenant creation and owner bootstrap remain deployment blockers.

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

The services restart on failure. `guardian-migrate` is `Type=oneshot` and should be started explicitly only after the security rehearsal. `guardian-owner` is a legacy, blocked unit and must not be started until its privileged bootstrap path is replaced.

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

Keep the original `DISCORD_GUILD_ID` and use a restored copy for any rehearsal. Do not run `pnpm db:migrate` or `pnpm bootstrap` against production as a shortcut: role provisioning, `0007`/`0008` lock and data checks, and an approved owner/bootstrap capability must all be validated first. Migration `0004` creates the initial tenant and copies legacy roles/data; later migrations enforce same-tenant Minecraft references and authenticated RLS context. The owner/bootstrap operation remains blocked under restricted runtime credentials. Do not remove or rewrite legacy rows to bypass the review gates.

## 9. Operations

| Task                    | Command                                                                      |
| ----------------------- | ---------------------------------------------------------------------------- |
| Status                  | `systemctl status guardian-dashboard guardian-bot guardian-worker`           |
| Logs                    | `journalctl -u guardian-bot -f` (repeat for worker/dashboard)                |
| Apply migrations        | Not approved for production until the security rehearsal gates are closed    |
| Migration status        | `journalctl -u guardian-migrate.service` after an approved rehearsal         |
| Owner status / verify   | Blocked pending a restricted bootstrap/admin capability                      |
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
