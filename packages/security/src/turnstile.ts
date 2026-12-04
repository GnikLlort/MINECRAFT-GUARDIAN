import { TURNSTILE_SITEVERIFY_URL, TURNSTILE_TOKEN_TTL_SECONDS } from "@guardian/config";
import { ConfigurationError, newId } from "@guardian/shared";

export type TurnstileFailureReason =
  | "missing_token"
  | "token_too_long"
  | "invalid"
  | "hostname_mismatch"
  | "action_mismatch"
  | "cdata_mismatch"
  | "stale_challenge"
  | "future_challenge";

export interface TurnstileVerifyInput {
  /** The `cf-turnstile-response` token from the widget. */
  token: string;
  /** Unique per validation attempt, so a retry cannot be confused with a new token. */
  idempotencyKey: string;
  expectedHostname: string;
  expectedAction: string;
  expectedCdata?: string | null;
  remoteIp?: string | null;
  now?: Date;
}

export interface TurnstileVerifyResult {
  success: boolean;
  reason: TurnstileFailureReason | null;
  errorCodes: string[];
  hostname: string | null;
  action: string | null;
  cdata: string | null;
  challengeTs: Date | null;
}

interface SiteverifyResponse {
  success?: boolean;
  challenge_ts?: string;
  hostname?: string;
  action?: string;
  cdata?: string;
  "error-codes"?: string[];
}

export interface TurnstileOptions {
  secretKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  endpoint?: string;
}

/** Raised when Cloudflare cannot be reached. Callers must keep the member restricted. */
export class TurnstileUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TurnstileUnavailableError";
  }
}

const TEST_SECRET_PREFIXES = ["1x00000000000000000000", "2x00000000000000000000", "3x00000000000000000000"];
const MAX_TOKEN_LENGTH = 2048;
/** Clock-skew tolerance for `challenge_ts` values in the future. */
const FUTURE_TOLERANCE_MS = 60_000;

function failure(reason: TurnstileFailureReason, errorCodes: string[] = []): TurnstileVerifyResult {
  return { success: false, reason, errorCodes, hostname: null, action: null, cdata: null, challengeTs: null };
}

/**
 * Server-side Cloudflare Turnstile validation.
 *
 * Improvements over the reference implementation:
 *   - an idempotency key per attempt;
 *   - hostname, action and cdata (session) binding;
 *   - challenge freshness and clock-skew checks;
 *   - structured failures (never throws for a rejected token);
 *   - a distinct `TurnstileUnavailableError` when Cloudflare is unreachable.
 */
export async function verifyTurnstile(
  input: TurnstileVerifyInput,
  options: TurnstileOptions,
): Promise<TurnstileVerifyResult> {
  if (typeof input.token !== "string" || input.token.length === 0) return failure("missing_token");
  if (input.token.length > MAX_TOKEN_LENGTH) return failure("token_too_long");
  if (!options.secretKey) throw new ConfigurationError("Turnstile secret is not configured");

  const fetchImpl = options.fetchImpl ?? fetch;
  const body: Record<string, string> = {
    secret: options.secretKey,
    response: input.token,
    idempotency_key: input.idempotencyKey || newId(),
  };
  if (input.remoteIp) body.remoteip = input.remoteIp;

  let response: Response;
  try {
    response = await fetchImpl(options.endpoint ?? TURNSTILE_SITEVERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
  } catch (error) {
    throw new TurnstileUnavailableError("Turnstile validation is unreachable", { cause: error });
  }
  if (!response.ok) {
    throw new TurnstileUnavailableError(`Turnstile validation returned HTTP ${response.status}`);
  }

  let result: SiteverifyResponse;
  try {
    result = (await response.json()) as SiteverifyResponse;
  } catch (error) {
    throw new TurnstileUnavailableError("Turnstile validation returned an invalid response", { cause: error });
  }

  const errorCodes = Array.isArray(result["error-codes"]) ? result["error-codes"].map(String) : [];
  const hostname = typeof result.hostname === "string" ? result.hostname : null;
  const action = typeof result.action === "string" ? result.action : null;
  const cdata = typeof result.cdata === "string" ? result.cdata : null;
  const challengeTs = typeof result.challenge_ts === "string" ? new Date(result.challenge_ts) : null;
  const base = { errorCodes, hostname, action, cdata, challengeTs };

  if (result.success !== true) return { success: false, reason: "invalid", ...base };

  // Cloudflare's test secrets answer with a fixed hostname that does not match
  // the local development host. Production configuration refuses test keys, so
  // skipping the hostname check here cannot weaken production.
  const isTestSecret = TEST_SECRET_PREFIXES.some((prefix) => options.secretKey.startsWith(prefix));
  if (!isTestSecret && hostname?.toLowerCase() !== input.expectedHostname.toLowerCase()) {
    return { success: false, reason: "hostname_mismatch", ...base };
  }
  if (action !== input.expectedAction) return { success: false, reason: "action_mismatch", ...base };
  if (input.expectedCdata != null && cdata !== input.expectedCdata) {
    return { success: false, reason: "cdata_mismatch", ...base };
  }

  const now = input.now ?? new Date();
  if (challengeTs && !Number.isNaN(challengeTs.getTime())) {
    const ageMs = now.getTime() - challengeTs.getTime();
    if (ageMs > TURNSTILE_TOKEN_TTL_SECONDS * 1000) return { success: false, reason: "stale_challenge", ...base };
    if (ageMs < -FUTURE_TOLERANCE_MS) return { success: false, reason: "future_challenge", ...base };
  } else {
    return { success: false, reason: "stale_challenge", ...base };
  }

  return { success: true, reason: null, ...base };
}
