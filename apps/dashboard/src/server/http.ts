import {
  CSRF_HEADER_NAME,
  CSRF_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  TENANT_COOKIE_NAME,
} from "@guardian/config";
import type { FeatureKey, Permission } from "@guardian/permissions";
import { currentGuildId } from "@guardian/database";
import { AppError, toPublicError } from "@guardian/shared";
import { z } from "zod";
import type { TenantSession } from "./auth.js";
import { assertSameOrigin, getClientIp, readCookie, readCsrfHeader, readSessionCookie } from "./request.js";
import type { Services } from "./context.js";

export interface RouteDeps {
  services: Services;
  /**
   * Resolved by `withServices`. Direct handler calls (tests, internal tools)
   * may omit it; `guard` then authenticates from the request cookies.
   */
  session?: TenantSession | null;
}

/* -------------------------------------------------------------------------- */
/* Cookies                                                                     */
/* -------------------------------------------------------------------------- */

export interface CookieOptions {
  maxAgeSeconds?: number;
  httpOnly?: boolean;
  path?: string;
  sameSite?: "Lax" | "Strict" | "None";
  secure?: boolean;
  expires?: Date;
}

export function serializeCookie(name: string, value: string, options: CookieOptions = {}): string {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  parts.push(`Path=${options.path ?? "/"}`);
  if (options.maxAgeSeconds !== undefined)
    parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`);
  if (options.expires) parts.push(`Expires=${options.expires.toUTCString()}`);
  if (options.httpOnly !== false) parts.push("HttpOnly");
  parts.push(`SameSite=${options.sameSite ?? "Lax"}`);
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearCookie(name: string, secure: boolean, path = "/"): string {
  return serializeCookie(name, "", { maxAgeSeconds: 0, secure, path });
}

/** Session cookie: HttpOnly, SameSite=Lax, Secure outside development. */
export function sessionCookie(token: string, maxAgeSeconds: number, secure: boolean): string {
  return serializeCookie(SESSION_COOKIE_NAME, token, { maxAgeSeconds, secure, sameSite: "Lax" });
}

/**
 * CSRF cookie: readable by the dashboard's own scripts so they can echo the
 * value in the `x-csrf-token` header. The server compares it with the token
 * stored on the session, so a cross-site page cannot forge a mutation.
 */
export function csrfCookie(token: string, maxAgeSeconds: number, secure: boolean): string {
  return serializeCookie(CSRF_COOKIE_NAME, token, {
    maxAgeSeconds,
    secure,
    sameSite: "Lax",
    httpOnly: false,
  });
}

/* -------------------------------------------------------------------------- */
/* Responses                                                                   */
/* -------------------------------------------------------------------------- */

const SECURITY_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
};

export function json(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json; charset=utf-8", ...SECURITY_HEADERS, ...init.headers },
  });
}

export function redirect(location: string, headers: Record<string, string> = {}, status = 303): Response {
  return new Response(null, { status, headers: { location, ...SECURITY_HEADERS, ...headers } });
}

export function errorResponse(error: unknown, logger: Services["logger"]): Response {
  const { status, body } = toPublicError(error);
  if (status >= 500) logger.error({ err: error }, "request failed");
  else logger.warn({ err: error, status }, "request rejected");
  return json(body, { status });
}

export function withCookies(response: Response, cookies: string[]): Response {
  for (const cookie of cookies) response.headers.append("set-cookie", cookie);
  return response;
}

/* -------------------------------------------------------------------------- */
/* Request guards                                                              */
/* -------------------------------------------------------------------------- */

export interface GuardOptions {
  permission?: Permission;
  /**
   * False for routes that must work before a server is selected (server list,
   * onboarding, install). Tenant-owned repository calls still fail closed.
   */
  tenantOptional?: boolean;
  /** Only the immutable platform owner may call the handler. */
  platformOnly?: boolean;
  /** Plan feature that must be enabled for the active tenant. */
  feature?: FeatureKey;
  /** State-changing methods always require the CSRF token and a same-origin `Origin`. */
  mutation?: boolean;
  /** Extra permissions; the caller needs at least one. */
  anyOf?: Permission[];
  /** Only the tenant owner (or the platform owner) may call the handler. */
  ownerOnly?: boolean;
}

/**
 * Authenticates the session cookie, checks the permission and, for mutations,
 * the CSRF token and the `Origin` header. Returns the session or a Response
 * that must be returned to the client as is.
 */
export async function guard(
  request: Request,
  deps: RouteDeps,
  options: GuardOptions = {},
): Promise<TenantSession | Response> {
  const { services } = deps;
  const { auth, config, entitlements } = services;
  let session = deps.session ?? null;
  if (!session) {
    const authenticated = await auth.authenticate(readSessionCookie(request));
    if (authenticated) {
      session = await auth.resolveTenant(
        authenticated,
        readCookie(request.headers.get("cookie"), TENANT_COOKIE_NAME),
      );
    }
  }
  if (!session)
    return json({ error: { code: "UNAUTHORIZED", message: "Authentication required" } }, { status: 401 });
  // Compare the authenticated server-side identity, never a client-provided
  // role or a cached isOwner flag. Platform operations are independent of the
  // selected tenant, including when the owner selected a suspended tenant.
  if (options.platformOnly && session.session.discordId !== config.ownerDiscordId) {
    return json(
      { error: { code: "FORBIDDEN", message: "Only the platform owner can perform this action" } },
      { status: 403 },
    );
  }
  // Tenant-optional routes include server selection and bot installation.
  // They must remain usable when the session has selected a tenant the user
  // cannot administer; Discord/OAuth and the target tenant's permissions are
  // checked by those flows independently.
  if (
    !options.platformOnly &&
    !options.tenantOptional &&
    session.tenant &&
    !session.permissions.includes("dashboard.view")
  ) {
    return json(
      { error: { code: "FORBIDDEN", message: "Dashboard access requires a server role" } },
      { status: 403 },
    );
  }
  if (options.ownerOnly && session.tenantRole !== "TENANT_OWNER") {
    return json(
      { error: { code: "FORBIDDEN", message: "Only the server owner can perform this action" } },
      { status: 403 },
    );
  }
  if (!options.tenantOptional && !session.tenant) {
    return json(
      {
        error: {
          code: "TENANT_REQUIRED",
          message: "Select a Discord server first, or add Guardian to a server you manage",
        },
      },
      { status: 409 },
    );
  }
  if (session.tenant && !options.platformOnly) {
    if (session.tenant.status !== "active") {
      return json(
        { error: { code: "FORBIDDEN", message: "This server is suspended. Contact the platform owner." } },
        { status: 403 },
      );
    }
    if (options.feature && !(await entitlements.hasFeature(session.tenant.id, options.feature))) {
      throw new AppError("FORBIDDEN", "This feature is not included in the server's plan", {
        statusCode: 402,
        expose: true,
        details: { feature: options.feature },
      });
    }
  }
  if (options.permission) auth.requirePermission(session, options.permission);
  if (options.anyOf && options.anyOf.length > 0) {
    const allowed = options.anyOf.some((permission) => session.permissions.includes(permission));
    if (!allowed)
      throw new AppError("FORBIDDEN", "You do not have permission to perform this action", { expose: true });
  }
  if (options.mutation) {
    assertSameOrigin(request, config.appUrl);
    auth.verifyCsrf(session, readCsrfHeader(request));
  }
  return session;
}

/**
 * The Discord guild of the tenant the request acts on. The session is
 * authoritative; the ambient tenant scope is the fallback for handlers that
 * resolve the tenant themselves, and DISCORD_GUILD_ID only for a legacy
 * single-server installation.
 */
export function activeGuildId(session: TenantSession | null, services: Services): string {
  return session?.tenant?.guildId ?? currentGuildId() ?? services.config.discordGuildId;
}

export function isResponse(value: unknown): value is Response {
  return value instanceof Response;
}

export function clientIp(request: Request, deps: RouteDeps): string | null {
  return getClientIp(request, deps.services.config.trustProxyHops);
}

/** Runs a handler and turns thrown application errors into JSON responses. */
export async function handle(deps: RouteDeps, run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    return errorResponse(error, deps.services.logger);
  }
}

export const uuidParam = z.string().uuid("must be a valid ID");

/** Validates an ID taken from the path and reports a bad one as a 400. */
export function parseUuid(value: string): string {
  const result = uuidParam.safeParse(value);
  if (!result.success) throw new AppError("VALIDATION", "The ID in the path is not valid", { expose: true });
  return result.data;
}

/** Parses and validates a JSON body. */
export async function readJson<S extends z.ZodType>(request: Request, schema: S): Promise<z.output<S>> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    throw new AppError("VALIDATION", "A JSON body is required", { expose: true });
  }
  const result = schema.safeParse(raw);
  if (!result.success)
    throw new AppError("VALIDATION", "Invalid request body", { details: result.error.issues, expose: true });
  return result.data;
}

/** Reads an integer query parameter, clamped to a range. */
export function queryInt(url: URL, name: string, fallback: number, min: number, max: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new AppError("VALIDATION", `${name} must be an integer between ${min} and ${max}`, {
      expose: true,
    });
  }
  return value;
}

export function queryString(url: URL, name: string, maxLength = 200): string | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null || raw.trim() === "") return undefined;
  return raw.trim().slice(0, maxLength);
}
export { CSRF_HEADER_NAME };
