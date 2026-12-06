import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE_NAME, TENANT_COOKIE_NAME } from "@guardian/config";
import type { Permission } from "@guardian/permissions";
import { runWithTenant } from "@guardian/database";
import type { TenantSession } from "./auth.js";
import { getServices, type Services } from "./context.js";

export interface PageContext {
  services: Services;
  session: TenantSession;
}

/**
 * Loads the services and the session, then binds it to the selected tenant.
 * Without a tenant the page redirects to the server switcher unless
 * `requireTenant` is false (the switcher and onboarding pages).
 */
export async function requirePageSession(
  nextPath = "/",
  options: { requireTenant?: boolean } = {},
): Promise<PageContext> {
  const services = await getServices();
  const store = await cookies();
  const authenticated = await services.auth.authenticate(store.get(SESSION_COOKIE_NAME)?.value);
  if (!authenticated) redirect(`/login?next=${encodeURIComponent(nextPath)}`);
  const session = await services.auth.resolveTenant(
    authenticated,
    store.get(TENANT_COOKIE_NAME)?.value ?? null,
  );
  if ((options.requireTenant ?? true) && !session.tenant) redirect("/servers");
  return { services, session };
}

/**
 * Runs a Server Component's tenant-owned reads inside an explicit async scope.
 * Next renders route segments independently, so ambient state set while loading
 * the session is not a reliable boundary for the page's subsequent queries.
 */
export function withPageTenantScope<T>(session: TenantSession, fn: () => T): T {
  const tenant = session.tenant;
  if (!tenant) throw new Error("Tenant required");
  return runWithTenant(
    {
      tenantId: tenant.id,
      guildId: tenant.guildId,
      actor: {
        id: session.user.discordId,
        sessionId: session.session.id,
        type: "discord",
        purpose: "user",
      },
    },
    fn,
  );
}

/**
 * Permissions inside the active tenant. Being the platform owner is not a
 * tenant role: the owner console is gated by `platformOnly`, and tenant pages
 * require a membership like everyone else.
 */
export function can(session: TenantSession, permission: Permission): boolean {
  return session.permissions.includes(permission);
}

export function canAny(session: TenantSession, permissions: Permission[]): boolean {
  return permissions.some((permission) => session.permissions.includes(permission));
}

/** True only for the owner of the active Discord server. */
export function isTenantOwner(session: TenantSession): boolean {
  return session.tenantRole === "TENANT_OWNER";
}

/** Reads a positive integer query parameter. */
export function intParam(
  value: string | string[] | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = Array.isArray(value) ? value[0] : value;
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

export function stringParam(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw === undefined || raw === "" ? undefined : raw;
}
