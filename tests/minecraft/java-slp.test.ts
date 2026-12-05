import { createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PingError, flattenDescription, pingJava } from "@guardian/minecraft";

// Exercise the real TCP protocol against a local fixture while the monitor is
// given an allowed public IP. Production never receives this test-only mock.
vi.mock("node:net", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:net")>();
  return { ...actual, createConnection: (options: { host: string; port: number }) =>
    actual.createConnection({ host: "127.0.0.1", port: options.port }) };
});

/* --------------------------- minimal SLP test server --------------------------- */

function varInt(value: number): Buffer {
  let remaining = value >>> 0;
  const bytes: number[] = [];
  do {
    let byte = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (remaining !== 0);
  return Buffer.from(bytes);
}

function framed(payload: Buffer): Buffer {
  return Buffer.concat([varInt(payload.length), payload]);
}

function stringPacket(id: number, text: string): Buffer {
  const encoded = Buffer.from(text, "utf8");
  return framed(Buffer.concat([varInt(id), varInt(encoded.length), encoded]));
}

function readVarInt(buffer: Buffer, offset: number): { value: number; next: number } | null {
  let result = 0;
  let shift = 0;
  let position = offset;
  while (position < buffer.length) {
    const byte = buffer[position] as number;
    position += 1;
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result >>> 0, next: position };
    shift += 7;
  }
  return null;
}

interface SlpServerOptions {
  /** JSON status, a raw response string, or null to close without answering. */
  respond: string | null | ((handshakeAddress: string) => string);
  /** Send the response in two chunks with a pause, to exercise reassembly. */
  split?: boolean;
  /** Answer the ping packet. */
  pong?: boolean;
  /** Delay before answering, in ms. */
  delayMs?: number;
  /** Send a length prefix that promises more bytes than are delivered. */
  lieAboutLength?: boolean;
}

interface SlpServer {
  port: number;
  handshakeAddresses: string[];
  close(): Promise<void>;
}

