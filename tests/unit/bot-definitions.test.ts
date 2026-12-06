import { describe, expect, it, vi } from "vitest";
import type { ChatInputCommandInteraction } from "discord.js";
import { ApplicationCommandOptionType, InteractionContextType } from "discord.js";
import { isPermission } from "@guardian/permissions";
import {
  AppError,
  ConflictError,
  ExternalServiceError,
  ForbiddenError,
  NotFoundError,
  RateLimitError,
  ValidationError,
} from "@guardian/shared";
import {
  COMMAND_DEFINITIONS,
  formatDuration,
  isPlainCommand,
  parseDuration,
  resolveLeaf,
  type CommandLeaf,
} from "../../apps/bot/src/commands/index.js";
import { toDiscordPayloads } from "../../apps/bot/src/definitions.js";
import { readOptionValues, toInvocation } from "../../apps/bot/src/client.js";
import { describeError } from "../../apps/bot/src/router.js";
import { runRegisterCommandsCommand } from "../../scripts/register-commands.js";

const NAME = /^[-_a-z0-9]{1,32}$/;

function leaves(): { command: string; leaf: CommandLeaf }[] {
  return COMMAND_DEFINITIONS.flatMap((definition) =>
    definition.subcommands.map((leaf) => ({ command: definition.name, leaf })),
  );
}

describe("command definitions", () => {
  it("uses unique, valid command and subcommand names", () => {
    const names = COMMAND_DEFINITIONS.map((definition) => definition.name);
    expect(new Set(names).size).toBe(names.length);
    for (const definition of COMMAND_DEFINITIONS) {
      expect(definition.name, definition.name).toMatch(NAME);
      expect(definition.description.length, definition.name).toBeGreaterThan(0);
      expect(definition.description.length, definition.name).toBeLessThanOrEqual(100);
      expect(definition.subcommands.length, definition.name).toBeGreaterThan(0);
      expect(definition.subcommands.length, definition.name).toBeLessThanOrEqual(25);

      const subcommands = definition.subcommands.map((leaf) => leaf.name);
      expect(new Set(subcommands).size, definition.name).toBe(subcommands.length);
      if (isPlainCommand(definition)) {
        expect(subcommands).toEqual([null]);
      } else {
        for (const leaf of definition.subcommands) {
          expect(leaf.name, definition.name).toMatch(NAME);
          expect(leaf.description.length, `${definition.name} ${String(leaf.name)}`).toBeGreaterThan(0);
          expect(leaf.description.length, `${definition.name} ${String(leaf.name)}`).toBeLessThanOrEqual(100);
        }
      }
    }
  });

  it("declares options Discord accepts", () => {
    for (const { command, leaf } of leaves()) {
      const label = `${command} ${String(leaf.name)}`;
      expect(leaf.options.length, label).toBeLessThanOrEqual(25);
      const names = leaf.options.map((option) => option.name);
      expect(new Set(names).size, label).toBe(names.length);

      let seenOptional = false;
      for (const option of leaf.options) {
        expect(option.name, label).toMatch(NAME);
        expect(option.description.length, `${label} ${option.name}`).toBeGreaterThan(0);
        expect(option.description.length, `${label} ${option.name}`).toBeLessThanOrEqual(100);
        if (option.required === true) {
          // Discord rejects a required option that follows an optional one.
          expect(seenOptional, `${label} ${option.name}`).toBe(false);
        } else {
          seenOptional = true;
        }
        if (option.choices) {
          expect(option.choices.length, `${label} ${option.name}`).toBeLessThanOrEqual(25);
          for (const choice of option.choices) {
            expect(choice.name.length, `${label} ${option.name}`).toBeLessThanOrEqual(100);
            expect(["string", "integer", "number"]).toContain(option.type);
            expect(typeof choice.value).toBe(option.type === "string" ? "string" : "number");
          }
        }
        if (option.minValue !== undefined && option.maxValue !== undefined) {
          expect(option.minValue, `${label} ${option.name}`).toBeLessThanOrEqual(option.maxValue);
        }
      }
    }
  });

  it("only references permissions that exist", () => {
    for (const { command, leaf } of leaves()) {
      if (leaf.permission !== null)
        expect(isPermission(leaf.permission), `${command} ${String(leaf.name)}`).toBe(true);
    }
  });

  it("rejects a missing required option and accepts a command without options", () => {
    for (const { command, leaf } of leaves()) {
      const label = `${command} ${String(leaf.name)}`;
      const requiresInput = leaf.options.some((option) => option.required === true);
      if (requiresInput) {
        expect(() => leaf.parse({}), label).toThrow(ValidationError);
      } else {
        expect(() => leaf.parse({}), label).not.toThrow();
      }
    }
  });

  it("resolves leaves by name", () => {
    const mod = COMMAND_DEFINITIONS.find((definition) => definition.name === "mod");
    expect(mod).toBeDefined();
    expect(resolveLeaf(mod!, "warn")?.permission).toBe("moderation.warn");
    expect(resolveLeaf(mod!, "nope")).toBeNull();
    const help = COMMAND_DEFINITIONS.find((definition) => definition.name === "help");
    expect(resolveLeaf(help!, null)?.name).toBeNull();
    expect(resolveLeaf(help!, "anything")).toBeNull();
  });
});

