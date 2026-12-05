import { createHmac, randomUUID } from "node:crypto";
import { getTenantScope } from "./tenant-scope.js";

export type ContextRole = "guardian_app" | "guardian_bot" | "guardian_worker";

export interface TenantAssertionOptions {
  secret: string | Buffer;
  databaseRole: ContextRole;
  ttlSeconds?: number;
  issuer?: string;
  audience?: string;
  keyId?: string;
}

/**
 * Issues a compact HMAC assertion for one transaction. It is not an access
 * token for users: it is minted only from server-side AsyncLocalStorage state,
 * verified against live tenant/membership rows by PostgreSQL, and expires
 * after at most sixty seconds. The database SQL login never receives the key.
 */
export function createTenantAssertion(options: TenantAssertionOptions): string | null {
  const scope = getTenantScope();
  if (!scope?.tenantId || !scope.actor) return null;
  const now = Math.floor(Date.now() / 1000);
  const ttl = Math.min(60, Math.max(1, options.ttlSeconds ?? 30));
  const claims = {
    iss: options.issuer ?? "minecraft-guardian",
    aud: options.audience ?? "guardian-postgres",
    role: options.databaseRole,
    kid: options.keyId ?? "current",
    tenant: scope.tenantId,
    actor: scope.actor.id,
    ...(scope.actor.sessionId ? { sid: scope.actor.sessionId } : {}),
    actor_type: scope.actor.type,
    purpose: scope.actor.purpose,
    iat: now,
    exp: now + ttl,
    jti: randomUUID(),
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signature = createHmac("sha256", options.secret).update(payload, "ascii").digest("base64url");
  return `${payload}.${signature}`;
}