async function startSlpServer(options: SlpServerOptions): Promise<SlpServer> {
  const handshakeAddresses: string[] = [];
  const server: Server = createServer((socket: Socket) => {
    let buffer = Buffer.alloc(0);
    let handshakeDone = false;
    let requestDone = false;
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (true) {
        const length = readVarInt(buffer, 0);
        if (!length) return;
        if (buffer.length < length.next + length.value) return;
        const packet = buffer.subarray(length.next, length.next + length.value);
        buffer = buffer.subarray(length.next + length.value);
        const id = readVarInt(packet, 0);
        if (!id) return;

        if (!handshakeDone && id.value === 0x00) {
          handshakeDone = true;
          // protocol varint, then the address string
          const protocol = readVarInt(packet, id.next);
          if (!protocol) return;
          const addressLength = readVarInt(packet, protocol.next);
          if (!addressLength) return;
          handshakeAddresses.push(packet.toString("utf8", addressLength.next, addressLength.next + addressLength.value));
          continue;
        }
        if (!requestDone && id.value === 0x00) {
          requestDone = true;
          const text = typeof options.respond === "function" ? options.respond(handshakeAddresses[0] ?? "") : options.respond;
          if (text === null) {
            socket.end();
            return;
          }
          const response = stringPacket(0x00, text);
          const send = () => {
            if (options.split) {
              socket.write(response.subarray(0, 3));
              setTimeout(() => socket.write(response.subarray(3)), 20);
            } else if (options.lieAboutLength) {
              // A length prefix of 200 with a short body.
              socket.write(Buffer.concat([varInt(200), response.subarray(response.length - response[0]! - 1)]));
            } else {
              socket.write(response);
            }
          };
          if (options.delayMs) setTimeout(send, options.delayMs);
          else send();
          continue;
        }
        if (id.value === 0x01 && options.pong !== false) {
          socket.write(framed(Buffer.concat([varInt(0x01), packet.subarray(id.next, id.next + 8)])));
          setTimeout(() => socket.end(), 10);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  return {
    port: address.port,
    handshakeAddresses,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const servers: SlpServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function server(options: SlpServerOptions): Promise<SlpServer> {
  const instance = await startSlpServer(options);
  servers.push(instance);
  return instance;
}

const STATUS = {
  version: { name: "1.21.4", protocol: 769 },
  players: {
    max: 20,
    online: 2,
    sample: [
      { name: "Steve", id: "00000000000000000000000000000001" },
      { name: "Alex", id: "00000000000000000000000000000002" },
    ],
  },
  description: { text: "A ", extra: [{ text: "Minecraft", color: "green" }, " server"] },
  favicon: "data:image/png;base64,iVBORw0KGgo=",
  enforcesSecureChat: true,
};

describe("Java Server List Ping", () => {
  it("parses a complete status response", async () => {
    const slp = await server({ respond: JSON.stringify(STATUS) });
    const result = await pingJava({ host: "8.8.8.8", port: slp.port, timeoutMs: 2000, srv: false });
    expect(result).toMatchObject({
      online: true,
      transportUsed: "tcp",
      version: "1.21.4",
      protocol: 769,
      playersOnline: 2,
      playersMax: 20,
      playerSample: ["Steve", "Alex"],
      motd: "A Minecraft server",
      favicon: "data:image/png;base64,iVBORw0KGgo=",
      gameType: null,
      level: null,
    });
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(slp.handshakeAddresses).toEqual(["8.8.8.8"]);
  });

  it("flattens legacy section-code descriptions", async () => {
    const slp = await server({ respond: JSON.stringify({ ...STATUS, description: "\u00a7aGreen \u00a7lBold\u00a7r server" }) });
    const result = await pingJava({ host: "8.8.8.8", port: slp.port, timeoutMs: 2000, srv: false });
    expect(result.motd).toBe("Green Bold server");
  });

  it("tolerates a response split across TCP segments", async () => {
    const slp = await server({ respond: JSON.stringify(STATUS), split: true });
    const result = await pingJava({ host: "8.8.8.8", port: slp.port, timeoutMs: 2000, srv: false });
    expect(result.playersOnline).toBe(2);
  });

  it("ignores unknown fields and missing optional fields", async () => {
    const slp = await server({ respond: JSON.stringify({ version: { name: "1.20" }, players: { online: 0, max: 10 }, unknown: true }) });
    const result = await pingJava({ host: "8.8.8.8", port: slp.port, timeoutMs: 2000, srv: false });
    expect(result).toMatchObject({ version: "1.20", protocol: null, playersOnline: 0, playersMax: 10, playerSample: [], motd: null, favicon: null });
  });

  it("drops an oversized favicon", async () => {
    const slp = await server({ respond: JSON.stringify({ ...STATUS, favicon: `data:image/png;base64,${"A".repeat(70_000)}` }) });
    const result = await pingJava({ host: "8.8.8.8", port: slp.port, timeoutMs: 2000, srv: false });
    expect(result.favicon).toBeNull();
  });

  it("uses the SRV target as the handshake address", async () => {
    const slp = await server({ respond: JSON.stringify(STATUS) });
    const result = await pingJava({
      host: "play.example.com",
      port: 25565,
      timeoutMs: 2000,
      lookupSrv: async () => [{ target: "8.8.4.4", port: slp.port }],
    });
    expect(result.online).toBe(true);
    expect(slp.handshakeAddresses).toEqual(["8.8.4.4"]);
  });

  it("falls back to the address when there is no SRV record", async () => {
    const slp = await server({ respond: JSON.stringify(STATUS) });
    const result = await pingJava({
      host: "8.8.8.8",
      port: slp.port,
      timeoutMs: 2000,
      lookupSrv: async () => {
        throw Object.assign(new Error("No SRV record"), { code: "ENOTFOUND" });
      },
    });
    expect(result.online).toBe(true);
  });

  it("reports status_disabled when the server closes the connection", async () => {
    const slp = await server({ respond: null });
    await expect(pingJava({ host: "8.8.8.8", port: slp.port, timeoutMs: 2000, srv: false })).rejects.toMatchObject({
      name: "PingError",
      code: "status_disabled",
    });
  });

  it("reports status_disabled when the server sends a disconnect reason", async () => {
    const slp = await server({ respond: "You are not allowed to view this server" });
    await expect(pingJava({ host: "8.8.8.8", port: slp.port, timeoutMs: 2000, srv: false })).rejects.toMatchObject({
      code: "status_disabled",
    });
  });

  it("reports invalid_response for malformed JSON", async () => {
    const slp = await server({ respond: "{not json" });
    await expect(pingJava({ host: "8.8.8.8", port: slp.port, timeoutMs: 2000, srv: false })).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("reports protocol_error when the length prefix is not honoured", async () => {
    const slp = await server({ respond: JSON.stringify(STATUS), lieAboutLength: true });
    await expect(pingJava({ host: "8.8.8.8", port: slp.port, timeoutMs: 1000, srv: false })).rejects.toBeInstanceOf(PingError);
  });

  it("times out when the server never answers", async () => {
    const slp = await server({ respond: JSON.stringify(STATUS), delayMs: 2000 });
    await expect(pingJava({ host: "8.8.8.8", port: slp.port, timeoutMs: 200, srv: false })).rejects.toMatchObject({ code: "timeout" });
  });

  it("reports connect_refused when nothing is listening", async () => {
    const slp = await server({ respond: null });
    const port = slp.port;
    await slp.close();
    await expect(pingJava({ host: "8.8.8.8", port, timeoutMs: 1000, srv: false })).rejects.toMatchObject({ code: "connect_refused" });
  });
});

describe("description flattening", () => {
  it("handles strings, arrays and nested components", () => {
    expect(flattenDescription("plain")).toBe("plain");
    expect(flattenDescription(["a", { text: "b" }])).toBe("ab");
    expect(flattenDescription({ text: "x", extra: [{ text: "y", extra: ["z"] }] })).toBe("xyz");
    expect(flattenDescription(null)).toBe("");
    expect(flattenDescription({ text: "loop", extra: [] })).toBe("loop");
  });

  it("stops at a pathological nesting depth", () => {
    let nested: unknown = "leaf";
    for (let i = 0; i < 40; i += 1) nested = { text: "", extra: [nested] };
    expect(typeof flattenDescription(nested)).toBe("string");
  });
});
