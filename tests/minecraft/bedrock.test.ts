import { createSocket, type Socket } from "node:dgram";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { PingError, parseAdvertisement, pingBedrock, pingNetherNet, pingRakNet } from "@guardian/minecraft";

const MAGIC = Buffer.from([0x00, 0xff, 0xff, 0x00, 0xfe, 0xfe, 0xfe, 0xfe, 0xfd, 0xfd, 0xfd, 0xfd, 0x12, 0x34, 0x56, 0x78]);

const ADVERTISEMENT =
  "MCPE;§rGuardian Survival;827;1.21.130;7;20;1234567890;§7Cross-play enabled;1;19132;19133;";

function pong(advertisement: string | null, magic = MAGIC): Buffer {
  const header = Buffer.concat([Buffer.from([0x1c]), Buffer.alloc(8), Buffer.alloc(8, 7), magic]);
  if (advertisement === null) return header;
  const text = Buffer.from(advertisement, "utf8");
  const length = Buffer.alloc(2);
  length.writeUInt16BE(text.length);
  return Buffer.concat([header, length, text]);
}

interface UdpServer {
  port: number;
  received: Buffer[];
  close(): Promise<void>;
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function startUdpServer(reply: (message: Buffer) => Buffer | null): Promise<UdpServer> {
  const socket: Socket = createSocket("udp4");
  const received: Buffer[] = [];
  socket.on("message", (message, rinfo) => {
    received.push(message);
    const response = reply(message);
    if (response) socket.send(response, rinfo.port, rinfo.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
  const address = socket.address();
  const instance: UdpServer = {
    port: address.port,
    received,
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
  closers.push(instance.close);
  return instance;
}

interface HttpServer {
  port: number;
  paths: string[];
  close(): Promise<void>;
}

async function startHttpServer(handler: (path: string) => { status: number; contentType?: string; body: string; delayMs?: number }): Promise<HttpServer> {
  const paths: string[] = [];
  const server: Server = createServer((req, res) => {
    paths.push(req.url ?? "");
    const response = handler(req.url ?? "");
    const send = () => {
      res.writeHead(response.status, { "Content-Type": response.contentType ?? "application/json" });
      res.end(response.body);
    };
    if (response.delayMs) setTimeout(send, response.delayMs);
    else send();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  const instance: HttpServer = {
    port: address.port,
    paths,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
  closers.push(instance.close);
  return instance;
}

describe("RakNet unconnected ping", () => {
  it("sends a well-formed ping and parses the pong", async () => {
    const udp = await startUdpServer(() => pong(ADVERTISEMENT));
    const result = await pingRakNet({ host: "127.0.0.1", port: udp.port, timeoutMs: 1000 });
    expect(result).toMatchObject({
      online: true,
      transportUsed: "raknet",
      version: "1.21.130",
      protocol: 827,
      playersOnline: 7,
      playersMax: 20,
      playerSample: [],
      favicon: null,
      gameType: 1,
      level: null,
    });
    expect(result.motd).toContain("Guardian Survival");
    expect(result.motd).toContain("Cross-play enabled");

    const sent = udp.received[0] as Buffer;
    expect(sent.length).toBe(33);
    expect(sent[0]).toBe(0x01);
    expect(sent.subarray(9, 25).equals(MAGIC)).toBe(true);
    expect(sent.subarray(25, 33).some((byte) => byte !== 0)).toBe(true);
  });

  it("reports unsupported_protocol for the bare pong of BDS 26.70+", async () => {
    const udp = await startUdpServer(() => pong(null));
    await expect(pingRakNet({ host: "127.0.0.1", port: udp.port, timeoutMs: 1000 })).rejects.toMatchObject({
      name: "PingError",
      code: "unsupported_protocol",
    });
  });

  it("rejects a pong with the wrong magic", async () => {
    const udp = await startUdpServer(() => pong(ADVERTISEMENT, Buffer.alloc(16, 1)));
    await expect(pingRakNet({ host: "127.0.0.1", port: udp.port, timeoutMs: 1000 })).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("ignores unrelated datagrams", async () => {
    const udp = await startUdpServer((message) => (message.length > 0 && message[0] === 0x01 ? pong(ADVERTISEMENT) : Buffer.from([0x1d])));
    const result = await pingRakNet({ host: "127.0.0.1", port: udp.port, timeoutMs: 1000 });
    expect(result.online).toBe(true);
  });

  it("times out when nothing answers", async () => {
    const udp = await startUdpServer(() => null);
    await expect(pingRakNet({ host: "127.0.0.1", port: udp.port, timeoutMs: 150 })).rejects.toMatchObject({ code: "timeout" });
  });

  it("reports a truncated string as unsupported rather than crashing", async () => {
    const udp = await startUdpServer(() => {
      const full = pong(ADVERTISEMENT);
      return full.subarray(0, full.length - 10);
    });
    await expect(pingRakNet({ host: "127.0.0.1", port: udp.port, timeoutMs: 1000 })).rejects.toBeInstanceOf(PingError);
  });
});

describe("advertisement parsing", () => {
  it("accepts short advertisements from older servers", () => {
    const result = parseAdvertisement("MCPE;Old server;390;1.14.60;1;10;123", 5, "raknet");
    expect(result).toMatchObject({ version: "1.14.60", protocol: 390, playersOnline: 1, playersMax: 10, gameType: null });
  });

  it("rejects a string that is not an MCPE advertisement", () => {
    expect(() => parseAdvertisement("MCOF;x;1;1;1;1", 1, "raknet")).toThrow(PingError);
    expect(() => parseAdvertisement("MCPE;too;few", 1, "raknet")).toThrow(PingError);
  });
});

describe("NetherNet capability check", () => {
  it("reads the join endpoint", async () => {
    const http = await startHttpServer(() => ({
      status: 200,
      body: JSON.stringify({ name: "Guardian Survival", protocol: 827, version: "1.21.130", level: "world", players: 3, maxPlayers: 20, gameType: 0 }),
    }));
    const result = await pingNetherNet({ host: "127.0.0.1", port: http.port, timeoutMs: 1000 });
    expect(result).toMatchObject({
      online: true,
      transportUsed: "nethernet",
      version: "1.21.130",
      protocol: 827,
      playersOnline: 3,
      playersMax: 20,
      motd: "Guardian Survival",
      level: "world",
      gameType: 0,
      playerSample: [],
      favicon: null,
    });
    expect(http.paths).toEqual(["/v1/join"]);
  });

  it("reports unsupported_protocol for a non-2xx answer", async () => {
    for (const status of [400, 404, 502]) {
      const http = await startHttpServer(() => ({ status, body: "nope" }));
      await expect(pingNetherNet({ host: "127.0.0.1", port: http.port, timeoutMs: 1000 })).rejects.toMatchObject({
        code: "unsupported_protocol",
      });
      await http.close();
    }
  });

  it("reports unsupported_protocol when the endpoint is not JSON", async () => {
    const http = await startHttpServer(() => ({ status: 200, contentType: "text/html", body: "<html></html>" }));
    await expect(pingNetherNet({ host: "127.0.0.1", port: http.port, timeoutMs: 1000 })).rejects.toMatchObject({
      code: "unsupported_protocol",
    });
  });

  it("reports invalid_response for malformed JSON", async () => {
    const http = await startHttpServer(() => ({ status: 200, body: "{oops" }));
    await expect(pingNetherNet({ host: "127.0.0.1", port: http.port, timeoutMs: 1000 })).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("times out", async () => {
    const http = await startHttpServer(() => ({ status: 200, body: "{}", delayMs: 1000 }));
    await expect(pingNetherNet({ host: "127.0.0.1", port: http.port, timeoutMs: 150 })).rejects.toMatchObject({ code: "timeout" });
  });

  it("reports connect_refused when nothing listens", async () => {
    const http = await startHttpServer(() => ({ status: 200, body: "{}" }));
    const port = http.port;
    await http.close();
    await expect(pingNetherNet({ host: "127.0.0.1", port, timeoutMs: 1000 })).rejects.toMatchObject({ code: "connect_refused" });
  });
});

describe("auto transport", () => {
  it("returns the NetherNet answer when only NetherNet is available", async () => {
    const http = await startHttpServer(() => ({ status: 200, body: JSON.stringify({ name: "N", players: 1, maxPlayers: 2 }) }));
    const result = await pingBedrock({ host: "127.0.0.1", port: http.port, timeoutMs: 300 });
    expect(result.transportUsed).toBe("nethernet");
  });

  it("returns the RakNet answer when only RakNet is available", async () => {
    const udp = await startUdpServer(() => pong(ADVERTISEMENT));
    const result = await pingBedrock({ host: "127.0.0.1", port: udp.port, timeoutMs: 300 });
    expect(result.transportUsed).toBe("raknet");
  });

  it("prefers unsupported_protocol over a network error", async () => {
    const http = await startHttpServer(() => ({ status: 502, body: "" }));
    await expect(pingBedrock({ host: "127.0.0.1", port: http.port, timeoutMs: 300 })).rejects.toMatchObject({
      code: "unsupported_protocol",
    });
  });

  it("reports a network failure when both transports are unreachable", async () => {
    const http = await startHttpServer(() => ({ status: 200, body: "{}" }));
    const port = http.port;
    await http.close();
    await expect(pingBedrock({ host: "127.0.0.1", port, timeoutMs: 200 })).rejects.toMatchObject({
      code: "connect_refused",
    });
  });

  it("uses the requested transport only", async () => {
    const http = await startHttpServer(() => ({ status: 200, body: "{}" }));
    await expect(pingBedrock({ host: "127.0.0.1", port: http.port, timeoutMs: 200, transport: "raknet" })).rejects.toMatchObject({
      code: "timeout",
    });
  });
});