describe("toDiscordPayloads", () => {
  const payloads = toDiscordPayloads(COMMAND_DEFINITIONS);

  it("produces guild-only chat input commands", () => {
    expect(payloads.map((payload) => payload.name)).toEqual(
      COMMAND_DEFINITIONS.map((definition) => definition.name),
    );
    for (const payload of payloads) {
      expect(payload.type).toBeUndefined();
      expect(payload.contexts).toEqual([InteractionContextType.Guild]);
      expect(payload.default_member_permissions).toBeUndefined();
    }
  });

  it("maps subcommands and options to Discord option types", () => {
    const mod = payloads.find((payload) => payload.name === "mod");
    const warn = mod?.options?.find((option) => option.name === "warn");
    expect(warn?.type).toBe(ApplicationCommandOptionType.Subcommand);
    const options = warn && "options" in warn ? warn.options : [];
    expect(options?.map((option) => [option.name, option.type, option.required])).toEqual([
      ["user", ApplicationCommandOptionType.User, true],
      ["reason", ApplicationCommandOptionType.String, true],
      ["severity", ApplicationCommandOptionType.String, false],
      ["points", ApplicationCommandOptionType.Integer, false],
    ]);
    const severity = options?.find((option) => option.name === "severity");
    expect(severity && "choices" in severity ? severity.choices : undefined).toEqual([
      { name: "minor", value: "minor" },
      { name: "moderate", value: "moderate" },
      { name: "severe", value: "severe" },
    ]);
    const points = options?.find((option) => option.name === "points");
    expect(points && "min_value" in points ? [points.min_value, points.max_value] : undefined).toEqual([
      1, 10,
    ]);
  });

  it("puts a plain command's options at the top level", () => {
    const help = payloads.find((payload) => payload.name === "help");
    expect(help?.options).toEqual([]);
  });

  it("refuses choices whose value type does not match the option", () => {
    expect(() =>
      toDiscordPayloads([
        {
          name: "broken",
          description: "Broken",
          subcommands: [
            {
              name: null,
              description: "Broken",
              permission: null,
              public: false,
              options: [
                { name: "mode", description: "Mode", type: "string", choices: [{ name: "one", value: 1 }] },
              ],
              parse: () => ({}),
              execute: async () => undefined,
            },
          ],
        },
      ]),
    ).toThrow(TypeError);
  });
});

