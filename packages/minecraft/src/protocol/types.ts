export type PingErrorCode =
  | "dns"
  | "connect_refused"
  | "timeout"
  | "network"
  | "status_disabled"
  | "protocol_error"
  | "invalid_response"
  | "unsupported_protocol";

/** A ping failed in a way that is described by `code`, never by a stack trace. */
export class PingError extends Error {
  constructor(
    readonly code: PingErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "PingError";
  }
}

export interface PingResult {
  online: true;
  latencyMs: number;
  /** Which wire protocol produced the answer. */
  transportUsed: "tcp" | "raknet" | "nethernet";
  version: string | null;
  protocol: number | null;
  playersOnline: number | null;
  playersMax: number | null;
  /** Player names, only available from the Java status response. */
  playerSample: string[];
  motd: string | null;
  /** Data URI, only available from the Java status response. */
  favicon: string | null;
  /** Bedrock game mode (0 survival, 1 creative, 2 adventure), when reported. */
  gameType: number | null;
  /** Bedrock level name, when reported over NetherNet. */
  level: string | null;
}

export interface PingOptions {
  host: string;
  port: number;
  timeoutMs: number;
  /** Java only: resolve `_minecraft._tcp` SRV records. Defaults to true. */
  srv?: boolean;
  /** Injected in tests. */
  lookupSrv?: (host: string) => Promise<{ target: string; port: number }[]>;
}

export type PingFn = (options: PingOptions) => Promise<PingResult>;
