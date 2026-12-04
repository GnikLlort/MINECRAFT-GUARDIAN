import { describe, expect, it } from "vitest";
import { COMPATIBILITY, DEFAULT_PORTS, compatibilityFor, expectedFields, parseAdvertisement, type PingResult } from "@guardian/minecraft";

/**
 * Documents what each transport can report. These tests fail when a claimed
 * capability changes, so the documentation and the dashboard stay honest.
 */
describe("protocol compatibility matrix", () => {
  it("reports the default ports", () => {
    expect(DEFAULT_PORTS).toEqual({ java: 25565, bedrock: 19132 });
  });

  it("Java status exposes player sample and favicon", () => {
    const report = compatibilityFor("tcp");
    expect(report.supported).toBe(true);
    expect(report.fields.playerSample).toBe(true);
    expect(report.fields.favicon).toBe(true);
    expect(report.fields.gameType).toBe(false);
    expect(report.limitations.some((text) => text.includes("enable-status"))).toBe(true);
  });

  it("Bedrock transports never expose a player sample or favicon", () => {
    for (const transport of ["raknet", "nethernet"] as const) {
      expect(COMPATIBILITY[transport].fields.playerSample).toBe(false);
      expect(COMPATIBILITY[transport].fields.favicon).toBe(false);
      expect(COMPATIBILITY[transport].fields.gameType).toBe(true);
    }
  });

  it("records the RakNet deprecation in Bedrock Dedicated Server 26.70", () => {
    expect(COMPATIBILITY.raknet.limitations.some((text) => text.includes("26.70"))).toBe(true);
  });

  it("records that NetherNet needs BDS 26.50 and only performs the capability check", () => {
    const limitations = COMPATIBILITY.nethernet.limitations.join(" ");
    expect(limitations).toContain("26.50");
    expect(limitations).toContain("capability check");
    expect(limitations).toContain("never opened");
  });

  it("maps expected fields onto result keys", () => {
    expect(expectedFields("tcp")).toContain("favicon");
    expect(expectedFields("nethernet")).toContain("level");
    expect(expectedFields("nethernet")).not.toContain("favicon");
  });

  it("never claims a field that a real result cannot carry", () => {
    const raknet = parseAdvertisement("MCPE;x;1;1;2;3;4;5;1", 1, "raknet");
    const keys = Object.keys(raknet) as (keyof PingResult)[];
    for (const field of expectedFields("raknet")) expect(keys).toContain(field);
    expect(raknet.playerSample).toEqual([]);
    expect(raknet.favicon).toBeNull();
  });
});
