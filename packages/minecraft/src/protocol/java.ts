import { createConnection, type Socket } from "node:net";
import { promises as dns } from "node:dns";
import { PingError, type PingOptions, type PingResult } from "./types.js";
import { resolvePublicAddress, validateHost, validatePort, withDnsTimeout } from "./network.js";
import { isIP } from "node:net";

const MAX_RESPONSE_BYTES = 1_048_576;
const MAX_FAVICON_LENGTH = 65_536;
/** Time allowed for the optional ping/pong round trip after the status response. */
const PING_TIMEOUT_MS = 2_000;

/* ------------------------------- VarInt I/O ------------------------------- */

class ByteWriter {
  private chunks: Buffer[] = [];

  get length(): number {
    return this.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  }

  push(buffer: Buffer): void {
    this.chunks.push(buffer);
  }

  varInt(value: number): void {
    let remaining = value >>> 0;
    const bytes: number[] = [];
    do {
      let byte = remaining & 0x7f;
      remaining >>>= 7;
      if (remaining !== 0) byte |= 0x80;
      bytes.push(byte);
    } while (remaining !== 0);
    this.push(Buffer.from(bytes));
  }

  string(value: string): void {
    const encoded = Buffer.from(value, "utf8");
    this.varInt(encoded.length);
    this.push(encoded);
  }

  u16(value: number): void {
    const buffer = Buffer.alloc(2);
    buffer.writeUInt16BE(value & 0xffff);
    this.push(buffer);
  }

