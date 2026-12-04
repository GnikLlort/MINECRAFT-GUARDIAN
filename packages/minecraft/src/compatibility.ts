import type { PingResult } from "./protocol/types.js";

export type Transport = "tcp" | "raknet" | "nethernet";

export interface CompatibilityReport {
  transport: Transport;
  /** True when the transport can be used for monitoring at all. */
  supported: boolean;
  /** Fields the transport can report. */
  fields: {
    online: boolean;
    latency: boolean;
    playersOnline: boolean;
    playersMax: boolean;
    version: boolean;
    protocol: boolean;
    motd: boolean;
    playerSample: boolean;
    favicon: boolean;
    gameType: boolean;
    levelName: boolean;
  };
  limitations: string[];
}

/**
 * What each transport can and cannot report. This is the source of truth for
 * the dashboard's "compatibility" panel and for the documentation.
 */
export const COMPATIBILITY: Record<Transport, CompatibilityReport> = {
  tcp: {
    transport: "tcp",
    supported: true,
    fields: {
      online: true,
      latency: true,
      playersOnline: true,
      playersMax: true,
      version: true,
      protocol: true,
      motd: true,
      playerSample: true,
      favicon: true,
      gameType: false,
      levelName: false,
    },
    limitations: [
      "Requires the Java server to have status enabled (enable-status=true).",
      "A server behind a proxy that does not forward the status port is reported as unreachable.",
      "Player names are only present when the server sends a player sample; they may be hidden by the server.",
    ],
  },
  raknet: {
    transport: "raknet",
    supported: true,
    fields: {
      online: true,
      latency: true,
      playersOnline: true,
      playersMax: true,
      version: true,
      protocol: true,
      motd: true,
      playerSample: false,
      favicon: false,
      gameType: true,
      levelName: false,
    },
    limitations: [
      "Bedrock Dedicated Server 26.70 and later no longer answer RakNet on the game port; a bare pong is reported as unsupported, not offline.",
      "No player sample and no server icon are available.",
      "UDP may be blocked by hosting providers or firewalls, which is reported as a timeout.",
    ],
  },
  nethernet: {
    transport: "nethernet",
    supported: true,
    fields: {
      online: true,
      latency: true,
      playersOnline: true,
      playersMax: true,
      version: true,
      protocol: true,
      motd: true,
      playerSample: false,
      favicon: false,
      gameType: true,
      levelName: true,
    },
    limitations: [
      "Only Bedrock Dedicated Server 26.50 and later expose the capability endpoint; older servers answer with a non-2xx status.",
      "Only the HTTP capability check is used. The ICE/SDP session is never opened, so no game traffic is involved.",
      "No player sample and no server icon are available.",
      "Latency is the HTTP round-trip time, not an in-game ping.",
    ],
  },
};

export function compatibilityFor(transport: Transport): CompatibilityReport {
  return COMPATIBILITY[transport];
}

/** Lists the result fields a transport is expected to fill. */
export function expectedFields(transport: Transport): (keyof PingResult)[] {
  const fields = COMPATIBILITY[transport].fields;
  const mapping: Record<keyof typeof fields, keyof PingResult> = {
    online: "online",
    latency: "latencyMs",
    playersOnline: "playersOnline",
    playersMax: "playersMax",
    version: "version",
    protocol: "protocol",
    motd: "motd",
    playerSample: "playerSample",
    favicon: "favicon",
    gameType: "gameType",
    levelName: "level",
  };
  return (Object.keys(fields) as (keyof typeof fields)[]).filter((key) => fields[key]).map((key) => mapping[key]);
}

export const DEFAULT_PORTS = { java: 25565, bedrock: 19132 } as const;
