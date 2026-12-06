import { join } from "node:path";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import {
  backupFileName,
  createBackup,
  listBackupFiles,
  pruneBackups,
  verifyBackupFile,
} from "@guardian/backup";
import {
  backups as backupRecords,
  getPermissionOverrides,
  listAuditLogs,
  listTenantAdministratorsWithProfiles,
  listTenantMembersWithProfiles,
  listRoleHistory,
  permissionAssignments,
  revokeSession,
  scheduledJobs,
  writeAuditLog,
  type AppRole,
} from "@guardian/database";
import { PERMISSIONS, isPermission, type Permission } from "@guardian/permissions";
import { AppError, NotFoundError } from "@guardian/shared";
import {
  clientIp,
  guard,
  handle,
  isResponse,
  json,
  queryInt,
  queryString,
  readJson,
  type RouteDeps,
} from "../http.js";

const SNOWFLAKE = /^\d{17,20}$/;
const ASSIGNABLE_ROLES = ["ADMINISTRATOR", "HEAD_MODERATOR", "MODERATOR", "SUPPORT", "MEMBER"] as const;

/* ------------------------------ administrators ---------------------------- */

/** `GET /api/admin/roles` — every account with a role and its overrides. */
export function handleListAdministrators(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "members.view" });
    if (isResponse(guarded)) return guarded;
    const tenantId = guarded.tenant?.id;
    if (!tenantId) throw new AppError("CONFLICT", "Select a server first", { statusCode: 409, expose: true });
    const authDb = deps.services.authDatabase.db;
    const admins = await listTenantAdministratorsWithProfiles(deps.services.database.db, authDb, tenantId);
    const overrides = await deps.services.database.db
      .select({
        discordId: permissionAssignments.discordId,
        permission: permissionAssignments.permission,
        effect: permissionAssignments.effect,
      })
      .from(permissionAssignments)
      .where(and(eq(permissionAssignments.tenantId, tenantId), isNull(permissionAssignments.revokedAt)));
    const byDiscordId = new Map<string, { permission: string; effect: string }[]>();
    for (const row of overrides) {
      const list = byDiscordId.get(row.discordId) ?? [];
      list.push({ permission: row.permission, effect: row.effect });
      byDiscordId.set(row.discordId, list);
    }
    return json({
      items: admins.map((admin) => ({
        ...admin,
        overrides: byDiscordId.get(admin.discordId) ?? [],
      })),
      permissions: PERMISSIONS,
    });
  });
}

const roleSchema = z.object({
  action: z.enum(["assign", "revoke"]),
  discordId: z.string().regex(SNOWFLAKE, "must be a Discord snowflake"),
  role: z.enum(ASSIGNABLE_ROLES),
  reason: z.string().trim().min(3).max(500),
});

/**
 * `POST /api/admin/roles` — `{ action, discordId, role, reason }`.
 * The OWNER role is not assignable and the target's sessions are revoked when
 * a role is removed, so a demoted account loses access immediately.
 */
export function handleRoleAction(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "administrators.manage", mutation: true });
    if (isResponse(guarded)) return guarded;
    const body = await readJson(request, roleSchema);
    const actorId = guarded.session.discordId;
    const { authz, auth } = deps.services;
    const context = { ipAddress: clientIp(request, deps) };
    if (body.action === "assign") {
      await authz.assignRole(
        { discordId: body.discordId, role: body.role as AppRole, assignedBy: actorId, reason: body.reason },
        context,
      );
      return json({ assigned: true, roles: await authz.getRoles(body.discordId) });
    }
    const revoked = await authz.revokeRole(
      { discordId: body.discordId, role: body.role as AppRole, revokedBy: actorId, reason: body.reason },
      context,
    );
    if (!revoked) throw new NotFoundError("That account does not hold this role");
    const sessions = await auth.revokeAllSessions(body.discordId, actorId, `role revoked: ${body.role}`);
    return json({ revoked: true, roles: await authz.getRoles(body.discordId), sessionsRevoked: sessions });
  });
}

