export interface OnboardingFacts {
  botInstalled: boolean;
  guildId: string | null;
  guildName: string | null;
  configuredNotificationRoutes: number;
  enabledMinecraftServers: number;
  subscriptionPlan: string | null;
  subscriptionStatus: string | null;
}

export interface OnboardingRequirement {
  key: keyof OnboardingFacts;
  label: string;
  complete: boolean;
  detail: string;
}

export interface OnboardingStatus {
  completed: number;
  total: number;
  percentage: number;
  complete: boolean;
  outstanding: OnboardingRequirement[];
  requirements: OnboardingRequirement[];
}

/**
 * Summarizes persisted tenant setup. These checks confirm stored configuration,
 * not live Discord reachability, message delivery, or Minecraft server health.
 */
export function getOnboardingStatus(facts: OnboardingFacts): OnboardingStatus {
  const connected = /^\d{17,20}$/.test(facts.guildId ?? "");
  const hasNotifications = facts.configuredNotificationRoutes > 0;
  const hasMinecraft = facts.enabledMinecraftServers > 0;
  const hasSubscription = Boolean(facts.subscriptionPlan && facts.subscriptionStatus);
  const requirements: OnboardingRequirement[] = [
    {
      key: "botInstalled",
      label: "Discord bot installation",
      complete: facts.botInstalled,
      detail: facts.botInstalled
        ? "Guardian is recorded as installed in this Discord server."
        : "Guardian is not recorded as installed in this Discord server.",
    },
    {
      key: "guildId",
      label: "Discord server connection",
      complete: connected,
      detail: connected
        ? `${facts.guildName ?? "Discord server"} is linked (server ID ${facts.guildId}).`
        : "No valid Discord server ID is linked to this tenant.",
    },
    {
      key: "configuredNotificationRoutes",
      label: "Notification channel configuration",
      complete: hasNotifications,
      detail: hasNotifications
        ? `${facts.configuredNotificationRoutes} enabled notification categor${facts.configuredNotificationRoutes === 1 ? "y has" : "ies have"} a saved channel destination.`
        : "No enabled notification category has a saved channel destination.",
    },
    {
      key: "enabledMinecraftServers",
      label: "Minecraft monitoring configuration",
      complete: hasMinecraft,
      detail: hasMinecraft
        ? `${facts.enabledMinecraftServers} enabled Minecraft server${facts.enabledMinecraftServers === 1 ? " is" : "s are"} configured for monitoring.`
        : "No enabled, non-deleted Minecraft server is configured for monitoring.",
    },
    {
      key: "subscriptionPlan",
      label: "Subscription assignment",
      complete: hasSubscription,
      detail: hasSubscription
        ? `${facts.subscriptionPlan} plan is assigned (${facts.subscriptionStatus}).`
        : "No active or trial subscription with a plan is assigned.",
    },
  ];
  const completed = requirements.filter((requirement) => requirement.complete).length;
  return {
    completed,
    total: requirements.length,
    percentage: Math.round((completed / requirements.length) * 100),
    complete: completed === requirements.length,
    outstanding: requirements.filter((requirement) => !requirement.complete),
    requirements,
  };
}