describe("durations", () => {
  it("parses compound durations", () => {
    expect(parseDuration("30s")).toBe(30);
    expect(parseDuration("10m")).toBe(600);
    expect(parseDuration("2h")).toBe(7_200);
    expect(parseDuration("1d12h")).toBe(129_600);
    expect(parseDuration("1h30m15s")).toBe(5_415);
    expect(parseDuration(" 5m ")).toBe(300);
  });

  it("rejects durations without a unit, empty input and out-of-range values", () => {
    for (const value of ["", "10", "soon", "-5m", "1w", "m", "1.5h"]) {
      expect(() => parseDuration(value), value).toThrow(ValidationError);
    }
    expect(() => parseDuration("29d")).toThrow(ValidationError);
    expect(parseDuration("28d")).toBe(28 * 86_400);
    expect(() => parseDuration("2h", 3_600)).toThrow(ValidationError);
  });

  it("formats seconds compactly", () => {
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(61)).toBe("1m 1s");
    expect(formatDuration(90_061)).toBe("1d 1h 1m 1s");
    expect(formatDuration(3_600)).toBe("1h");
  });
});

describe("describeError", () => {
  it("shows safe application errors and hides the rest", () => {
    expect(describeError(new ForbiddenError("No"))).toBe("No");
    expect(describeError(new NotFoundError("Missing"))).toBe("Missing");
    expect(describeError(new ConflictError("Already"))).toBe("Already");
    expect(describeError(new RateLimitError(42, "Not ready"))).toBe("Not ready. Try again in 42 second(s).");
    expect(describeError(new ExternalServiceError("token leaked"))).toBe(
      "Something went wrong. The error has been logged.",
    );
    expect(describeError(new Error("boom"))).toBe("Something went wrong. The error has been logged.");
    expect(describeError("boom")).toBe("Something went wrong. The error has been logged.");
  });

  it("lists validation issues", () => {
    const error = new ValidationError("Invalid options", [
      { path: ["user"], message: "must be a Discord ID" },
      { path: ["points"], message: "Too big" },
    ]);
    expect(describeError(error)).toBe("Invalid options: user: must be a Discord ID; points: Too big");
    expect(describeError(new ValidationError("Duration must look like 30s"))).toBe(
      "Duration must look like 30s",
    );
    expect(new AppError("FORBIDDEN", "hidden", { expose: false }).expose).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* discord.js adapter                                                          */
/* -------------------------------------------------------------------------- */

const USER = "500000000000000005";

function fakeInteraction(overrides: Record<string, unknown> = {}) {
  const values: Record<string, unknown> = {
    user: { id: USER },
    reason: "Spamming invites",
    points: 3,
  };
  const interaction = {
    commandName: "mod",
    user: { id: "300000000000000003" },
    channelId: "920000000000000002",
    guildId: "900000000000000001",
    deferred: false,
    replied: false,
    options: {
      getSubcommand: (required?: boolean) => (required === false ? "warn" : "warn"),
      getString: (name: string) => (typeof values[name] === "string" ? values[name] : null),
      getInteger: (name: string) => (typeof values[name] === "number" ? values[name] : null),
      getNumber: () => null,
      getBoolean: () => null,
      getUser: (name: string) => (name === "user" ? { id: USER } : null),
      getChannel: () => null,
      getRole: () => null,
    },
    deferReply: vi.fn(async () => {
      interaction.deferred = true;
    }),
    editReply: vi.fn(async () => ({})),
    ...overrides,
  };
  return interaction;
}

describe("interaction adapter", () => {
  it("reads declared options and resolves user options to IDs", () => {
    const interaction = fakeInteraction();
    const values = readOptionValues(interaction.options as never, [
      { name: "user", description: "Member", type: "user" },
      { name: "reason", description: "Why", type: "string" },
      { name: "points", description: "Points", type: "integer" },
      { name: "severity", description: "Severity", type: "string" },
      { name: "optionalUser", description: "Optional member", type: "user", required: false },
    ]);
    expect(values).toEqual({
      user: USER,
      reason: "Spamming invites",
      points: 3,
      severity: null,
    });
  });

  it("defers a private invocation before command work and edits the deferred reply", async () => {
    const interaction = fakeInteraction();
    const invocation = await toInvocation(interaction as unknown as ChatInputCommandInteraction<"cached">);
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: 64 });
    expect(invocation).toMatchObject({
      commandName: "mod",
      subcommand: "warn",
      userId: "300000000000000003",
      channelId: "920000000000000002",
      guildId: "900000000000000001",
      values: { user: USER, reason: "Spamming invites", points: 3 },
    });
    await invocation!.reply({ content: "done", ephemeral: true });
    expect(interaction.deferReply).toHaveBeenCalledTimes(1);
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: "done",
      embeds: undefined,
      allowedMentions: { parse: [] },
    });
  });

  it("defers once before a command sends several replies", async () => {
    const interaction = fakeInteraction();
    const invocation = await toInvocation(interaction as unknown as ChatInputCommandInteraction<"cached">);
    expect(interaction.deferReply).toHaveBeenCalledTimes(1);
    await invocation!.reply({ content: "first" });
    await invocation!.reply({ content: "second" });
    expect(interaction.deferReply).toHaveBeenCalledTimes(1);
    expect(interaction.editReply).toHaveBeenCalledTimes(2);
  });

  it("ignores unknown commands and unknown subcommands", async () => {
    await expect(toInvocation(fakeInteraction({ commandName: "nope" }) as never)).resolves.toBeNull();
    const plain = fakeInteraction({ commandName: "help", options: { getSubcommand: () => null } });
    await expect(toInvocation(plain as never)).resolves.toMatchObject({ subcommand: null });
    await expect(
      toInvocation(fakeInteraction({ options: { getSubcommand: () => "nope" } }) as never),
    ).resolves.toBeNull();
  });
});

