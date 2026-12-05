import { AppError, RateLimitError, ValidationError, type Logger } from "@guardian/shared";
import { PERMISSION_LABELS } from "@guardian/permissions";
import { requireTenantId } from "@guardian/database";
import { z } from "zod";
import type { BotContext } from "./context.js";
import {
  COMMAND_DEFINITIONS,
  resolveLeaf,
  type CommandDefinition,
  type CommandIO,
  type OptionValues,
  type Reply,
} from "./commands/index.js";

export interface CommandInvocation {
  commandName: string;
  subcommand: string | null;
  userId: string;
  channelId: string;
  guildId: string;
  /** Resolved option values; user, channel and role options hold their ID. */
  values: OptionValues;
  reply: Reply;
}

export type CommandResult = "handled" | "unknown";

/** Message shown to the member for an error, never leaking internals. */
export function describeError(error: unknown): string {
  if (error instanceof RateLimitError) {
    return `${error.message}. Try again in ${error.retryAfterSeconds} second(s).`;
  }
  if (error instanceof ValidationError) {
    const issues = z
      .array(z.object({ path: z.array(z.union([z.string(), z.number()])), message: z.string() }))
      .safeParse(error.details);
    if (issues.success && issues.data.length > 0) {
      const text = issues.data
        .slice(0, 5)
        .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
        .join("; ");
      return `${error.message}: ${text}`;
    }
    return error.message;
  }
  if (error instanceof AppError && error.expose) return error.message;
  return "Something went wrong. The error has been logged.";
}

/**
 * Authorizes and runs slash commands.
 *
 * The permission check happens before options are parsed or any service is
 * called, and every reply other than an explicit public one is ephemeral.
 */
export class CommandRouter {
  constructor(
    private readonly ctx: BotContext,
    private readonly definitions: CommandDefinition[] = COMMAND_DEFINITIONS,
  ) {}

  async handle(invocation: CommandInvocation): Promise<CommandResult> {
    const definition = this.definitions.find((candidate) => candidate.name === invocation.commandName);
    const leaf = definition ? resolveLeaf(definition, invocation.subcommand) : null;
    if (!definition || !leaf) {
      await this.safeReply(invocation, { content: "Unknown command.", ephemeral: true });
      return "unknown";
    }
    if (invocation.guildId !== this.ctx.guildId) {
      await this.safeReply(invocation, {
        content: "This bot is not configured for this server.",
        ephemeral: true,
      });
      return "handled";
    }

    const io: CommandIO = {
      actorId: invocation.userId,
      channelId: invocation.channelId,
      reply: (payload) => this.safeReply(invocation, { ephemeral: !leaf.public, ...payload }),
    };
    try {
      if (leaf.permission !== null && !(await this.ctx.authz.authorize(invocation.userId, leaf.permission))) {
        await io.reply({
          content: `You need the **${PERMISSION_LABELS[leaf.permission]}** permission to use this command.`,
        });
        return "handled";
      }
      if (leaf.feature) {
        const tenantId = await requireTenantId(this.ctx.db);
        await this.ctx.entitlements.assertFeature(tenantId, leaf.feature);
      }
      const input = leaf.parse(invocation.values);
      await leaf.execute(this.ctx, input, io);
    } catch (error) {
      const message = describeError(error);
      this.logFailure(error, definition.name, leaf.name, invocation.userId);
      await io.reply({ content: message }).catch(() => undefined);
    }
    return "handled";
  }

  private logFailure(error: unknown, command: string, subcommand: string | null, userId: string): void {
    const logger: Logger = this.ctx.logger;
    const context = { err: error, command, subcommand, userId };
    if (error instanceof AppError && error.expose) logger.warn(context, "command refused");
    else logger.error(context, "command failed");
  }

  private async safeReply(invocation: CommandInvocation, payload: Parameters<Reply>[0]): Promise<void> {
    try {
      await invocation.reply(payload);
    } catch (error) {
      // The interaction may have expired; there is nothing left to tell the user.
      this.ctx.logger.warn(
        { err: error, command: invocation.commandName, userId: invocation.userId },
        "command reply failed",
      );
    }
  }
}
