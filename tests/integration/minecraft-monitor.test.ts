import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  auditLogs,
  notificationDeliveries,
  serverChecks,
  serverIncidents,
  uptimeAggregates,
  type Database,
  type MinecraftServerRow,
} from "@guardian/database";
import { MinecraftMonitor, PingError, isStale, type PingResult } from "@guardian/minecraft";
import { NotificationRouter, NotificationService } from "@guardian/notifications";
import { bootstrapOwner } from "@guardian/permissions";
import { ValidationError, createLogger } from "@guardian/shared";
import { FakeDiscordGateway } from "../helpers/fake-discord.js";
import { createTestDatabase, type TestDatabase } from "../helpers/postgres.js";

const OWNER = "100000000000000001";
const GUILD = "900000000000000001";
const CHANNEL = "920000000000000001";

const logger = createLogger({ service: "minecraft-test", level: "fatal" });

let testDb: TestDatabase;
let db: Database;
let discord: FakeDiscordGateway;
let monitor: MinecraftMonitor;
let clock: { now: Date };
let pingImpl: (server: MinecraftServerRow) => Promise<PingResult>;

const ONLINE: PingResult = {
  online: true,
  latencyMs: 42,
  transportUsed: "tcp",
  version: "1.21.4",
  protocol: 769,
  playersOnline: 3,
  playersMax: 20,
  playerSample: ["Steve"],
  motd: "Guardian Survival",
  favicon: null,
  gameType: null,
  level: null,
};

const offline = () => new PingError("connect_refused", "Connection refused");

async function newServer(overrides: Record<string, unknown> = {}): Promise<MinecraftServerRow> {
  return monitor.createServer(
    { name: "Survival", edition: "java", address: "mc.example.com", notificationChannelId: CHANNEL, ...overrides },
    OWNER,
  );
}

beforeAll(async () => {
  testDb = await createTestDatabase();
  db = testDb.handle.db;
  await bootstrapOwner(db, { ownerDiscordId: OWNER, discordGuildId: GUILD }, { actor: "system" });
});

afterAll(async () => {
  await testDb.stop();
});

beforeEach(async () => {
  await testDb.reset();
  await bootstrapOwner(db, { ownerDiscordId: OWNER, discordGuildId: GUILD }, { actor: "system" });
  discord = new FakeDiscordGateway({ id: GUILD, name: "Test Guild", ownerId: OWNER, memberCount: 5, iconUrl: null });
  discord.addChannel({ id: CHANNEL, name: "server-status", type: 0 });
  clock = { now: new Date("2026-12-03T12:00:00Z") };
  pingImpl = async () => ONLINE;
  monitor = new MinecraftMonitor({
    db,
    dispatcher: new NotificationRouter({ db, notifications: new NotificationService(db, discord, logger), logger }),
    logger,
    ping: (server) => pingImpl(server),
    now: () => clock.now,
  });
});

describe("server configuration", () => {
  it("applies defaults and validates the address", async () => {
    const server = await newServer();
    expect(server.port).toBe(25565);
    expect(server.pollingIntervalSeconds).toBe(60);
    expect(server.timeoutMs).toBe(5000);
    expect(server.failuresBeforeOffline).toBe(2);
    expect(server.successesBeforeOnline).toBe(1);
    expect(server.status).toBe("unknown");

    await expect(newServer({ address: "https://mc.example.com/path" })).rejects.toThrow(ValidationError);
    await expect(newServer({ address: "mc.example.com:25565" })).rejects.toThrow(ValidationError);
    await expect(newServer({ port: 70000 })).rejects.toThrow(ValidationError);
  });

  it("uses the Bedrock default port and rejects impossible transport combinations", async () => {
    const bedrock = await newServer({ name: "Bedrock", edition: "bedrock", address: "bedrock.example.com" });
    expect(bedrock.port).toBe(19132);
    await expect(newServer({ edition: "bedrock", transport: "tcp" })).rejects.toThrow(/Bedrock/);
    await expect(newServer({ edition: "java", transport: "raknet" })).rejects.toThrow(/Java/);
  });

  it("audits creation, updates and deletion", async () => {
    const server = await newServer();
    await monitor.updateServer(server.id, { name: "Survival 2", pollingIntervalSeconds: 120 }, OWNER);
    await monitor.deleteServer(server.id, OWNER);
    const actions = (await db.select().from(auditLogs)).map((entry) => entry.action);
    expect(actions).toEqual(expect.arrayContaining(["minecraft.server_created", "minecraft.server_updated", "minecraft.server_deleted"]));
    await expect(monitor.getServer(server.id)).rejects.toThrow(/not found/);
  });

  it("resets the observed status when the address changes", async () => {
    const server = await newServer();
    await monitor.checkServer(server.id);
    expect((await monitor.getServer(server.id)).server.status).toBe("online");
    const updated = await monitor.updateServer(server.id, { address: "new.example.com" }, OWNER);
    expect(updated.status).toBe("unknown");
    expect(updated.lastErrorCode).toBeNull();
  });
});

