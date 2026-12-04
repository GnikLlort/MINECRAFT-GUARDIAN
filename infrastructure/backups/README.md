# Backups

The `backups` volume is mounted at `/var/lib/minecraft-guardian/backups` in the
`worker` and `dashboard` containers. `BACKUP_DIR` in `.env` must keep that
path.

- The worker writes an encrypted logical backup of the `public` schema every
  day at 03:40 UTC (`backup.create`) and deletes files older than
  `BACKUP_RETENTION_DAYS` at 04:05 UTC (`backup.prune`).
- The dashboard's **Administration → Backups** section creates, verifies and
  prunes backups on demand.
- A backup is one `.mgbak` file: gzip-compressed and encrypted with
  AES-256-GCM using `BACKUP_ENCRYPTION_KEY`. Store that key outside the host.
  Without it a backup cannot be restored.

## Copy backups off the host

```sh
docker compose --env-file .env -f infrastructure/docker/compose.yaml \
  cp worker:/var/lib/minecraft-guardian/backups ./backups-copy
```

## Console commands

```sh
# list, create, verify
docker compose --env-file .env -f infrastructure/docker/compose.yaml \
  run --rm --workdir /app worker node --import tsx scripts/backup.ts list
docker compose --env-file .env -f infrastructure/docker/compose.yaml \
  run --rm --workdir /app worker node --import tsx scripts/backup.ts create
docker compose --env-file .env -f infrastructure/docker/compose.yaml \
  run --rm --workdir /app worker node --import tsx scripts/backup.ts verify
```

`restore <file> --confirm` replaces every table of the `public` schema. Stop
the bot, worker and dashboard first, then run it from the `worker` service.

## Using a host directory instead of the volume

Replace the `backups:/var/lib/minecraft-guardian/backups` mount in
`infrastructure/docker/compose.yaml` with a bind mount:

```yaml
- ../backups/data:/var/lib/minecraft-guardian/backups
```

The directory must be writable by UID 1000, the `node` user inside the
images:

```sh
mkdir -p infrastructure/backups/data
sudo chown -R 1000:1000 infrastructure/backups/data
```

`infrastructure/backups/data/` is ignored by Git and by the Docker build
context.
