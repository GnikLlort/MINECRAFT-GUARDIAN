import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  calls: [] as { method: string; route: string; options: Record<string, unknown> | undefined }[],
  /** FIFO queue of values to return; an Error instance is thrown instead. */
  results: [] as unknown[],
  token: "",
}));

vi.mock("discord.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("discord.js")>();
  class FakeREST {
    constructor(_options: unknown) {}
    setToken(token: string) {
      state.token = token;
      return this;
    }
    on() {
      return this;
    }
    private run(method: string, route: string, options?: Record<string, unknown>) {
      state.calls.push({ method, route, options });
      const next = state.results.shift();
      if (next instanceof Error) throw next;
      return Promise.resolve(next ?? null);
    }
    get(route: string, options?: Record<string, unknown>) {
      return this.run("get", route, options);
    }
    post(route: string, options?: Record<string, unknown>) {
      return this.run("post", route, options);
    }
    put(route: string, options?: Record<string, unknown>) {
      return this.run("put", route, options);
    }
    patch(route: string, options?: Record<string, unknown>) {
      return this.run("patch", route, options);
    }
    delete(route: string, options?: Record<string, unknown>) {
      return this.run("delete", route, options);
    }
  }
  return { ...actual, REST: FakeREST };
});

import { DiscordAPIError, HTTPError, PermissionFlagsBits, Routes } from "discord.js";
import { DiscordRestGateway } from "@guardian/discord";
import { ExternalServiceError, ForbiddenError, NotFoundError, ValidationError } from "@guardian/shared";

const GUILD = "900000000000000001";
const USER = "100000000000000001";
const ROLE = "910000000000000001";
const CHANNEL = "920000000000000001";

function apiError(code: number, status: number): DiscordAPIError {
  return new DiscordAPIError({ code, message: "test" }, code, status, "GET", "https://discord.test", { body: undefined, files: [] });
}

let gateway: DiscordRestGateway;

beforeEach(() => {
  state.calls = [];
  state.results = [];
  state.token = "";
  gateway = new DiscordRestGateway({ token: "bot-token", guildId: GUILD });
});