const overrideSchema = z.object({
  action: z.enum(["set", "revoke"]),
  discordId: z.string().regex(SNOWFLAKE, "must be a Discord snowflake"),
  permission: z.string().refine(isPermission, "unknown permission"),
  effect: z.enum(["allow", "deny"]).optional(),
  reason: z.string().trim().min(3).max(500).optional(),
});

/** `POST /api/admin/overrides` — `{ action, discordId, permission, effect?, reason? }` */
export function handleOverrideAction(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "administrators.manage", mutation: true });
    if (isResponse(guarded)) return guarded;
    const body = await readJson(request, overrideSchema);
    const actorId = guarded.session.discordId;
    const { authz } = deps.services;
    const context = { ipAddress: clientIp(request, deps) };
    const permission = body.permission as Permission;
    if (body.action === "set") {
      if (!body.effect)
        throw new AppError("VALIDATION", "effect is required when setting an override", { expose: true });
      await authz.setPermissionOverride(
        {
          discordId: body.discordId,
          permission,
          effect: body.effect,
          assignedBy: actorId,
          reason: body.reason ?? null,
        },
        context,
      );
    } else {
      const revoked = await authz.revokePermissionOverride(
        { discordId: body.discordId, permission, revokedBy: actorId },
        context,
      );
      if (!revoked) throw new NotFoundError("That override does not exist");
    }
    return json({ overrides: await getPermissionOverrides(deps.services.database.db, body.discordId) });
  });
}

/** `GET /api/admin/roles/history?discordId=&page=` */
export function handleListRoleHistory(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "audit.view" });
    if (isResponse(guarded)) return guarded;
    const url = new URL(request.url);
    return json(
      await listRoleHistory(deps.services.database.db, {
        discordId: queryString(url, "discordId"),
        page: queryInt(url, "page", 1, 1, 1000),
        pageSize: queryInt(url, "pageSize", 25, 1, 100),
      }),
    );
  });
}

/* --------------------------------- members -------------------------------- */

/** `GET /api/admin/members?search=&page=` */
export function handleListMembers(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "members.view" });
    if (isResponse(guarded)) return guarded;
    const url = new URL(request.url);
    const tenantId = guarded.tenant?.id;
    if (!tenantId) throw new AppError("CONFLICT", "Select a server first", { statusCode: 409, expose: true });
    return json(
      await listTenantMembersWithProfiles(
        deps.services.database.db,
        deps.services.authDatabase.db,
        tenantId,
        {
          search: queryString(url, "search"),
          page: queryInt(url, "page", 1, 1, 1000),
          pageSize: queryInt(url, "pageSize", 25, 1, 100),
        },
      ),
    );
  });
}

/* --------------------------------- audit ---------------------------------- */

/** `GET /api/admin/audit?actor=&action=&targetType=&targetId=&result=&page=` */
export function handleListAudit(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "audit.view" });
    if (isResponse(guarded)) return guarded;
    const url = new URL(request.url);
    const result = queryString(url, "result");
    const from = queryString(url, "from");
    const to = queryString(url, "to");
    const parseDate = (value: string | undefined, name: string): Date | undefined => {
      if (value === undefined) return undefined;
      const date = new Date(value);
      if (Number.isNaN(date.getTime()))
        throw new AppError("VALIDATION", `${name} must be an ISO date`, { expose: true });
      return date;
    };
    return json(
      await listAuditLogs(deps.services.database.db, {
        actorId: queryString(url, "actor"),
        action: queryString(url, "action"),
        targetType: queryString(url, "targetType"),
        targetId: queryString(url, "targetId"),
        result: result === "success" || result === "failure" ? result : undefined,
        from: parseDate(from, "from"),
        to: parseDate(to, "to"),
        page: queryInt(url, "page", 1, 1, 1000),
        pageSize: queryInt(url, "pageSize", 50, 1, 200),
      }),
    );
  });
}

