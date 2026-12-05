import { and, count, eq, isNull } from "drizzle-orm";
import {
  getActiveSubscription,
  getPlanByCode,
  getTenantById,
  listTenantEntitlementOverrides,
  minecraftServers,
  type DbExecutor,
  type PlanWithEntitlements,
  type TenantSubscriptionRow,
} from "@guardian/database";
import { AppError } from "@guardian/shared";

/**
 * Every feature a plan can switch on or limit.
 *
 * Feature keys are data: the platform owner attaches them to plans and to
 * individual tenants through the administration dashboard. Application code
 * only references the keys below, never a price or a per-plan limit.
 */
export const FEATURES = {
  "moderation.basic": { label: "Moderation cases, warnings and timeouts", limit: false },
  "moderation.advanced": { label: "Advanced moderation (escalation, bulk actions, appeals)", limit: false },
  "moderation.automod": { label: "AutoMod rule engine", limit: false },
  "security.anti_raid": { label: "Anti-raid detection and lockdown", limit: false },
  "security.anti_raid_advanced": { label: "Advanced anti-raid tuning and automated response", limit: false },
  "security.verification": { label: "Member verification with CAPTCHA", limit: false },
  "minecraft.monitoring": { label: "Minecraft Java server monitoring", limit: false },
  "minecraft.servers": { label: "Minecraft server slots", limit: true },
  "minecraft.history_days": { label: "Minecraft history retention (days)", limit: true },
  "notifications.advanced": { label: "Per-event notification routing", limit: false },
  "community.basic": { label: "Tickets, leveling and economy", limit: false },
  "community.advanced": { label: "Giveaways, polls, events, suggestions and starboard", limit: false },
  "tickets.support": { label: "Support ticket system", limit: false },
  "analytics.advanced": { label: "Advanced analytics and platform reporting", limit: false },
  automation: { label: "Scheduled announcements and automation", limit: false },
  "support.priority": { label: "Priority support", limit: false },
  "branding.custom": { label: "Custom branding and embeds", limit: false },
} as const;

export type FeatureKey = keyof typeof FEATURES;

export const FEATURE_KEYS = Object.keys(FEATURES) as FeatureKey[];

export function isFeatureKey(value: unknown): value is FeatureKey {
  return typeof value === "string" && Object.hasOwn(FEATURES, value);
}

export interface EffectiveEntitlement {
  feature: FeatureKey;
  enabled: boolean;
  /** null = unlimited. Only meaningful when FEATURES[feature].limit is true. */
  limitValue: number | null;
  source: "plan" | "override" | "default";
}

export interface TenantEntitlements {
  tenantId: string;
  tenantStatus: "active" | "suspended" | "pending_installation" | "deleted";
  subscription: TenantSubscriptionRow | null;
  plan: PlanWithEntitlements | null;
  entitlements: Record<FeatureKey, EffectiveEntitlement>;
}

/** Raised when a plan limit or disabled feature blocks an operation. */
export class PlanLimitError extends AppError {
  constructor(
    message: string,
    planDetails: {
      feature: FeatureKey;
      limit?: number | null;
      current?: number | null;
      plan?: string | null;
    },
  ) {
    super("FORBIDDEN", message, { statusCode: 402, expose: true, details: planDetails });
    this.name = "PlanLimitError";
  }
}

/**
 * Resolves the effective entitlements of a tenant.
 *
 * Precedence: an unexpired per-tenant override wins; otherwise the active
 * plan; otherwise the built-in `free` plan; otherwise the feature is off.
 */
export class EntitlementService {
  constructor(private readonly db: DbExecutor) {}

