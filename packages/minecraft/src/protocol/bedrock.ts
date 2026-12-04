import { createSocket, type Socket } from "node:dgram";
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { PingError, type PingOptions, type PingResult } from "./types.js";

/** RakNet "offline message data" magic. */
const MAGIC = Buffer.from([0x00, 0xff, 0xff, 0x00, 0xfe, 0xfe, 0xfe, 0xfe, 0xfd, 0xfd, 0xfd, 0xfd, 0x12, 0x34, 0x56, 0x78]);
const UNCONNECTED_PING = 0x01;
const UNCONNECTED_PONG = 0x1c;
const MIN_PONG_LENGTH = 1 + 8 + 8 + MAGIC.length;
const MAX_PONG_LENGTH = 4_096;

export interface BedrockOptions extends PingOptions {
  /** RakNet only: skip the MOTD sanity check. Never set in production. */
  allowBarePong?: boolean;
}

/**
 * RakNet unconnected ping (Bedrock Edition, and Java servers with Bedrock
 * support such as Geyser).
 *
 *   -> 0x01 | time(8) | MAGIC | client GUID(8)
 *   <- 0x1c | time(8) | server GUID(8) | MAGIC | length u16 | "MCPE;..." string
 *
 * Bedrock Dedicated Server 26.70 and later no longer answer this on the
 * game port when it is forced to RakNet: it replies with a bare 33-byte pong
 * that carries no MOTD. That is reported as `unsupported_protocol`, never as
 * "offline".
 */
export function pingRakNet(options: BedrockOptions): Promise<PingResult> {
  return new Promise<PingResult>((resolve, reject) => {
    const started = performance.now();
    const socket: Socket = createSocket("udp4");
    const clientGuid = randomBytes(8);
    if (clientGuid.every((byte) => byte === 0)) clientGuid[0] = 1;

    const packet = Buffer.concat([Buffer.from([UNCONNECTED_PING]), Buffer.alloc(8), MAGIC, clientGuid]);
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // Already closed.
      }
      fn();
    };

    const timer = setTimeout(() => {
      finish(() => reject(new PingError("timeout", `No RakNet pong within ${options.timeoutMs}ms`)));
    }, options.timeoutMs);

    socket.on("error", (error: NodeJS.ErrnoException) => {
      finish(() => {
        if (error.code === "ENOTFOUND" || error.code === "EAI_AGAIN") {
          reject(new PingError("dns", `Host not found: ${options.host}`));
        } else {
          reject(new PingError("network", error.message, { cause: error }));
        }
      });
    });

    socket.on("message", (message: Buffer) => {
      if (message.length < MIN_PONG_LENGTH || message[0] !== UNCONNECTED_PONG) return;
      if (!message.subarray(17, 17 + MAGIC.length).equals(MAGIC)) {
        finish(() => reject(new PingError("invalid_response", "RakNet pong has an invalid magic")));
        return;
      }
      const latencyMs = Math.round(performance.now() - started);
      const lengthOffset = 17 + MAGIC.length;
      if (message.length < lengthOffset + 2) {
        finish(() => reject(new PingError("unsupported_protocol", "RakNet pong carries no MOTD")));
        return;
      }
      const stringLength = message.readUInt16BE(lengthOffset);
      if (stringLength === 0 || message.length < lengthOffset + 2 + stringLength) {
        finish(() => reject(new PingError("unsupported_protocol", "RakNet pong carries no MOTD")));
        return;
      }
      if (stringLength > MAX_PONG_LENGTH) {
        finish(() => reject(new PingError("invalid_response", "RakNet MOTD is too long")));
        return;
      }
      const advertisement = message.toString("utf8", lengthOffset + 2, lengthOffset + 2 + stringLength);
      finish(() => resolve(parseAdvertisement(advertisement, latencyMs, "raknet")));
    });

    socket.send(packet, options.port, options.host, (error) => {
      if (error) {
        finish(() => reject(new PingError("network", error.message, { cause: error })));
      }
    });
  });
}

/**
 * `MCPE;<motd>;<protocol>;<version>;<online>;<max>;<serverId>;<subMotd>;<gameType>;...`
 * The number of fields varies between server implementations.
 */
export function parseAdvertisement(
  advertisement: string,
  latencyMs: number,
  transportUsed: "raknet" | "nethernet",
): PingResult {
  const parts = advertisement.split(";");
  if (parts[0] !== "MCPE" || parts.length < 6) {
    throw new PingError("invalid_response", "RakNet advertisement is not an MCPE status string");
  }
  const int = (value: string | undefined): number | null => {
    if (value === undefined) return null;
    const parsed = Number.parseInt(value, 10);
    return Number.isInteger(parsed) ? parsed : null;
  };
  const motd = [parts[1], parts[7]].filter((part): part is string => typeof part === "string" && part.length > 0).join(" — ");
  return {
    online: true,
    latencyMs,
    transportUsed,
    version: parts[3] && parts[3].length > 0 ? parts[3] : null,
    protocol: int(parts[2]),
    playersOnline: int(parts[4]),
    playersMax: int(parts[5]),
    // RakNet never returns a player sample.
    playerSample: [],
    motd: motd.length > 0 ? motd : null,
    favicon: null,
    gameType: int(parts[8]),
    level: null,
  };
}