/* -------------------------------- sessions -------------------------------- */

/** `GET /api/admin/sessions` — the caller's own sessions. */
export function handleListSessions(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps);
    if (isResponse(guarded)) return guarded;
    const sessions = await deps.services.auth.listSessions(guarded.session.discordId);
    return json({
      current: guarded.session.id,
      items: sessions.map((session) => ({
        id: session.id,
        ipAddress: session.ipAddress,
        userAgent: session.userAgent,
        createdAt: session.createdAt,
        lastActiveAt: session.lastActiveAt,
        expiresAt: session.expiresAt,
        current: session.id === guarded.session.id,
      })),
    });
  });
}

const revokeSchema = z.object({
  discordId: z.string().regex(SNOWFLAKE).optional(),
  sessionId: z.string().uuid().optional(),
  reason: z.string().trim().min(3).max(200).default("Revoked from the dashboard"),
});

/** `POST /api/admin/sessions` — revokes one session or all of an account. */
export function handleRevokeSessions(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { mutation: true });
    if (isResponse(guarded)) return guarded;
    const body = await readJson(request, revokeSchema);
    const actorId = guarded.session.discordId;
    const isSelf = body.discordId === undefined || body.discordId === actorId;
    if (!isSelf && !guarded.permissions.includes("administrators.manage")) {
      throw new AppError("FORBIDDEN", "You may only revoke your own sessions", { expose: true });
    }
    if (body.sessionId) {
      const revoked = await revokeSession(deps.services.database.db, body.sessionId, body.reason);
      if (!revoked) throw new NotFoundError("That session is no longer active");
      return json({ revoked: 1 });
    }
    const target = body.discordId ?? actorId;
    return json({ revoked: await deps.services.auth.revokeAllSessions(target, actorId, body.reason) });
  });
}

/* --------------------------------- backups -------------------------------- */

/** `GET /api/admin/backups` — records and the files present on disk. */
export function handleListBackups(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    // Backups snapshot the whole cluster, so they stay a platform-operator
    // capability and never become a tenant permission.
    const guarded = await guard(request, deps, { platformOnly: true });
    if (isResponse(guarded)) return guarded;
    const { database, config } = deps.services;
    const db = database.db;
    const records = await db.select().from(backupRecords).orderBy(desc(backupRecords.startedAt)).limit(50);
    const files = await listBackupFiles(config.backupDir).catch(() => []);
    return json({ items: records, files, retentionDays: config.backupRetentionDays });
  });
}

const backupActionSchema = z.object({
  action: z.enum(["create", "verify", "prune"]),
  fileName: z
    .string()
    .regex(/^guardian-[0-9TZ]+\.mgbak$/, "invalid backup file name")
    .optional(),
});

/**
 * `POST /api/admin/backups` — `{ action: "create" | "verify" | "prune", fileName? }`.
 * Creates and verifies a backup with the same code path as the worker's job.
 * Restores are deliberately not available here: they replace the database.
 */