describe("status transitions", () => {
  it("marks a reachable server online and records the check", async () => {
    const server = await newServer();
    const outcome = await monitor.checkServer(server.id);
    expect(outcome?.status).toBe("online");
    expect(outcome?.transition).toBe("went_online");
    expect(outcome?.server.lastPlayersOnline).toBe(3);
    expect(outcome?.server.lastLatencyMs).toBe(42);
    const checks = await db.select().from(serverChecks).where(eq(serverChecks.serverId, server.id));
    expect(checks).toHaveLength(1);
    expect(checks[0]?.online).toBe(true);
    expect(checks[0]?.transportUsed).toBe("tcp");
    // Coming online is not an incident, so nothing is announced.
    expect(discord.messages).toHaveLength(0);
  });

  it("needs the configured number of failures before reporting offline", async () => {
    const server = await newServer();
    await monitor.checkServer(server.id);
    pingImpl = async () => {
      throw offline();
    };

    clock.now = new Date(clock.now.getTime() + 60_000);
    const first = await monitor.checkServer(server.id);
    expect(first?.status).toBe("online");
    expect(first?.transition).toBe("none");
    expect(await db.select().from(serverIncidents)).toHaveLength(0);

    clock.now = new Date(clock.now.getTime() + 60_000);
    const second = await monitor.checkServer(server.id);
    expect(second?.status).toBe("offline");
    expect(second?.transition).toBe("went_offline");

    const incidents = await db.select().from(serverIncidents);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]?.status).toBe("open");
    expect(incidents[0]?.startedAt).toEqual(ONLINE_TIME);
    expect(incidents[0]?.lastKnownPlayers).toBe(3);

    // Exactly one offline notification, even after further failures.
    clock.now = new Date(clock.now.getTime() + 60_000);
    await monitor.checkServer(server.id);
    const deliveries = await db.select().from(notificationDeliveries);
    expect(deliveries.filter((row) => row.kind === "minecraft.offline")).toHaveLength(1);
    expect(discord.messages.filter((message) => message.channelId === CHANNEL)).toHaveLength(1);
  });

  it("resolves the incident and announces the recovery once", async () => {
    const server = await newServer();
    await monitor.checkServer(server.id);
    pingImpl = async () => {
      throw offline();
    };
    clock.now = new Date(clock.now.getTime() + 60_000);
    await monitor.checkServer(server.id);
    clock.now = new Date(clock.now.getTime() + 60_000);
    await monitor.checkServer(server.id);

    pingImpl = async () => ONLINE;
    clock.now = new Date(clock.now.getTime() + 120_000);
    const recovery = await monitor.checkServer(server.id);
    expect(recovery?.status).toBe("online");
    expect(recovery?.transition).toBe("went_online");

    const [incident] = await db.select().from(serverIncidents);
    expect(incident?.status).toBe("resolved");
    expect(incident?.durationSeconds).toBe(240);
    expect(recovery?.server.currentIncidentId).toBeNull();

    const kinds = (await db.select().from(notificationDeliveries)).map((row) => row.kind);
    expect(kinds).toEqual(["minecraft.offline", "minecraft.recovery"]);

    // A later success does not announce another recovery.
    clock.now = new Date(clock.now.getTime() + 60_000);
    await monitor.checkServer(server.id);
    expect((await db.select().from(notificationDeliveries)).filter((row) => row.kind === "minecraft.recovery")).toHaveLength(1);
  });

  it("treats an unsupported protocol as unknown, never as offline", async () => {
    const server = await newServer({ edition: "bedrock", transport: "raknet", address: "bedrock.example.com" });
    await monitor.checkServer(server.id);
    pingImpl = async () => {
      throw new PingError("unsupported_protocol", "RakNet pong carries no MOTD");
    };
    clock.now = new Date(clock.now.getTime() + 60_000);
    const outcome = await monitor.checkServer(server.id);
    expect(outcome?.status).toBe("unknown");
    expect(outcome?.transition).toBe("compatibility");
    expect(outcome?.server.lastErrorCode).toBe("unsupported_protocol");
    expect(await db.select().from(serverIncidents)).toHaveLength(0);
    const deliveries = await db.select().from(notificationDeliveries);
    expect(deliveries.map((row) => row.kind)).toEqual(["minecraft.compatibility"]);
  });

  it("suppresses notifications during a maintenance window", async () => {
    const server = await newServer();
    await monitor.checkServer(server.id);
    await monitor.createMaintenanceWindow(
      server.id,
      {
        title: "Plugin update",
        startsAt: new Date(clock.now.getTime()),
        endsAt: new Date(clock.now.getTime() + 3_600_000),
        suppressNotifications: true,
      },
      OWNER,
    );
    pingImpl = async () => {
      throw offline();
    };
    clock.now = new Date(clock.now.getTime() + 60_000);
    await monitor.checkServer(server.id);
    clock.now = new Date(clock.now.getTime() + 60_000);
    const outcome = await monitor.checkServer(server.id);
    expect(outcome?.status).toBe("offline");
    expect(outcome?.maintenanceSuppressed).toBe(true);
    expect(discord.messages).toHaveLength(0);
    const [incident] = await db.select().from(serverIncidents);
    expect(incident?.maintenanceSuppressed).toBe(true);
  });

  it("rejects an inverted maintenance window", async () => {
    const server = await newServer();
    await expect(
      monitor.createMaintenanceWindow(
        server.id,
        { title: "Bad", startsAt: new Date(clock.now.getTime() + 1000), endsAt: new Date(clock.now.getTime()) },
        OWNER,
      ),
    ).rejects.toThrow(ValidationError);
  });

  it("does not change the status of a disabled or deleted server", async () => {
    const server = await newServer();
    await monitor.updateServer(server.id, { enabled: false }, OWNER);
    expect(await monitor.checkServer(server.id)).toBeNull();
    expect((await db.select().from(serverChecks)).length).toBe(0);
  });
});

