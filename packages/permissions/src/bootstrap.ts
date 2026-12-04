import { ConfigurationError, type Logger } from "@guardian/shared";
import {
  assignRole,
  auditLogs,
  guildConfig,
  listDiscordIdsWithRole,
  revokeRole,
  revokeSessionsForDiscordId,
  upsertDiscordUser,
  writeAuditLog,
  type Database,
} from "@guardian/database";
import { desc, eq } from "drizzle-orm";
import { assertOwnerId } from "./owner.js";

export interface OwnerStatus {
  envOwnerDiscordId: string;
  databaseOwners: string[];
  /** True when the database holds exactly the configured owner. */
  consistent: boolean;
  lastBootstrapAt: Date | null;
  guildConfigured: boolean;
}

export interface BootstrapResult {
  ownerDiscordId: string;
  /** True when no owner existed before this run. */
  created: boolean;
  /** Previous owners whose OWNER role was revoked by this run. */
  transferredFrom: string[];
}

export interface BootstrapOptions {
  actor: "system" | "console";
  logger?: Logger;
  reason?: string;
}

const ACTOR_LABEL: Record<BootstrapOptions["actor"], string> = {
  system: "system:bootstrap",
  console: "console",
};

export async function getOwnerStatus(db: Database, ownerDiscordId: string): Promise<OwnerStatus> {
  const ownerId = assertOwnerId(ownerDiscordId);
  const databaseOwners = await listDiscordIdsWithRole(db, "OWNER");
  const lastBootstrap = await db.query.auditLogs.findFirst({
    where: eq(auditLogs.action, "owner.bootstrap"),
    orderBy: [desc(auditLogs.createdAt)],
  });
  const guild = await db.query.guildConfig.findFirst();
  return {
    envOwnerDiscordId: ownerId,
    databaseOwners,
    consistent: databaseOwners.length === 1 && databaseOwners[0] === ownerId,
    lastBootstrapAt: lastBootstrap?.createdAt ?? null,
    guildConfigured: Boolean(guild),
  };
}

/**
 * Creates, verifies or transfers the immutable OWNER application role.
 *
 * This is the only code path that can assign or revoke OWNER. It runs at
 * application startup (idempotent) and from `pnpm owner:sync` on the server
 * console. There is no HTTP endpoint, Discord command or dashboard control
 * that calls it, and ownership is never granted to "the first user".
 */
export async function bootstrapOwner(
  db: Database,
  input: { ownerDiscordId: string; discordGuildId?: string | null },
  options: BootstrapOptions,
): Promise<BootstrapResult> {
  const ownerId = assertOwnerId(input.ownerDiscordId);
  const actorLabel = ACTOR_LABEL[options.actor];
  const reason = options.reason ?? "OWNER_DISCORD_ID bootstrap";

  try {
    const result = await db.transaction(async (tx) => {
      if (input.discordGuildId) {
        await tx.insert(guildConfig).values({ guildId: input.discordGuildId }).onConflictDoNothing();
      }

      const existing = await listDiscordIdsWithRole(tx, "OWNER");
      const transferredFrom = existing.filter((id) => id !== ownerId);
      const created = existing.length === 0;

      for (const previous of transferredFrom) {
        await revokeRole(tx, {
          discordId: previous,
          role: "OWNER",
          revokedBy: actorLabel,
          reason: "Ownership changed through OWNER_DISCORD_ID",
        });
        // The previous owner must lose dashboard access immediately.
        await revokeSessionsForDiscordId(tx, previous, "ownership_change");
      }

      if (!existing.includes(ownerId)) {
        await upsertDiscordUser(tx, { discordId: ownerId });
        await assignRole(tx, { discordId: ownerId, role: "OWNER", assignedBy: actorLabel, reason });
      }

      const after = await listDiscordIdsWithRole(tx, "OWNER");
      if (after.length !== 1 || after[0] !== ownerId) {
        throw new ConfigurationError(
          `Owner bootstrap verification failed: expected [${ownerId}] but found [${after.join(", ")}]`,
        );
      }

      await writeAuditLog(tx, {
        actorId: actorLabel,
        actorType: options.actor,
        action: "owner.bootstrap",
        targetType: "user",
        targetId: ownerId,
        result: "success",
        metadata: {
          created,
          transferredFrom,
          ownersBefore: existing,
          guildId: input.discordGuildId ?? null,
          reason,
        },
      });

      if (transferredFrom.length > 0) {
        await writeAuditLog(tx, {
          actorId: actorLabel,
          actorType: options.actor,
          action: "owner.transferred",
          targetType: "user",
          targetId: ownerId,
          result: "success",
          metadata: { previousOwners: transferredFrom, newOwner: ownerId },
        });
      }

      return { ownerDiscordId: ownerId, created, transferredFrom };
    });

    options.logger?.info(
      { ownerDiscordId: ownerId, created: result.created, transferredFrom: result.transferredFrom },
      "owner bootstrap complete",
    );
    return result;
  } catch (error) {
    // The transaction rolled back, so the failure is recorded separately.
    await writeAuditLog(db, {
      actorId: actorLabel,
      actorType: options.actor,
      action: "owner.bootstrap",
      targetType: "user",
      targetId: ownerId,
      result: "failure",
      metadata: { error: error instanceof Error ? error.message : String(error) },
    }).catch(() => undefined);
    options.logger?.error({ err: error, ownerDiscordId: ownerId }, "owner bootstrap failed");
    throw error;
  }
}

/** Read-only consistency check used by `pnpm owner:verify`. */
export async function verifyOwner(
  db: Database,
  ownerDiscordId: string,
): Promise<{ ok: boolean; status: OwnerStatus; message: string }> {
  const status = await getOwnerStatus(db, ownerDiscordId);
  if (status.consistent) {
    return { ok: true, status, message: `Owner ${status.envOwnerDiscordId} is consistent with the database.` };
  }
  if (status.databaseOwners.length === 0) {
    return {
      ok: false,
      status,
      message: "No OWNER role exists in the database. Start an application or run `pnpm owner:sync`.",
    };
  }
  return {
    ok: false,
    status,
    message: `OWNER_DISCORD_ID is ${status.envOwnerDiscordId} but the database holds [${status.databaseOwners.join(", ")}]. Run \`pnpm owner:sync\` to apply the change.`,
  };
}
