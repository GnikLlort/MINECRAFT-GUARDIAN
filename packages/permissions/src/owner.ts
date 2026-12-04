import { ConfigurationError, ForbiddenError, isSnowflake } from "@guardian/shared";

/**
 * Owner identity.
 *
 * The owner is defined by exactly one server-side value: `OWNER_DISCORD_ID`.
 * It is compared only with the authenticated Discord OAuth2 user ID (a
 * snowflake). Usernames and display names are never used, because they can be
 * changed by the account holder.
 */

/** Validates the configured owner identity and returns it. */
export function assertOwnerId(value: string | undefined | null): string {
  if (!value) {
    throw new ConfigurationError(
      "OWNER_DISCORD_ID is not set. The application refuses to start without an immutable owner identity.",
    );
  }
  if (!isSnowflake(value)) {
    throw new ConfigurationError(
      "OWNER_DISCORD_ID must be a Discord user ID (17-20 digits). Enable Developer Mode in Discord, right-click your profile and choose Copy User ID.",
    );
  }
  return value;
}

/**
 * The single owner check used everywhere.
 *
 * `ownerDiscordId` is injected (rather than read from `process.env` inside
 * this function) so that it is validated once at startup and so tests can
 * exercise the logic without mutating the environment.
 */
export function isOwner(discordUserId: string, ownerDiscordId: string): boolean {
  if (!isSnowflake(discordUserId) || !isSnowflake(ownerDiscordId)) return false;
  return discordUserId === ownerDiscordId;
}

/** Throws unless `discordUserId` is the configured owner. */
export function assertOwner(discordUserId: string, ownerDiscordId: string): void {
  if (!isOwner(discordUserId, ownerDiscordId)) {
    throw new ForbiddenError("This action is restricted to the application owner");
  }
}

/**
 * Guards automated and manual moderation: the owner can never be banned,
 * kicked, timed out, warned or quarantined by the application.
 */
export function assertNotOwner(targetDiscordId: string, ownerDiscordId: string, action: string): void {
  if (isOwner(targetDiscordId, ownerDiscordId)) {
    throw new ForbiddenError(`The application owner cannot be ${action}`);
  }
}

/** True when the account must be skipped by automated moderation. */
export function isProtectedAccount(targetDiscordId: string, ownerDiscordId: string): boolean {
  return isOwner(targetDiscordId, ownerDiscordId);
}
