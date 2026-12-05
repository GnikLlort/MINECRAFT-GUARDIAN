import { describe, expect, it } from "vitest";
import { getOnboardingStatus } from "../../apps/dashboard/src/server/onboarding-status.js";

describe("platform onboarding status", () => {
  it("reports the exact outstanding requirements and a rounded completion percentage", () => {
    const status = getOnboardingStatus({
      botInstalled: true,
      guildId: "123456789012345678",
      guildName: "GamingZA",
      configuredNotificationRoutes: 0,
      enabledMinecraftServers: 0,
      subscriptionPlan: "Free",
      subscriptionStatus: "active",
    });

    expect(status).toMatchObject({ completed: 3, total: 5, percentage: 60, complete: false });
    expect(status.outstanding.map((requirement) => requirement.label)).toEqual([
      "Notification channel configuration",
      "Minecraft monitoring configuration",
    ]);
  });

  it("does not mark missing or invalid links and unassigned subscriptions complete", () => {
    const status = getOnboardingStatus({
      botInstalled: false,
      guildId: "not-a-discord-id",
      guildName: null,
      configuredNotificationRoutes: 1,
      enabledMinecraftServers: 0,
      subscriptionPlan: null,
      subscriptionStatus: null,
    });

    expect(status.percentage).toBe(20);
    expect(status.complete).toBe(false);
    expect(status.outstanding.map((requirement) => requirement.label)).toEqual([
      "Discord bot installation",
      "Discord server connection",
      "Minecraft monitoring configuration",
      "Subscription assignment",
    ]);
  });

  it("reports 100 percent only when all five database-backed requirements are present", () => {
    const status = getOnboardingStatus({
      botInstalled: true,
      guildId: "123456789012345678",
      guildName: "GamingZA",
      configuredNotificationRoutes: 1,
      enabledMinecraftServers: 1,
      subscriptionPlan: "Free",
      subscriptionStatus: "trialing",
    });

    expect(status.percentage).toBe(100);
    expect(status.complete).toBe(true);
    expect(status.outstanding).toEqual([]);
  });
});
