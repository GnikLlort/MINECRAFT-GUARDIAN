import { describe, expect, it } from "vitest";
import { RaidConfigSchema, RaidDetector } from "@guardian/security";

const config = RaidConfigSchema.parse({});

function detector(overrides: Partial<typeof config> = {}, clock = { now: 1_000_000 }): RaidDetector {
  return new RaidDetector({ ...config, ...overrides }, () => clock.now);
}

describe("raid detector", () => {
  it("stays quiet below the warning threshold", () => {
    const d = detector();
    for (let i = 0; i < 4; i += 1) expect(d.recordJoin(`u${i}`).level).toBe("none");
  });

  it("warns at 5 joins in 10 seconds and recommends lockdown at 10", () => {
    const d = detector();
    const levels: string[] = [];
    for (let i = 0; i < 10; i += 1) levels.push(d.recordJoin(`u${i}`).level);
    expect(levels).toEqual([
      "none", "none", "none", "none",
      "warning", "warning", "warning", "warning", "warning",
      "lockdown_candidate",
    ]);
    expect(d.isJoinFloodActive()).toBe(true);
  });

  it("forgets joins outside the window", () => {
    const clock = { now: 1_000_000 };
    const d = detector({}, clock);
    for (let i = 0; i < 5; i += 1) d.recordJoin(`u${i}`);
    clock.now += 11_000;
    expect(d.recordJoin("late").level).toBe("none");
    expect(d.isJoinFloodActive()).toBe(false);
  });

  it("reports the distinct accounts involved", () => {
    const d = detector();
    let result = d.recordJoin("a");
    for (let i = 0; i < 4; i += 1) result = d.recordJoin("b");
    expect(result.subjectIds.sort()).toEqual(["a", "b"]);
    expect(result.count).toBe(5);
  });

  it("detects mass leaves, bans and kicks", () => {
    const d = detector();
    let leaves = d.recordLeave("a");
    for (let i = 0; i < 9; i += 1) leaves = d.recordLeave(`l${i}`);
    expect(leaves.level).toBe("warning");

    const bans = detector();
    let result = bans.recordBan("t0");
    for (let i = 1; i < 5; i += 1) result = bans.recordBan(`t${i}`);
    expect(result.level).toBe("warning");

    const kicks = detector();
    let kickResult = kicks.recordKick("t0");
    for (let i = 1; i < 5; i += 1) kickResult = kicks.recordKick(`t${i}`);
    expect(kickResult.level).toBe("warning");
  });

  it("rate-limits alerts per detector", () => {
    const clock = { now: 0 };
    const d = detector({ alertCooldownSeconds: 300 }, clock);
    expect(d.shouldAlert("join_flood")).toBe(true);
    expect(d.shouldAlert("join_flood")).toBe(false);
    expect(d.shouldAlert("mass_ban")).toBe(true);
    clock.now += 301_000;
    expect(d.shouldAlert("join_flood")).toBe(true);
  });

  it("does nothing when disabled", () => {
    const d = detector({ enabled: false });
    for (let i = 0; i < 50; i += 1) expect(d.recordJoin(`u${i}`).level).toBe("none");
  });

  it("clears its windows on reset", () => {
    const d = detector();
    for (let i = 0; i < 9; i += 1) d.recordJoin(`u${i}`);
    d.reset();
    expect(d.recordJoin("x").level).toBe("none");
  });
});
