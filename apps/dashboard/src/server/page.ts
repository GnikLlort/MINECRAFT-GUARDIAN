import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE_NAME } from "@guardian/config";
import type { Permission } from "@guardian/permissions";
import type { AuthenticatedSession } from "./auth.js";
import { getServices, type Services } from "./context.js";

export interface PageContext {
  services: Services;
  session: AuthenticatedSession;
}

/** Loads the services and the session, or redirects to the login page. */
export async function requirePageSession(nextPath = "/"): Promise<PageContext> {
  const services = await getServices();
  const store = await cookies();
  const session = await services.auth.authenticate(store.get(SESSION_COOKIE_NAME)?.value);
  if (!session) redirect(`/login?next=${encodeURIComponent(nextPath)}`);
  return { services, session };
}

export function can(session: AuthenticatedSession, permission: Permission): boolean {
  return session.isOwner || session.permissions.includes(permission);
}

export function canAny(session: AuthenticatedSession, permissions: Permission[]): boolean {
  return session.isOwner || permissions.some((permission) => session.permissions.includes(permission));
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
