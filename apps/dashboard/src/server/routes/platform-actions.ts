import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  deleteTenantEntitlementOverride,
  getActiveSubscription,
  getPlanById,
  getTenantById,
  listTenantEntitlementOverrides,
  runWithTenant,
  setTenantEntitlementOverride,
  setTenantStatus,
  startSubscription,
  writeAuditLog,
  writeTenantAuditLog,
} from "@guardian/database";
import { FEATURES, isFeatureKey } from "@guardian/permissions";
import { AppError, NotFoundError } from "@guardian/shared";
import { clientIp, guard, handle, isResponse, json, parseUuid, readJson, type RouteDeps } from "../http.js";
import { enforceRateLimit, mutationRateLimiters } from "../request.js";

const base = {
  confirmTenantId: z.string().uuid(),
  reason: z.string().trim().min(3).max(500),
};
const expiresAt = z.iso.datetime({ offset: true }).nullable();
const actionSchema = z.discriminatedUnion("action", [
  z.object({ ...base, action: z.literal("suspend") }).strict(),
  z.object({ ...base, action: z.literal("reactivate") }).strict(),
  z
    .object({
      ...base,
      action: z.literal("assign_plan"),
      planId: z.string().uuid(),
      trial: z.boolean(),
      expiresAt,
    })
    .strict(),
  z
    .object({
      ...base,
      action: z.literal("set_override"),
      feature: z.string().refine(isFeatureKey),
      enabled: z.boolean(),
      limitValue: z.number().int().nonnegative().max(1_000_000).nullable(),
      expiresAt,
    })
    .strict(),
  z
    .object({ ...base, action: z.literal("remove_override"), feature: z.string().refine(isFeatureKey) })
    .strict(),
]);

/** Privileged, audited actions on an explicitly confirmed tenant. */
export function handlePlatformTenantAction(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const session = await guard(request, deps, { platformOnly: true, tenantOptional: true, mutation: true });
    if (isResponse(session)) return session;
    const tenantId = parseUuid(id);
    enforceRateLimit(
      mutationRateLimiters.platform,
      `${session.session.discordId}:${clientIp(request, deps) ?? "local"}`,
    );
    const input = await readJson(request, actionSchema);
    if (input.confirmTenantId !== tenantId)
      throw new AppError("VALIDATION", "Confirm the exact target tenant ID", { expose: true });
    if (
      "expiresAt" in input &&
      input.expiresAt !== null &&
      new Date(input.expiresAt).getTime() <= Date.now()
    ) {
      throw new AppError("VALIDATION", "Expiry must be in the future", { expose: true });
    }
    if (input.action === "assign_plan" && input.trial && !input.expiresAt) {
      throw new AppError("VALIDATION", "A trial must have an expiry date", { expose: true });
    }
    if (input.action === "set_override" && !FEATURES[input.feature].limit && input.limitValue !== null) {
      throw new AppError("VALIDATION", "This feature does not accept a limit", { expose: true });
    }
    const actorId = session.session.discordId;
    const ipAddress = clientIp(request, deps);
    return runWithTenant(
      {
        tenantId,
        actor: {
          id: actorId,
          sessionId: session.session.id,
          type: "platform",
          purpose: "platform",
        },
      },
      () =>
        deps.services.database.db.transaction(async (tx) => {
          // Use the same lock as server-slot creation, so plan/override/status
          // mutations cannot race a quota check and insert.
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${tenantId}, 0))`);
          const tenant = await getTenantById(tx, tenantId);
          if (!tenant || tenant.status === "deleted") throw new NotFoundError("Tenant not found");
          let before: unknown;
          let after: unknown;
          if (input.action === "suspend" || input.action === "reactivate") {
            const newStatus = input.action === "suspend" ? "suspended" : "active";
            if (
              (input.action === "suspend" && tenant.status !== "active") ||
              (input.action === "reactivate" && tenant.status !== "suspended")
            ) {
              throw new AppError("CONFLICT", "This status change is not valid for the current tenant", {
                expose: true,
              });
            }
            before = { status: tenant.status };
            const updated = await setTenantStatus(tx, tenantId, {
              status: newStatus,
              actorId,
              reason: input.reason,
            });
            after = { status: updated?.status };
          } else if (input.action === "assign_plan") {
            const plan = await getPlanById(tx, input.planId);
            if (!plan || plan.archivedAt)
              throw new AppError("VALIDATION", "Choose an active plan", { expose: true });
            const previous = await getActiveSubscription(tx, tenantId);
            before = previous
              ? {
                  id: previous.id,
                  planId: previous.planId,
                  status: previous.status,
                  expiresAt: previous.currentPeriodEnd,
                }
              : null;
            const created = await startSubscription(tx, {
              tenantId,
              planId: plan.id,
              source: "manual",
              createdBy: actorId,
              status: input.trial ? "trialing" : "active",
              currentPeriodEnd: input.expiresAt ? new Date(input.expiresAt) : null,
            });
            after = {
              id: created.id,
              planId: created.planId,
              status: created.status,
              expiresAt: created.currentPeriodEnd,
              source: created.source,
            };
          } else {
            const prior = (await listTenantEntitlementOverrides(tx, tenantId)).find(
              (entry) => entry.feature === input.feature,
            );
            before = prior
              ? {
                  feature: prior.feature,
                  enabled: prior.enabled,
                  limitValue: prior.limitValue,
                  expiresAt: prior.expiresAt,
                }
              : null;
            if (input.action === "set_override") {
              await setTenantEntitlementOverride(tx, {
                tenantId,
                feature: input.feature,
                enabled: input.enabled,
                limitValue: input.limitValue,
                expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
                grantedBy: actorId,
                reason: input.reason,
              });
              after = {
                feature: input.feature,
                enabled: input.enabled,
                limitValue: input.limitValue,
                expiresAt: input.expiresAt,
              };
            } else {
              if (!prior) throw new NotFoundError("Override not found");
              await deleteTenantEntitlementOverride(tx, tenantId, input.feature);
              after = null;
            }
          }
          const action = `platform.tenant.${input.action}`;
          const metadata = { previous: before, next: after, reason: input.reason };
          await writeAuditLog(tx, {
            actorId,
            actorType: "discord_user",
            action,
            targetType: "tenant",
            targetId: tenantId,
            result: "success",
            metadata,
            ipAddress,
          });
          await writeTenantAuditLog(tx, {
            tenantId,
            actorId,
            actorType: "discord_user",
            action,
            targetType: "tenant",
            targetId: tenantId,
            result: "success",
            metadata,
            ipAddress,
          });
          return json({ success: true, tenantId, action: input.action });
        }),
    );
  });
}
