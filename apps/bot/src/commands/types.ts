import { z } from "zod";
import type { FeatureKey, Permission } from "@guardian/permissions";
import { ValidationError, type DiscordMessagePayload } from "@guardian/shared";
import type { BotContext } from "../context.js";

/* -------------------------------------------------------------------------- */
/* Options                                                                     */
/* -------------------------------------------------------------------------- */

export type OptionType = "string" | "integer" | "number" | "boolean" | "user" | "channel" | "role";

/** Resolved option values. User, channel and role options hold their ID. */
export type OptionValue = string | number | boolean | null;
export type OptionValues = Record<string, OptionValue>;

export interface OptionChoice {
  name: string;
  value: string | number;
}

export interface CommandOption {
  name: string;
  description: string;
  type: OptionType;
  required?: boolean;
  choices?: OptionChoice[];
  minValue?: number;
  maxValue?: number;
  minLength?: number;
  maxLength?: number;
  /** Discord channel type integers a channel option accepts. */
  channelTypes?: number[];
}

/* -------------------------------------------------------------------------- */
/* Replies and command I/O                                                     */
/* -------------------------------------------------------------------------- */

export interface ReplyPayload extends DiscordMessagePayload {
  /** Only the invoking member sees the reply. */
  ephemeral?: boolean;
}

export type Reply = (payload: ReplyPayload) => Promise<void>;

/** Everything a command needs to know about the invocation besides its options. */
export interface CommandIO {
  actorId: string;
  channelId: string;
  reply: Reply;
}

/* -------------------------------------------------------------------------- */
/* Definitions                                                                 */
/* -------------------------------------------------------------------------- */

export interface LeafDefinition<S extends z.ZodType> {
  /** Subcommand name, or null for a command that has no subcommands. */
  name: string | null;
  description: string;
  /** Required application permission, or null when every member may run it. */
  permission: Permission | null;
  /** Feature checked by the shared entitlement service before execution. */
  feature?: FeatureKey;
  options: CommandOption[];
  /** Public replies are opt-in; everything else is ephemeral. */
  public?: boolean;
  schema: S;
  execute: (ctx: BotContext, input: z.output<S>, io: CommandIO) => Promise<void>;
}

/**
 * A command (or subcommand) without its schema type. The schema and the
 * handler are defined together in `leaf()` and cannot drift apart.
 */
export interface CommandLeaf {
  name: string | null;
  description: string;
  permission: Permission | null;
  feature?: FeatureKey;
  options: CommandOption[];
  public: boolean;
  parse: (values: OptionValues) => unknown;
  /** The schema type is erased; only `leaf()` connects it to the handler. */
  execute: (ctx: BotContext, input: unknown, io: CommandIO) => Promise<void>;
}

export function leaf<S extends z.ZodType>(definition: LeafDefinition<S>): CommandLeaf {
  return {
    name: definition.name,
    description: definition.description,
    permission: definition.permission,
    ...(definition.feature ? { feature: definition.feature } : {}),
    options: definition.options,
    public: definition.public ?? false,
    parse: (values) => {
      const result = definition.schema.safeParse(values);
      if (!result.success) throw new ValidationError("Invalid options", result.error.issues);
      return result.data;
    },
    execute: (ctx, input, io) => definition.execute(ctx, input as z.output<S>, io),
  };
}

export interface CommandDefinition {
  name: string;
  description: string;
  /**
   * A single leaf with `name: null` for a command without subcommands, or one
   * leaf per subcommand.
   */
  subcommands: CommandLeaf[];
}

/* -------------------------------------------------------------------------- */
/* Option helpers                                                              */
/* -------------------------------------------------------------------------- */

export const user = (name: string, description: string, required = true): CommandOption => ({
  name,
  description,
  type: "user",
  required,
});

export const channel = (name: string, description: string, required = true): CommandOption => ({
  name,
  description,
  type: "channel",
  required,
});

/** Text options are required unless `required: false` is passed. */
export const text = (
  name: string,
  description: string,
  limits: { required?: boolean; minLength?: number; maxLength?: number; choices?: OptionChoice[] } = {},
): CommandOption => ({ name, description, type: "string", required: true, ...limits });

/** Integer options are required unless `required: false` is passed. */
export const integer = (
  name: string,
  description: string,
  limits: { required?: boolean; minValue?: number; maxValue?: number } = {},
): CommandOption => ({ name, description, type: "integer", required: true, ...limits });

export const flag = (name: string, description: string): CommandOption => ({
  name,
  description,
  type: "boolean",
  required: false,
});

export const SNOWFLAKE = /^\d{17,20}$/;
export const snowflake = z.string().regex(SNOWFLAKE, "must be a Discord ID");
export const reasonSchema = z.string().trim().min(3, "must be at least 3 characters").max(500);
export const uuidSchema = z.string().uuid("must be a valid ID");