  async resolve(tenantId: string): Promise<TenantEntitlements> {
    const tenant = await getTenantById(this.db, tenantId);
    if (!tenant) {
      throw new AppError("NOT_FOUND", "Tenant not found");
    }
    const subscription = await getActiveSubscription(this.db, tenantId);
    const plan = subscription?.plan ?? (await getPlanByCode(this.db, "free"));
    const overrides = await listTenantEntitlementOverrides(this.db, tenantId);
    const now = Date.now();

    const entitlements = {} as Record<FeatureKey, EffectiveEntitlement>;
    for (const feature of FEATURE_KEYS) {
      const planEntry = plan?.entitlements.find((entry) => entry.feature === feature);
      const override = overrides.find(
        (entry) => entry.feature === feature && (entry.expiresAt === null || entry.expiresAt.getTime() > now),
      );
      if (override) {
        entitlements[feature] = {
          feature,
          enabled: override.enabled,
          limitValue: override.limitValue,
          source: "override",
        };
      } else if (planEntry) {
        entitlements[feature] = {
          feature,
          enabled: planEntry.enabled,
          limitValue: planEntry.limitValue,
          source: "plan",
        };
      } else {
        entitlements[feature] = { feature, enabled: false, limitValue: null, source: "default" };
      }
    }

    return {
      tenantId,
      tenantStatus: tenant.status,
      subscription: subscription
        ? {
            id: subscription.id,
            tenantId: subscription.tenantId,
            planId: subscription.planId,
            status: subscription.status,
            source: subscription.source,
            currentPeriodStart: subscription.currentPeriodStart,
            currentPeriodEnd: subscription.currentPeriodEnd,
            cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
            billingCustomerRef: subscription.billingCustomerRef,
            billingSubscriptionRef: subscription.billingSubscriptionRef,
            createdBy: subscription.createdBy,
            canceledAt: subscription.canceledAt,
            createdAt: subscription.createdAt,
            updatedAt: subscription.updatedAt,
          }
        : null,
      plan,
      entitlements,
    };
  }

  /** True when the tenant's plan switches the feature on. */
  async hasFeature(tenantId: string, feature: FeatureKey): Promise<boolean> {
    const resolved = await this.resolve(tenantId);
    return resolved.tenantStatus === "active" && resolved.entitlements[feature].enabled;
  }

  /** `null` means unlimited; `0` means the feature is not available. */
  async getLimit(tenantId: string, feature: FeatureKey): Promise<number | null> {
    const resolved = await this.resolve(tenantId);
    const entry = resolved.entitlements[feature];
    if (!entry.enabled) return 0;
    return entry.limitValue;
  }

  async assertFeature(tenantId: string, feature: FeatureKey): Promise<void> {
    const resolved = await this.resolve(tenantId);
    if (resolved.tenantStatus !== "active") {
      throw new AppError("FORBIDDEN", "This server is suspended", { expose: true });
    }
    if (!resolved.entitlements[feature].enabled) {
      throw new PlanLimitError(
        `${FEATURES[feature].label} is not included in the assigned ${resolved.plan?.name ?? "current"} plan. Ask the platform owner about an upgrade or entitlement change.`,
        {
          feature,
          plan: resolved.plan?.code ?? null,
        },
      );
    }
  }

  /** Number of Minecraft servers the tenant currently uses. */
  async countMinecraftServers(tenantId: string): Promise<number> {
    const rows = await this.db
      .select({ value: count() })
      .from(minecraftServers)
      .where(and(eq(minecraftServers.tenantId, tenantId), isNull(minecraftServers.deletedAt)));
    return rows[0]?.value ?? 0;
  }

  /**
   * Enforces the Minecraft server slot limit. Called before a server is
   * created, after the feature itself has been authorised.
   */
  async assertCanAddMinecraftServer(tenantId: string): Promise<void> {
    const resolved = await this.resolve(tenantId);
    const entitlement = resolved.entitlements["minecraft.monitoring"];
    if (!entitlement.enabled) {
      throw new PlanLimitError("Minecraft monitoring is not included in the server's plan", {
        feature: "minecraft.monitoring",
        plan: resolved.plan?.code ?? null,
      });
    }
    const slots = resolved.entitlements["minecraft.servers"];
    if (resolved.tenantStatus !== "active") {
      throw new AppError("FORBIDDEN", "This server is not active", { expose: true });
    }
    if (!slots.enabled) {
      throw new PlanLimitError("Minecraft server slots are not included in the server's plan", {
        feature: "minecraft.servers",
        plan: resolved.plan?.code ?? null,
      });
    }
    if (slots.limitValue === null) return;
    const used = await this.countMinecraftServers(tenantId);
    if (used >= slots.limitValue) {
      throw new PlanLimitError(
        `The ${resolved.plan?.name ?? "current"} plan allows ${slots.limitValue} Minecraft server(s); remove one or upgrade the plan`,
        {
          feature: "minecraft.servers",
          limit: slots.limitValue,
          current: used,
          plan: resolved.plan?.code ?? null,
        },
      );
    }
  }

  /** History retention in days, or null when unlimited. */
  async historyRetentionDays(tenantId: string): Promise<number | null> {
    return this.getLimit(tenantId, "minecraft.history_days");
  }
}