describe("commands:register", () => {
  const env = {
    APP_URL: "https://guardian.example.com",
    DATABASE_URL: "postgres://guardian:guardian@localhost:5432/guardian",
    DISCORD_GUILD_ID: "900000000000000001",
    OWNER_DISCORD_ID: "100000000000000001",
    DISCORD_TOKEN: "t".repeat(40),
    DISCORD_CLIENT_ID: "800000000000000001",
  };

  it("registers guild commands by default and global commands on request", async () => {
    const register = vi.fn(async () => COMMAND_DEFINITIONS.length);
    const guild = await runRegisterCommandsCommand([], { env, write: () => undefined, register });
    expect(guild.exitCode).toBe(0);
    expect(register).toHaveBeenCalledWith({
      token: "t".repeat(40),
      clientId: "800000000000000001",
      guildId: "900000000000000001",
    });
    expect(guild.lines.join("\n")).toContain(
      `Registered ${COMMAND_DEFINITIONS.length} command(s) (guild 900000000000000001).`,
    );

    const global = await runRegisterCommandsCommand(["--global"], { env, write: () => undefined, register });
    expect(global.exitCode).toBe(0);
    expect(register).toHaveBeenLastCalledWith(expect.objectContaining({ guildId: null }));
  });

  it("supports a dry run that never calls Discord", async () => {
    const register = vi.fn(async () => 0);
    const result = await runRegisterCommandsCommand(["--dry-run"], { env, write: () => undefined, register });
    expect(result.exitCode).toBe(0);
    expect(register).not.toHaveBeenCalled();
    expect(result.lines.join("\n")).toContain("/mod - Moderation");
  });

  it("rejects unknown arguments and reports configuration and Discord failures", async () => {
    const unknown = await runRegisterCommandsCommand(["--force"], { env, write: () => undefined });
    expect(unknown.exitCode).toBe(2);

    const misconfigured = await runRegisterCommandsCommand([], {
      env: { ...env, DISCORD_TOKEN: "short" },
      write: () => undefined,
    });
    expect(misconfigured.exitCode).toBe(1);
    expect(misconfigured.lines.join("\n")).toContain("DISCORD_TOKEN");

    const failed = await runRegisterCommandsCommand([], {
      env,
      write: () => undefined,
      register: async () => {
        throw new Error("Missing Access");
      },
    });
    expect(failed.exitCode).toBe(1);
    expect(failed.lines.join("\n")).toBe("commands:register failed: Missing Access");
  });
});
