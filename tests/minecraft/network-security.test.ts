import { beforeEach, describe, expect, it, vi } from "vitest";
import { pingJava } from "@guardian/minecraft";
import { isPublicAddress, validateHost } from "../../packages/minecraft/src/protocol/network.js";

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), connect: vi.fn() }));
vi.mock("node:dns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns")>();
  return { ...actual, promises: { ...actual.promises, lookup: mocks.lookup } };
});
vi.mock("node:net", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:net")>();
  return { ...actual, createConnection: mocks.connect };
});

beforeEach(() => {
  mocks.lookup.mockReset();
  mocks.connect.mockReset();
  mocks.connect.mockImplementation(() => {
    throw new Error("test connection stopped");
  });
});

const opts = { port: 25565, timeoutMs: 1000, srv: false };

describe("Minecraft outbound network policy", () => {
  it.each([
    "0.0.0.0",
    "127.0.0.1",
    "10.2.3.4",
    "100.64.0.1",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "192.0.2.1",
    "198.18.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fc00::1",
    "fe80::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "2001:db8::1",
    "2002::1",
  ])("rejects special address %s without connecting", async (host) => {
    expect(isPublicAddress(host)).toBe(false);
    await expect(pingJava({ ...opts, host })).rejects.toMatchObject({ code: "dns" });
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it.each(["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"])("accepts public address %s", (host) => {
    expect(isPublicAddress(host)).toBe(true);
    expect(validateHost(host)).toBe(host);
  });

  it.each([
    "localhost",
    "http://example.com",
    "example.com:25565",
    "bad..example",
    "example.com/path",
    "fe80::1%eth0",
  ])("rejects invalid hostname %s", async (host) => {
    await expect(pingJava({ ...opts, host })).rejects.toMatchObject({ code: "dns" });
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it.each([0, -1, 65536, 1.5, NaN])("rejects invalid port %s", async (port) => {
    await expect(pingJava({ host: "8.8.8.8", timeoutMs: 1000, srv: false, port })).rejects.toMatchObject({
      code: "dns",
    });
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("rejects a mixed public and private DNS answer", async () => {
    mocks.lookup.mockResolvedValue([
      { address: "8.8.8.8", family: 4 },
      { address: "10.0.0.1", family: 4 },
    ]);
    await expect(pingJava({ ...opts, host: "play.example.com" })).rejects.toMatchObject({ code: "dns" });
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("pins the validated IP without resolving the hostname again", async () => {
    mocks.lookup
      .mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }])
      .mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
    await expect(pingJava({ ...opts, host: "play.example.com" })).rejects.toThrow("test connection stopped");
    expect(mocks.lookup).toHaveBeenCalledTimes(1);
    expect(mocks.lookup.mock.calls[0]?.[0]).toBe("play.example.com.");
    expect(mocks.connect).toHaveBeenCalledWith({ host: "8.8.8.8", port: 25565, family: 4 });
  });

  it("rejects malicious SRV targets and invalid SRV ports", async () => {
    for (const record of [
      { target: "127.0.0.1", port: 25565 },
      { target: "8.8.8.8", port: 65536 },
    ]) {
      await expect(
        pingJava({ host: "play.example.com", port: 25565, timeoutMs: 1000, lookupSrv: async () => [record] }),
      ).rejects.toMatchObject({ code: "dns" });
    }
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("fails closed on SRV errors and DNS timeouts", async () => {
    await expect(
      pingJava({
        host: "play.example.com",
        port: 25565,
        timeoutMs: 1000,
        lookupSrv: async () => {
          throw new Error("unavailable");
        },
      }),
    ).rejects.toMatchObject({ code: "dns" });
    mocks.lookup.mockImplementation(() => new Promise(() => {}));
    await expect(pingJava({ ...opts, host: "play.example.com", timeoutMs: 20 })).rejects.toMatchObject({
      code: "dns",
    });
    expect(mocks.connect).not.toHaveBeenCalled();
  });
});