describe("worker independence", () => {
  it("keeps the last known status and marks the data stale when checks stop", async () => {
    const server = await newServer();
    await monitor.checkServer(server.id);
    const before = await monitor.getServer(server.id);
    expect(before.stale).toBe(false);

    // The worker stops for an hour: no checks run, nothing writes "offline".
    clock.now = new Date(clock.now.getTime() + 3_600_000);
    const after = await monitor.getServer(server.id);
    expect(after.server.status).toBe("online");
    expect(after.stale).toBe(true);
    expect(after.openIncident).toBeNull();
    expect(isStale(after.server, clock.now)).toBe(true);
    expect(isStale({ lastCheckAt: null, pollingIntervalSeconds: 60 }, clock.now)).toBe(true);
  });

  it("only checks servers whose interval has elapsed", async () => {
    const fast = await newServer({ name: "Fast", pollingIntervalSeconds: 30 });
    const slow = await newServer({ name: "Slow", pollingIntervalSeconds: 300 });
    const outcomes = await monitor.checkDueServers();
    expect(outcomes).toHaveLength(2);

    clock.now = new Date(clock.now.getTime() + 31_000);
    const second = await monitor.checkDueServers();
    expect(second.map((outcome) => outcome.server.id)).toEqual([fast.id]);

    clock.now = new Date(clock.now.getTime() + 300_000);
    const third = await monitor.checkDueServers();
    expect(third.map((outcome) => outcome.server.id).sort()).toEqual([fast.id, slow.id].sort());
  });
});

describe("history and aggregates", () => {
  it("summarises uptime from real check rows", async () => {
    const server = await newServer();
    await monitor.checkServer(server.id);
    pingImpl = async () => {
      throw offline();
    };
    clock.now = new Date(clock.now.getTime() + 60_000);
    await monitor.checkServer(server.id);

    const { summary30d } = await monitor.getServer(server.id);
    expect(summary30d).toMatchObject({ totalChecks: 2, successfulChecks: 1, uptimePercent: 50, avgLatencyMs: 42, maxPlayers: 3 });
  });

  it("rolls checks up into an hourly bucket", async () => {
    const server = await newServer();
    await monitor.checkServer(server.id);
    clock.now = new Date(clock.now.getTime() + 60_000);
    await monitor.checkServer(server.id);

    const bucket = new Date("2026-12-03T12:00:00Z");
    await monitor.rollUp(server.id, "hourly", bucket);
    const rows = await db.select().from(uptimeAggregates);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ totalChecks: 2, successfulChecks: 2, uptimePercent: 100, maxPlayers: 3 });
    // Re-running replaces the bucket instead of duplicating it.
    await monitor.rollUp(server.id, "hourly", bucket);
    expect(await db.select().from(uptimeAggregates)).toHaveLength(1);
  });

  it("prunes checks older than the retention period", async () => {
    const server = await newServer();
    await monitor.checkServer(server.id);
    clock.now = new Date(clock.now.getTime() + 100 * 86_400_000);
    expect(await monitor.pruneHistory(90)).toBe(1);
    expect(await db.select().from(serverChecks)).toHaveLength(0);
  });
});

const ONLINE_TIME = new Date("2026-12-03T12:00:00Z");
