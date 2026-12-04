# Images for a Minecraft Guardian deployment.
#
#   app        bot, worker and the one-shot migration/console commands
#   dashboard  the standalone Next.js server
#
# Build from the repository root so that the workspace layout is preserved:
#
#   docker build -f infrastructure/docker/Dockerfile --target app .
#   docker build -f infrastructure/docker/Dockerfile --target dashboard .
#
# `infrastructure/docker/compose.yaml` builds both targets.
#
# No image was built in the development sandbox, because Docker is not
# available there. The stages were validated by reproducing them on the host:
# a manifest-only `pnpm install --frozen-lockfile` (with and without
# `--prod --filter '!@guardian/dashboard'`), then running every entry point
# and `next build` from the resulting trees.

ARG NODE_IMAGE=node:24-alpine

FROM ${NODE_IMAGE} AS base
# Pinned to the version in the root `packageManager` field. Installed with npm
# so that no package manager is downloaded while a build is running.
RUN npm install --global pnpm@12.26.0
ENV NEXT_TELEMETRY_DISABLED=1
WORKDIR /app

# Only the manifests: copying them in a separate stage keeps the dependency
# layers cached when a source file changes.
FROM base AS manifests
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
COPY apps/bot/package.json ./apps/bot/package.json
COPY apps/dashboard/package.json ./apps/dashboard/package.json
COPY apps/worker/package.json ./apps/worker/package.json
COPY packages/analytics/package.json ./packages/analytics/package.json
COPY packages/backup/package.json ./packages/backup/package.json
COPY packages/community/package.json ./packages/community/package.json
COPY packages/config/package.json ./packages/config/package.json
COPY packages/database/package.json ./packages/database/package.json
COPY packages/discord/package.json ./packages/discord/package.json
COPY packages/minecraft/package.json ./packages/minecraft/package.json
COPY packages/moderation/package.json ./packages/moderation/package.json
COPY packages/notifications/package.json ./packages/notifications/package.json
COPY packages/permissions/package.json ./packages/permissions/package.json
COPY packages/security/package.json ./packages/security/package.json
COPY packages/shared/package.json ./packages/shared/package.json

# Full workspace install. The dashboard build type-checks the workspace with
# the project-local TypeScript, so it needs the development dependencies.
FROM manifests AS deps
RUN pnpm install --frozen-lockfile

# `next build --webpack` produces the standalone server in
# apps/dashboard/.next/standalone.
FROM deps AS build
COPY tsconfig.base.json ./
COPY packages ./packages
COPY apps/dashboard ./apps/dashboard
RUN pnpm --filter @guardian/dashboard build

# Production dependencies of everything except the dashboard. The root package
# lists the runtime dependencies of the console scripts under `dependencies`,
# so `--prod` leaves out the test tooling (Vitest, the embedded PostgreSQL
# binaries, drizzle-kit, Prettier and the TypeScript compiler).
FROM manifests AS app-deps
RUN pnpm install --frozen-lockfile --prod --filter '!@guardian/dashboard'

# Runtime image for the bot, the worker and the console scripts. The packages
# ship TypeScript sources, so the sources and the pnpm symlink farm are both
# part of the image.
FROM base AS app
ENV NODE_ENV=production
WORKDIR /app
COPY --from=app-deps /app/node_modules ./node_modules
COPY --from=app-deps /app/packages ./packages
COPY --from=app-deps /app/apps/bot ./apps/bot
COPY --from=app-deps /app/apps/worker ./apps/worker
COPY packages ./packages
COPY apps/bot ./apps/bot
COPY apps/worker ./apps/worker
COPY scripts ./scripts
COPY package.json pnpm-workspace.yaml tsconfig.json tsconfig.base.json ./
# The sources and dependencies stay owned by root: the runtime user only
# reads them. The backups directory is created here so that the `backups`
# volume inherits its ownership when Docker initialises the volume on first
# use.
RUN mkdir -p /var/lib/minecraft-guardian/backups \
    && chown -R node:node /var/lib/minecraft-guardian
USER node

# Runtime image for the dashboard: the standalone output already contains the
# server, its traced dependencies and the workspace files it reads.
FROM ${NODE_IMAGE} AS dashboard
# The standalone server binds to HOSTNAME. Docker replaces that variable with
# the container name at run time, so compose.yaml sets it back to 0.0.0.0.
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
WORKDIR /app
RUN mkdir -p /var/lib/minecraft-guardian/backups \
    && chown -R node:node /var/lib/minecraft-guardian
COPY --from=build --chown=node:node /app/apps/dashboard/.next/standalone ./
# Static assets are not part of the standalone output. Add a matching COPY for
# `public/` when the dashboard gets one.
COPY --from=build --chown=node:node /app/apps/dashboard/.next/static ./apps/dashboard/.next/static
USER node
EXPOSE 3000
CMD ["node", "apps/dashboard/server.js"]