export function handleBackupAction(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { platformOnly: true, mutation: true });
    if (isResponse(guarded)) return guarded;
    const body = await readJson(request, backupActionSchema);
    const { database, config, logger } = deps.services;
    const db = database.db;
    const actorId = guarded.session.discordId;
    const context = { ipAddress: clientIp(request, deps) };

    if (body.action === "create") {
      const now = new Date();
      const fileName = backupFileName(now);
      const [record] = await db
        .insert(backupRecords)
        .values({
          filename: fileName,
          storagePath: join(config.backupDir, fileName),
          status: "in_progress",
          triggeredBy: actorId,
          startedAt: now,
          retentionExpiresAt: new Date(now.getTime() + config.backupRetentionDays * 86_400_000),
        })
        .returning({ id: backupRecords.id });
      if (!record) throw new AppError("INTERNAL", "Could not record the backup", { expose: true });
      try {
        const result = await createBackup(database.pool, {
          key: config.backupEncryptionKey,
          directory: config.backupDir,
          fileName,
          now,
        });
        const verification = await verifyBackupFile(result.file, config.backupEncryptionKey);
        const finishedAt = new Date();
        await db
          .update(backupRecords)
          .set({
            status: verification.ok ? "verified" : "completed",
            sizeBytes: result.sizeBytes,
            checksumSha256: result.checksumSha256,
            completedAt: finishedAt,
            verifiedAt: verification.ok ? finishedAt : null,
            verificationResult: verification.ok ? "ok" : verification.errors.join("; ").slice(0, 500),
            metadata: {
              tables: result.manifest.tables.length,
              rows: result.totalRows,
              durationMs: result.durationMs,
            },
          })
          .where(eq(backupRecords.id, record.id));
        await writeAuditLog(db, {
          actorId,
          actorType: "discord_user",
          action: "backup.created",
          targetType: "backup",
          targetId: fileName,
          result: "success",
          metadata: { sizeBytes: result.sizeBytes, rows: result.totalRows, verified: verification.ok },
          ...context,
        });
        return json(
          {
            fileName,
            sizeBytes: result.sizeBytes,
            rows: result.totalRows,
            verified: verification.ok,
            errors: verification.errors,
          },
          { status: 201 },
        );
      } catch (error) {
        await db
          .update(backupRecords)
          .set({
            status: "failed",
            completedAt: new Date(),
            errorMessage: error instanceof Error ? error.message.slice(0, 1000) : "unknown error",
          })
          .where(eq(backupRecords.id, record.id))
          .catch(() => undefined);
        logger.error({ err: error }, "backup failed");
        throw error;
      }
    }

    if (body.action === "verify") {
      if (!body.fileName) throw new AppError("VALIDATION", "fileName is required", { expose: true });
      const known = await listBackupFiles(config.backupDir);
      if (!known.some((entry) => entry.fileName === body.fileName))
        throw new NotFoundError("Backup file not found");
      const file = join(config.backupDir, body.fileName);
      const verification = await verifyBackupFile(file, config.backupEncryptionKey);
      if (verification.ok) {
        await db
          .update(backupRecords)
          .set({ verifiedAt: new Date(), verificationResult: "ok" })
          .where(and(eq(backupRecords.filename, body.fileName)));
      }
      await writeAuditLog(db, {
        actorId,
        actorType: "discord_user",
        action: "backup.verified",
        targetType: "backup",
        targetId: body.fileName,
        result: verification.ok ? "success" : "failure",
        metadata: { errors: verification.errors.slice(0, 10) },
        ...context,
      });
      return json(verification, { status: verification.ok ? 200 : 422 });
    }

    const pruned = await pruneBackups(config.backupDir, {
      retentionDays: config.backupRetentionDays,
      now: new Date(),
    });
    if (pruned.deleted.length > 0) {
      await db
        .update(backupRecords)
        .set({ status: "deleted" })
        .where(inArray(backupRecords.filename, pruned.deleted));
    }
    return json({ deleted: pruned.deleted.length, kept: pruned.kept.length });
  });
}

/* --------------------------------- system --------------------------------- */

/** `GET /api/admin/system` — scheduled jobs and runtime facts. */
export function handleSystem(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "system.view" });
    if (isResponse(guarded)) return guarded;
    const { database, config } = deps.services;
    const db = database.db;
    const [jobs, latencyMs] = await Promise.all([
      db.select().from(scheduledJobs).orderBy(scheduledJobs.queue),
      database.ping(),
    ]);
    return json({
      jobs,
      database: { latencyMs },
      runtime: {
        node: process.version,
        uptimeSeconds: Math.floor(process.uptime()),
        appUrl: config.appUrl,
        guildId: config.discordGuildId,
      },
    });
  });
}