/* -------------------------------- NetherNet -------------------------------- */

interface NetherNetJoinResponse {
  name?: unknown;
  protocol?: unknown;
  version?: unknown;
  level?: unknown;
  players?: unknown;
  maxPlayers?: unknown;
  gameType?: unknown;
}

/**
 * NetherNet capability check (Bedrock Dedicated Server 26.50 and later).
 *
 * `GET http://host:port/v1/join` answers 2xx `application/json` with
 * `{name, protocol, version, level, players, maxPlayers, gameType}`. Any other
 * status means the endpoint does not speak NetherNet. Plain HTTP is used on
 * purpose: BDS 26.51/26.52 reject TLS on this port.
 */
export function pingNetherNet(options: BedrockOptions): Promise<PingResult> {
  return new Promise<PingResult>((resolve, reject) => {
    const started = performance.now();
    const req = httpRequest(
      {
        host: options.host,
        port: options.port,
        path: "/v1/join",
        method: "GET",
        headers: { Accept: "application/json", "User-Agent": "MinecraftGuardian/1.0" },
        timeout: options.timeoutMs,
      },
      (response) => {
        const status = response.statusCode ?? 0;
        const contentType = String(response.headers["content-type"] ?? "");
        if (status < 200 || status >= 300) {
          response.resume();
          reject(
            new PingError(
              "unsupported_protocol",
              status === 502 || status === 404 || status === 400
                ? `NetherNet is not available on ${options.host}:${options.port} (HTTP ${status})`
                : `NetherNet capability check returned HTTP ${status}`,
            ),
          );
          return;
        }
        if (!contentType.toLowerCase().includes("application/json")) {
          response.resume();
          reject(new PingError("unsupported_protocol", `NetherNet endpoint answered with ${contentType || "no content type"}`));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 65_536) {
            req.destroy();
            reject(new PingError("invalid_response", "NetherNet response is too large"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          const latencyMs = Math.round(performance.now() - started);
          let body: NetherNetJoinResponse;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as NetherNetJoinResponse;
          } catch (error) {
            reject(new PingError("invalid_response", "NetherNet response is not valid JSON", { cause: error }));
            return;
          }
          const int = (value: unknown): number | null =>
            typeof value === "number" && Number.isInteger(value) ? value : null;
          const text = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);
          resolve({
            online: true,
            latencyMs,
            transportUsed: "nethernet",
            version: text(body.version),
            protocol: int(body.protocol),
            playersOnline: int(body.players),
            playersMax: int(body.maxPlayers),
            // NetherNet exposes no player sample and no server icon.
            playerSample: [],
            motd: text(body.name),
            favicon: null,
            gameType: int(body.gameType),
            level: text(body.level),
          });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new PingError("timeout", `No NetherNet response within ${options.timeoutMs}ms`));
    });
    req.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") reject(new PingError("connect_refused", "Connection refused"));
      else if (error.code === "ENOTFOUND" || error.code === "EAI_AGAIN") reject(new PingError("dns", `Host not found: ${options.host}`));
      else reject(new PingError("network", error.message, { cause: error }));
    });
    req.end();
  });
}

export type BedrockTransport = "auto" | "raknet" | "nethernet";

/**
 * Bedrock status check.
 *
 * `auto` races both transports and returns the first online answer, which is
 * what makes the monitor work across the RakNet-to-NetherNet transition. A
 * transport that reports `unsupported_protocol` never counts as "offline".
 */
export async function pingBedrock(
  options: BedrockOptions & { transport?: BedrockTransport },
): Promise<PingResult> {
  const transport = options.transport ?? "auto";
  if (transport === "raknet") return pingRakNet(options);
  if (transport === "nethernet") return pingNetherNet(options);

  const attempts = await Promise.allSettled([pingNetherNet(options), pingRakNet(options)]);
  const errors = attempts
    .filter((attempt): attempt is PromiseRejectedResult => attempt.status === "rejected")
    .map((attempt) => attempt.reason as unknown);

  const winner = attempts.find((attempt): attempt is PromiseFulfilledResult<PingResult> => attempt.status === "fulfilled");
  if (winner) return winner.value;

  // Prefer a definite "not supported here" answer over a generic network error.
  const unsupported = errors.find((error): error is PingError => error instanceof PingError && error.code === "unsupported_protocol");
  if (unsupported) throw unsupported;

  // A refusal or timeout from both transports means the server is unreachable.
  const network = errors.find((error): error is PingError => error instanceof PingError && error.code !== "protocol_error" && error.code !== "invalid_response");
  if (network) throw network;
  throw (errors[0] as PingError) ?? new PingError("network", "Both Bedrock transports failed");
}