  i64(value: bigint): void {
    const buffer = Buffer.alloc(8);
    buffer.writeBigInt64BE(value);
    this.push(buffer);
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

/** A packet is a VarInt length followed by that many bytes. */
function framed(payload: Buffer): Buffer {
  const writer = new ByteWriter();
  writer.varInt(payload.length);
  writer.push(payload);
  return writer.toBuffer();
}

class ByteReader {
  private offset = 0;

  constructor(private readonly buffer: Buffer) {}

  get remaining(): number {
    return this.buffer.length - this.offset;
  }

  varInt(): number {
    const value = this.tryVarInt();
    if (value === null) throw new PingError("protocol_error", "Truncated VarInt");
    return value;
  }

  /**
   * Reads a VarInt, returning null when the buffer ends before the value is
   * complete (more data is expected). Throws only for a malformed value.
   */
  tryVarInt(): number | null {
    let result = 0;
    let shift = 0;
    let offset = this.offset;
    while (true) {
      if (offset >= this.buffer.length) return null;
      const byte = this.buffer[offset] as number;
      offset += 1;
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        this.offset = offset;
        return result >>> 0;
      }
      shift += 7;
      if (shift > 35) throw new PingError("protocol_error", "VarInt is too long");
    }
  }

  string(): string {
    const length = this.varInt();
    if (length > this.remaining) throw new PingError("protocol_error", "Truncated string");
    const value = this.buffer.toString("utf8", this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  i64(): bigint {
    if (this.remaining < 8) throw new PingError("protocol_error", "Truncated long");
    const value = this.buffer.readBigInt64BE(this.offset);
    this.offset += 8;
    return value;
  }
}

/* ------------------------------ Text flattening --------------------------- */

interface TextComponent {
  text?: string;
  translate?: string;
  extra?: unknown[];
  color?: string;
  bold?: boolean;
  italic?: boolean;
  underlined?: boolean;
  strikethrough?: boolean;
  obfuscated?: boolean;
}

const SECTION_COLOURS: Record<string, string> = {
  "0": "black",
  "1": "dark_blue",
  "2": "dark_green",
  "3": "dark_aqua",
  "4": "dark_red",
  "5": "dark_purple",
  "6": "gold",
  "7": "gray",
  "8": "dark_gray",
  "9": "blue",
  a: "green",
  b: "aqua",
  c: "red",
  d: "light_purple",
  e: "yellow",
  f: "white",
  k: "obfuscated",
  l: "bold",
  m: "strikethrough",
  n: "underlined",
  o: "italic",
  r: "reset",
};

/** Converts a status description (text component or legacy section string) to plain text. */
export function flattenDescription(value: unknown, depth = 0): string {
  if (depth > 16) return "";
  if (typeof value === "string") return stripSectionCodes(value);
  if (Array.isArray(value)) return value.map((item) => flattenDescription(item, depth + 1)).join("");
  if (value && typeof value === "object") {
    const component = value as TextComponent;
    let text = typeof component.text === "string" ? component.text : "";
    if (typeof component.translate === "string") text += component.translate;
    if (Array.isArray(component.extra)) {
      text += component.extra.map((item) => flattenDescription(item, depth + 1)).join("");
    }
    return stripSectionCodes(text);
  }
  return "";
}

/** Removes legacy colour/format codes. Whitespace inside components is kept. */
function stripSectionCodes(input: string): string {
  return input.replace(/\u00a7[0-9a-fk-or]/gi, "");
}

/** Parses the colour of the first component, for display purposes. */
export function descriptionColour(value: unknown): string | null {
  if (typeof value === "string") {
    const match = /\u00a7([0-9a-f])/i.exec(value);
    return match ? (SECTION_COLOURS[(match[1] as string).toLowerCase()] ?? null) : null;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const colour = (value as TextComponent).color;
    return typeof colour === "string" ? colour : null;
  }
  return null;
}

/* ---------------------------------- SRV ----------------------------------- */

async function defaultLookupSrv(host: string): Promise<{ target: string; port: number }[]> {
  const records = await dns.resolveSrv(`_minecraft._tcp.${host}.`);
  // Lower priority first; weight breaks ties (RFC 2782).
  return records
    .slice()
    .sort((a, b) => a.priority - b.priority || b.weight - a.weight)
    .map((record) => ({ target: record.name, port: record.port }));
}

/* --------------------------------- Status --------------------------------- */

interface StatusResponse {
  version?: { name?: unknown; protocol?: unknown };
  players?: { max?: unknown; online?: unknown; sample?: unknown };
  description?: unknown;
  favicon?: unknown;
  enforcesSecureChat?: unknown;
}

export interface JavaStatus {
  version: string | null;
  protocol: number | null;
  playersOnline: number | null;
  playersMax: number | null;
  playerSample: string[];
  motd: string | null;
  favicon: string | null;
  enforcesSecureChat: boolean | null;
}

function toInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

/**
 * Java Edition Server List Ping.
 *
 *   handshake  0x00  protocol VarInt(-1), address, port u16, next state 1
 *   request    0x00
 *   response   0x00  JSON string
 *   ping       0x01  long  ->  pong 0x01 long
 *
 * The SRV record, when present, is a complete redirect: the handshake address
 * is the SRV target.
 */
export async function pingJava(options: PingOptions): Promise<PingResult> {
  const started = performance.now();
  let host = validateHost(options.host);
  let port = options.port;
  validatePort(port);
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 30_000) {
    throw new PingError("timeout", "Invalid Minecraft monitoring timeout");
  }
  const dnsTimeoutMs = Math.min(options.timeoutMs, 5_000);

  if (options.srv !== false && (!isIP(host) || options.lookupSrv)) {
    const lookup = options.lookupSrv ?? defaultLookupSrv;
    let records: { target: string; port: number }[];
    try {
      records = await withDnsTimeout(lookup(host), dnsTimeoutMs);
    } catch (error) {
      // Only an absent record permits fallback. DNS outages and timeouts fail
      // closed instead of silently routing to a different endpoint.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENODATA" && code !== "ENOTFOUND") {
        throw new PingError("dns", "Minecraft SRV lookup failed");
      }
      records = [];
    }
    const first = records[0];
    if (first) {
      host = validateHost(first.target);
      port = first.port;
      validatePort(port);
    }
  }

  // Pin the connection to a validated numeric IP; passing a hostname to
  // createConnection would perform a second, potentially rebinding lookup.
  const address = await resolvePublicAddress(host, dnsTimeoutMs);
  const socket = createConnection({ host: address, port, family: isIP(address) as 4 | 6 });
  socket.setTimeout(options.timeoutMs);

  const statusPromise = new Promise<{ json: string; latencyMs: number }>((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let settled = false;
    const deadline = setTimeout(() => {
      socket.destroy();
      finish(() => reject(new PingError("timeout", "Minecraft status request timed out")));
    }, options.timeoutMs);
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      fn();
    };

    socket.on("connect", () => {
      const handshake = new ByteWriter();
      handshake.varInt(0x00);
      handshake.varInt(-1);
      handshake.string(host);
      handshake.u16(port);
      handshake.varInt(1);
      socket.write(framed(handshake.toBuffer()));
      socket.write(framed(Buffer.from([0x00])));
    });

    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > MAX_RESPONSE_BYTES) {
        socket.destroy();
        finish(() => reject(new PingError("invalid_response", "Status response is too large")));
        return;
      }
      let packetId: number;
      let text: string;
      try {
        const reader = new ByteReader(buffer);
        const length = reader.tryVarInt();
        if (length === null) return;
        if (length > MAX_RESPONSE_BYTES) {
          socket.destroy();
          finish(() => reject(new PingError("invalid_response", "Status response is too large")));
          return;
        }
        if (reader.remaining < length) return;
        const start = buffer.length - reader.remaining;
        const packet = new ByteReader(buffer.subarray(start, start + length));
        packetId = packet.varInt();
        text = packet.string();
      } catch (error) {
        socket.destroy();
        finish(() =>
          reject(error instanceof PingError ? error : new PingError("protocol_error", "Malformed status packet", { cause: error })),
        );
        return;
      }

      if (packetId === 0x00) {
        // Either the status response (first packet) or a disconnect packet
        // with a reason (also 0x00, in the login state).
        if (!text.startsWith("{")) {
          finish(() => reject(new PingError("status_disabled", `Server refused the status request: ${text.slice(0, 120)}`)));
          socket.destroy();
          return;
        }
        const latencyMs = Math.round(performance.now() - started);
        finish(() => resolve({ json: text, latencyMs }));
        // Measure the ping/pong round trip, then close.
        void measurePing(socket).catch(() => undefined);
      } else {
        finish(() => reject(new PingError("protocol_error", `Unexpected packet 0x${packetId.toString(16)}`)));
        socket.destroy();
      }
    });

    socket.on("timeout", () => {
      socket.destroy();
      finish(() => reject(new PingError("timeout", `No response within ${options.timeoutMs}ms`)));
    });

    socket.on("error", (error: NodeJS.ErrnoException) => {
      const code = error.code;
      if (code === "ECONNREFUSED") finish(() => reject(new PingError("connect_refused", "Connection refused")));
      else if (code === "ENOTFOUND" || code === "EAI_AGAIN") finish(() => reject(new PingError("dns", `Host not found: ${host}`)));
      else finish(() => reject(new PingError("network", "Minecraft server connection failed", { cause: error })));
    });

    socket.on("close", () => {
      finish(() => reject(new PingError("status_disabled", "Connection closed before a status response")));
    });
  });

  const { json, latencyMs } = await statusPromise;

  let parsed: StatusResponse;
  try {
    parsed = JSON.parse(json) as StatusResponse;
  } catch (error) {
    throw new PingError("invalid_response", "Status response is not valid JSON", { cause: error });
  }

  const sample = Array.isArray(parsed.players?.sample)
    ? parsed.players.sample
        .map((entry) => (entry && typeof entry === "object" ? (entry as { name?: unknown }).name : null))
        .filter((name): name is string => typeof name === "string")
        .slice(0, 50)
    : [];
  const favicon = typeof parsed.favicon === "string" && parsed.favicon.length <= MAX_FAVICON_LENGTH ? parsed.favicon : null;

  return {
    online: true,
    latencyMs,
    transportUsed: "tcp",
    version: typeof parsed.version?.name === "string" ? parsed.version.name : null,
    protocol: toInt(parsed.version?.protocol),
    playersOnline: toInt(parsed.players?.online),
    playersMax: toInt(parsed.players?.max),
    playerSample: sample,
    motd: flattenDescription(parsed.description).trim() || null,
    favicon,
    gameType: null,
    level: null,
  };
}

/** Sends a ping packet and waits for the pong; resolves with the round-trip time. */
function measurePing(socket: Socket): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const payload = BigInt(Date.now());
    const writer = new ByteWriter();
    writer.varInt(0x01);
    writer.i64(payload);
    const packet = framed(writer.toBuffer());
    const started = performance.now();

    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
      clearTimeout(timer);
    };
    const onData = (chunk: Buffer) => {
      try {
        const reader = new ByteReader(chunk);
        const length = reader.tryVarInt();
        if (length === null || reader.remaining < length) return;
        const start = chunk.length - reader.remaining;
        const packetReader = new ByteReader(chunk.subarray(start, start + length));
        if (packetReader.varInt() !== 0x01) return;
        if (packetReader.remaining < 8) return;
        packetReader.i64();
        cleanup();
        resolve(Math.round(performance.now() - started));
        socket.end();
      } catch {
        // Wait for more data.
      }
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => {
      cleanup();
      reject(new PingError("network", "Connection closed during ping"));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new PingError("timeout", "Pong not received"));
      socket.destroy();
    }, PING_TIMEOUT_MS);

    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
    socket.write(packet);
  });
}