describe("request construction", () => {
  it("uses the bot token", () => {
    expect(state.token).toBe("bot-token");
  });

  it("requests guild counts and maps the guild", async () => {
    state.results.push({ id: GUILD, name: "Guild", owner_id: USER, approximate_member_count: 42, icon: "abc" });
    const guild = await gateway.getGuild();
    expect(guild).toEqual({
      id: GUILD,
      name: "Guild",
      ownerId: USER,
      memberCount: 42,
      iconUrl: "https://cdn.discordapp.com/icons/900000000000000001/abc.png?size=128",
    });
    expect(state.calls[0]?.route).toBe(Routes.guild(GUILD));
    expect(String((state.calls[0]?.options?.query as URLSearchParams).get("with_counts"))).toBe("true");
  });

  it("maps permission bits to flag names", async () => {
    state.results.push([
      {
        id: ROLE,
        name: "Staff",
        position: 3,
        managed: false,
        mentionable: true,
        hoist: true,
        color: 123,
        permissions: (PermissionFlagsBits.Administrator | PermissionFlagsBits.KickMembers).toString(),
      },
    ]);
    const [role] = await gateway.getRoles();
    expect(role?.permissions.sort()).toEqual(["Administrator", "KickMembers"].sort());
  });

  it("maps channel overwrites", async () => {
    state.results.push({
      id: CHANNEL,
      name: "general",
      type: 0,
      permission_overwrites: [
        { id: GUILD, type: 0, allow: PermissionFlagsBits.ViewChannel.toString(), deny: PermissionFlagsBits.SendMessages.toString() },
        { id: USER, type: 1, allow: "0", deny: "0" },
      ],
    });
    const overwrites = await gateway.getChannelOverwrites(CHANNEL);
    expect(overwrites).toEqual([
      { id: GUILD, type: "role", allow: ["ViewChannel"], deny: ["SendMessages"] },
      { id: USER, type: "member", allow: [], deny: [] },
    ]);
  });

  it("sends permission bits when setting an overwrite", async () => {
    state.results.push(null);
    await gateway.setChannelOverwrite(CHANNEL, GUILD, "role", { allow: ["ViewChannel"], deny: ["SendMessages", "AddReactions"] }, "test");
    const call = state.calls[0];
    expect(call?.method).toBe("put");
    expect(call?.route).toBe(Routes.channelPermission(CHANNEL, GUILD));
    expect(call?.options?.reason).toBe("test");
    expect(call?.options?.body).toEqual({
      type: 0,
      allow: PermissionFlagsBits.ViewChannel.toString(),
      deny: (PermissionFlagsBits.SendMessages | PermissionFlagsBits.AddReactions).toString(),
    });
  });

  it("rejects unknown permission names before calling Discord", async () => {
    await expect(
      gateway.setChannelOverwrite(CHANNEL, GUILD, "role", { allow: ["NotAPermission"] }, "test"),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(state.calls).toHaveLength(0);
  });

  it("adds and removes roles with an audit reason", async () => {
    state.results.push(null, null);
    await gateway.addMemberRole(USER, ROLE, "verified");
    await gateway.removeMemberRole(USER, ROLE, "unverified");
    expect(state.calls[0]).toMatchObject({ method: "put", route: Routes.guildMemberRole(GUILD, USER, ROLE), options: { reason: "verified" } });
    expect(state.calls[1]).toMatchObject({ method: "delete", route: Routes.guildMemberRole(GUILD, USER, ROLE) });
  });

  it("clamps the ban message deletion window to seven days", async () => {
    state.results.push(null);
    await gateway.banMember(USER, "rule violation", 999_999_999);
    expect(state.calls[0]?.options?.body).toEqual({ delete_message_seconds: 604_800 });
  });

  it("sends an ISO timestamp for timeouts and null to clear", async () => {
    state.results.push({ user: { id: USER, username: "u" }, roles: [] }, { user: { id: USER, username: "u" }, roles: [] });
    const until = new Date("2026-12-04T00:00:00.000Z");
    await gateway.timeoutMember(USER, until, "cool down");
    await gateway.clearTimeout(USER, "appeal accepted");
    expect(state.calls[0]?.options?.body).toEqual({ communication_disabled_until: until.toISOString() });
    expect(state.calls[1]?.options?.body).toEqual({ communication_disabled_until: null });
  });

  it("clamps slowmode to the Discord maximum", async () => {
    state.results.push({ id: CHANNEL, name: "general", type: 0 });
    await gateway.setChannelSlowmode(CHANNEL, 999_999, "raid");
    expect(state.calls[0]?.options?.body).toEqual({ rate_limit_per_user: 21_600 });
  });
});

describe("direct messages", () => {
  it("returns the message ID when the DM is delivered", async () => {
    state.results.push({ id: "dm-channel" }, { id: "dm-message" });
    expect(await gateway.sendDirectMessage(USER, { content: "hi" })).toBe("dm-message");
    expect(state.calls[0]).toMatchObject({ method: "post", route: Routes.userChannels() });
    expect(state.calls[0]?.options?.body).toEqual({ recipient_id: USER });
  });

  it("returns null when the user has DMs closed", async () => {
    state.results.push({ id: "dm-channel" }, apiError(50007, 403));
    expect(await gateway.sendDirectMessage(USER, { content: "hi" })).toBeNull();
  });

  it("returns null when the user cannot be found", async () => {
    state.results.push(apiError(10013, 404));
    expect(await gateway.sendDirectMessage(USER, { content: "hi" })).toBeNull();
  });

  it("propagates other DM failures", async () => {
    state.results.push({ id: "dm-channel" }, apiError(50013, 403));
    await expect(gateway.sendDirectMessage(USER, { content: "hi" })).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("error mapping", () => {
  it("maps 404 and unknown-entity codes to NotFoundError", async () => {
    state.results.push(apiError(10007, 404));
    await expect(gateway.kickMember(USER, "x")).rejects.toBeInstanceOf(NotFoundError);
    state.results.push(apiError(10003, 400));
    await expect(gateway.getChannel(CHANNEL)).resolves.toBeNull();
  });

  it("maps 403 and missing-access codes to ForbiddenError", async () => {
    state.results.push(apiError(50001, 403));
    await expect(gateway.addMemberRole(USER, ROLE)).rejects.toBeInstanceOf(ForbiddenError);
    state.results.push(apiError(50013, 403));
    await expect(gateway.banMember(USER, "x")).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("maps invalid form bodies to ValidationError", async () => {
    state.results.push(apiError(50035, 400));
    await expect(gateway.createChannel({ name: "x", type: 0 })).rejects.toBeInstanceOf(ValidationError);
  });

  it("maps other API errors and HTTP errors to ExternalServiceError", async () => {
    state.results.push(apiError(0, 500));
    await expect(gateway.getRoles()).rejects.toBeInstanceOf(ExternalServiceError);
    state.results.push(new HTTPError(502, "Bad Gateway", "GET", "https://discord.test", { body: undefined, files: [] }));
    await expect(gateway.getRoles()).rejects.toBeInstanceOf(ExternalServiceError);
  });

  it("never leaks the bot token in an error message", async () => {
    state.results.push(apiError(0, 500));
    await gateway.getRoles().catch((error: Error) => {
      expect(error.message).not.toContain("bot-token");
    });
  });

  it("ignores a missing overwrite on delete", async () => {
    state.results.push(apiError(10003, 404));
    await expect(gateway.deleteChannelOverwrite(CHANNEL, GUILD, "cleanup")).resolves.toBeUndefined();
  });

  it("falls back to single deletes when bulk delete hits the 14-day limit", async () => {
    state.results.push(apiError(50034, 400), null, null);
    const deleted = await gateway.bulkDeleteMessages(CHANNEL, ["1", "2"], "purge");
    expect(deleted).toBe(2);
    expect(state.calls.map((call) => call.method)).toEqual(["post", "delete", "delete"]);
  });

  it("skips messages that were already deleted", async () => {
    state.results.push(apiError(10008, 404));
    expect(await gateway.bulkDeleteMessages(CHANNEL, ["1"], "purge")).toBe(0);
  });
});
