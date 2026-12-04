import { describe, expect, it } from "vitest";
import {
  MessageAnalyzer,
  SpamConfigSchema,
  countMentions,
  extractInvites,
  extractUrls,
  isSuspiciousUrl,
  normaliseText,
  type MessageInput,
} from "@guardian/security";

const config = SpamConfigSchema.parse({});

function message(overrides: Partial<MessageInput> = {}): MessageInput {
  return {
    authorId: "100000000000000001",
    channelId: "200000000000000002",
    content: "hello everyone",
    attachmentNames: [],
    ...overrides,
  };
}

const codes = (input: MessageInput, now = 1_000_000): string[] =>
  new MessageAnalyzer(config).analyze(input, now).map((violation) => violation.code);

describe("text helpers", () => {
  it("normalises case, zero-width characters and whitespace", () => {
    expect(normaliseText("  FREE\u200B   Nitro ")).toBe("free nitro");
  });

  it("extracts URLs including bare domains", () => {
    expect(extractUrls("visit https://example.com/a and example.org")).toEqual([
      "https://example.com/a",
      "example.org",
    ]);
  });

  it("extracts invites across the known domains", () => {
    expect(extractInvites("join discord.gg/abc123 or discord.com/invite/xyz")).toHaveLength(2);
    expect(extractInvites("discord\u200B.gg/abc123")).toHaveLength(1);
  });

  it("counts user, role and everyone mentions", () => {
    expect(
      countMentions("<@100000000000000001> <@!100000000000000002> <@&100000000000000003> @everyone @here"),
    ).toBe(5);
    // Short numeric tokens are not Discord mentions.
    expect(countMentions("<@1> <@2>")).toBe(0);
  });
});

describe("link policy", () => {
  it("flags shorteners, IP hosts, punycode and look-alike domains", () => {
    for (const url of [
      "https://bit.ly/free",
      "http://192.168.1.5/login",
      "https://xn--80ak6aa92e.com/",
      "https://discord-nitro.com/claim",
      "https://steamcommunity.ru/trade",
    ]) {
      expect(isSuspiciousUrl(url, config.links).suspicious, url).toBe(true);
    }
  });

  it("allows ordinary and trusted domains", () => {
    for (const url of ["https://example.com", "https://discord.com/channels/1/2", "https://minecraft.net"]) {
      expect(isSuspiciousUrl(url, config.links).suspicious, url).toBe(false);
    }
  });

  it("honours blocklist and allowlist modes", () => {
    const blocklist = { mode: "blocklist" as const, domains: ["bad.example"], useBuiltInHeuristics: false };
    expect(isSuspiciousUrl("https://bad.example/x", blocklist).suspicious).toBe(true);
    expect(isSuspiciousUrl("https://bit.ly/x", blocklist).suspicious).toBe(false);

    const allowlist = { mode: "allowlist" as const, domains: ["good.example"], useBuiltInHeuristics: true };
    expect(isSuspiciousUrl("https://good.example/x", allowlist).suspicious).toBe(false);
    expect(isSuspiciousUrl("https://sub.good.example/x", allowlist).suspicious).toBe(false);
    expect(isSuspiciousUrl("https://other.example/x", allowlist).suspicious).toBe(true);
  });
});

describe("message analyser", () => {
  it("allows a normal message", () => {
    expect(codes(message())).toEqual([]);
  });

  it("detects flooding", () => {
    const analyzer = new MessageAnalyzer(config);
    const results = [];
    for (let i = 0; i < 6; i += 1) results.push(...analyzer.analyze(message({ content: `hi ${i}` }), 1_000_000 + i * 500));
    expect(results.map((violation) => violation.code)).toContain("flood");
  });

  it("detects repeated identical messages", () => {
    const analyzer = new MessageAnalyzer(config);
    const seen: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      seen.push(...analyzer.analyze(message({ content: "same text" }), 1_000_000 + i * 9_000).map((v) => v.code));
    }
    expect(seen).toContain("repeated_message");
  });

  it("detects excessive capitals only above the minimum length", () => {
    expect(codes(message({ content: "HELLO" }))).toEqual([]);
    expect(codes(message({ content: "THIS IS ALL CAPS" }))).toContain("caps");
  });

  it("detects mention spam per message and per window", () => {
    const six = ["1", "2", "3", "4", "5", "6"].map((n) => `<@10000000000000000${n}>`).join(" ");
    expect(codes(message({ content: six }))).toContain("mention_spam");
    const analyzer = new MessageAnalyzer(config);
    const seen: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      seen.push(
        ...analyzer
          .analyze(message({ content: "<@100000000000000001> <@100000000000000002> <@100000000000000003>" }), 1_000_000 + i * 1_000)
          .map((v) => v.code),
      );
    }
    expect(seen).toContain("mention_spam");
  });

  it("detects invites, scam phrases and banned words even when obfuscated", () => {
    expect(codes(message({ content: "join discord.gg/abcdef" }))).toContain("invite");
    expect(codes(message({ content: "FREE\u200B NITRO for everyone" }))).toContain("scam_phrase");
    const custom = new MessageAnalyzer({ ...config, bannedWords: ["badword"] });
    expect(custom.analyze(message({ content: "BadWord here" }), 0).map((v) => v.code)).toContain("banned_word");
  });

  it("detects suspicious links", () => {
    expect(codes(message({ content: "look at https://bit.ly/abc" }))).toContain("suspicious_link");
  });

  it("detects blocked attachment types", () => {
    expect(codes(message({ attachmentNames: ["photo.png", "installer.exe"] }))).toContain("blocked_attachment");
    expect(codes(message({ attachmentNames: ["photo.png"] }))).toEqual([]);
  });

  it("does nothing when disabled", () => {
    const analyzer = new MessageAnalyzer({ ...config, enabled: false });
    expect(analyzer.analyze(message({ content: "discord.gg/abc FREE NITRO" }), 0)).toEqual([]);
  });

  it("keeps state per author", () => {
    const analyzer = new MessageAnalyzer(config);
    for (let i = 0; i < 5; i += 1) analyzer.analyze(message({ authorId: "a", content: `x${i}` }), 1_000_000 + i);
    expect(analyzer.analyze(message({ authorId: "b", content: "hello" }), 1_000_005)).toEqual([]);
  });
});
