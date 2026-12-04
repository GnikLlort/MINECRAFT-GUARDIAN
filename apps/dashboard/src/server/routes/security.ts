import { z } from "zod";
import { listQuarantineRecords, listRaidIncidents, listSecurityEvents } from "@guardian/database";
import type { Permission } from "@guardian/permissions";
import { type SecuritySettingName } from "@guardian/security";
import { AppError, NotFoundError } from "@guardian/shared";
import {
  activeGuildId,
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

/** The permission that allows changing each security setting. */
export const SECURITY_SETTING_PERMISSIONS: Record<SecuritySettingName, Permission> = {
  verification: "verification.manage",
  risk: "security.manage",
  raid: "raid.manage",
  lockdown: "security.lockdown",
  spam: "security.manage",
  quarantine: "security.quarantine",
  retention: "security.manage",
};

const SETTING_NAMES = Object.keys(SECURITY_SETTING_PERMISSIONS) as SecuritySettingName[];

function settingName(value: string): SecuritySettingName {
  if (!(SETTING_NAMES as string[]).includes(value)) {
    throw new AppError("VALIDATION", `Unknown security setting "${value}"`, { expose: true });
  }
  return value as SecuritySettingName;
}

/** `GET /api/security/config` */
export function handleGetSecurityConfig(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "security.view" });
    if (isResponse(guarded)) return guarded;
    const entries = await Promise.all(
      SETTING_NAMES.map(async (name) => [name, await deps.services.security.get(name)] as const),
    );
    return json({ settings: Object.fromEntries(entries) });
  });
}

const updateSchema = z.object({ name: z.string().min(1), value: z.unknown() });

/** `PUT /api/security/config` — `{ name, value }` */
export function handleUpdateSecurityConfig(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const body = await readJson(request, updateSchema);
    const name = settingName(body.name);
    const guarded = await guard(request, deps, {
      permission: SECURITY_SETTING_PERMISSIONS[name],
      mutation: true,
    });
    if (isResponse(guarded)) return guarded;
    const settings = await deps.services.security.update(name, body.value, guarded.session.discordId);
    return json({ settings });
  });
}

/** `GET /api/security/lockdown` */
export function handleGetLockdown(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "security.view" });
    if (isResponse(guarded)) return guarded;
    const snapshot = await deps.services.lockdown.getActive(activeGuildId(guarded, deps.services));
    return json({ lockdown: snapshot });
  });
}

const lockdownSchema = z.object({
  action: z.enum(["activate", "release"]),
  reason: z.string().trim().min(3).max(500),
});

/** `POST /api/security/lockdown` — `{ action, reason }`. Owner only. */
export function handleLockdown(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    // Lockdown rewrites channel permissions, so it stays with the owner of
    // this server — never with the platform owner of another deployment.
    const guarded = await guard(request, deps, {
      permission: "security.lockdown",
      ownerOnly: true,
      mutation: true,
    });
    if (isResponse(guarded)) return guarded;
    const actorId = guarded.session.discordId;
    const body = await readJson(request, lockdownSchema);
    const { services } = deps;
    if (body.action === "activate") {
      const verification = await services.security.get("verification");
      const activation = await services.lockdown.activate({
        guildId: activeGuildId(guarded, services),
        reason: body.reason,
        actorId,
        config: await services.security.get("lockdown"),
        unverifiedRoleId: verification.newMemberRoleId,
      });
      return json({ lockdown: activation.snapshot, applied: activation.applied, failed: activation.failed });
    }
    const release = await services.lockdown.release({
      guildId: activeGuildId(guarded, services),
      actorId,
      reason: body.reason,
    });
    return json({
      lockdown: release.snapshot,
      restored: release.restored,
      failed: release.failed,
      released: release.released,
    });
  });
}

/** `GET /api/security/raids?status=&page=` */
export function handleListRaids(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "raid.view" });
    if (isResponse(guarded)) return guarded;
    const url = new URL(request.url);
    const status = queryString(url, "status");
    const result = await listRaidIncidents(deps.services.database.db, {
      status: status === "active" || status === "mitigated" || status === "resolved" ? status : undefined,
      page: queryInt(url, "page", 1, 1, 1000),
      pageSize: queryInt(url, "pageSize", 25, 1, 100),
    });
    return json(result);
  });
}

/** `GET /api/security/events?severity=&type=&page=` */
export function handleListSecurityEvents(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "security.view" });
    if (isResponse(guarded)) return guarded;
    const url = new URL(request.url);
    const severity = queryString(url, "severity");
    const result = await listSecurityEvents(deps.services.database.db, {
      type: queryString(url, "type"),
      severity:
        severity === "low" || severity === "medium" || severity === "high" || severity === "critical"
          ? severity
          : undefined,
      page: queryInt(url, "page", 1, 1, 1000),
      pageSize: queryInt(url, "pageSize", 25, 1, 100),
    });
    return json(result);
  });
}

/** `GET /api/security/quarantine?page=` */
export function handleListQuarantine(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "security.quarantine" });
    if (isResponse(guarded)) return guarded;
    const url = new URL(request.url);
    const status = queryString(url, "status");
    const result = await listQuarantineRecords(deps.services.database.db, {
      status: status === "active" || status === "released" || status === "expired" ? status : "active",
      page: queryInt(url, "page", 1, 1, 1000),
      pageSize: queryInt(url, "pageSize", 25, 1, 100),
    });
    return json(result);
  });
}

const releaseSchema = z.object({
  discordId: z.string().regex(/^\d{17,20}$/, "must be a Discord snowflake"),
  reason: z.string().trim().min(3).max(500),
});

/** `POST /api/security/quarantine` — releases one member. */
export function handleReleaseQuarantine(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "security.quarantine", mutation: true });
    if (isResponse(guarded)) return guarded;
    const body = await readJson(request, releaseSchema);
    const released = await deps.services.verification.releaseQuarantine({
      discordId: body.discordId,
      actorId: guarded.session.discordId,
      reason: body.reason,
    });
    if (!released) throw new NotFoundError("That member is not in quarantine");
    return json({ released: true });
  });
}

const reviewSchema = z.object({
  discordId: z.string().regex(/^\d{17,20}$/, "must be a Discord snowflake"),
  decision: z.enum(["approve", "deny", "quarantine"]),
  reason: z.string().trim().min(3).max(500),
});

/** `POST /api/security/verification` — staff decision on a held member. */
export function handleReviewVerification(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, {
      permission: "verification.manage",
      feature: "security.verification",
      mutation: true,
    });
    if (isResponse(guarded)) return guarded;
    const body = await readJson(request, reviewSchema);
    const record = await deps.services.verification.review({
      discordId: body.discordId,
      actorId: guarded.session.discordId,
      decision: body.decision,
      reason: body.reason,
      ipAddress: clientIp(request, deps),
    });
    return json({ verification: record });
  });
}
