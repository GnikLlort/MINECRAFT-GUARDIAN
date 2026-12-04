import { createHash } from "node:crypto";
import type { LinkPolicy, SpamConfig } from "./config.js";

export type SpamViolationCode =
  | "flood"
  | "repeated_message"
  | "caps"
  | "mention_spam"
  | "invite"
  | "suspicious_link"
  | "banned_word"
  | "scam_phrase"
  | "blocked_attachment";

export interface SpamViolation {
  code: SpamViolationCode;
  label: string;
  detail: string;
}

export interface MessageInput {
  authorId: string;
  channelId: string;
  content: string;
  attachmentNames: string[];
}

const ZERO_WIDTH = /[\u200B-\u200D\uFEFF\u2060]/g;
const URL_REGEX = /\bhttps?:\/\/[^\s<>"']+/gi;
const BARE_DOMAIN_REGEX =
  /\b(?:[a-z0-9-]+\.)+(?:com|net|org|gg|io|xyz|top|ru|co|me|ly|tk|ml|cf|gq|info|biz|online|site|store|shop|click|link|dev|app|cloud|icu|cyou|sbs)\b(?:\/[^\s<>"']*)?/gi;
const INVITE_REGEX =
  /(?:discord\.(?:gg|io|me|li)|discordapp\.com\/invite|discord\.com\/invite|dsc\.gg|invite\.gg)\/([a-z0-9-]{2,32})/gi;
const MENTION_REGEX = /<@[!&]?\d{17,20}>|@everyone|@here/g;

const URL_SHORTENERS = new Set([
  "bit.ly", "tinyurl.com", "t.co", "is.gd", "cutt.ly", "rb.gy", "ow.ly", "rebrand.ly", "shorturl.at", "tiny.cc",
  "v.gd", "qr.ae", "s.id", "t.ly", "u.to", "short.io", "discord.gift",
]);
const TRUSTED_DISCORD_HOSTS = new Set(["discord.com", "discord.gg", "discordapp.com", "cdn.discordapp.com", "media.discordapp.net"]);
const IPV4_HOST = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const IPV6_HOST = /^\[[0-9a-f:]+\]$/i;

/** Lower-cases, removes zero-width characters and collapses whitespace. */
export function normaliseText(input: string): string {
  return input.replace(ZERO_WIDTH, "").toLowerCase().replace(/\s+/g, " ").trim();
}

function hostOf(url: string): string | null {
  try {
    const withProtocol = /^https?:\/\//i.test(url) ? url : `https://${url}`;
    return new URL(withProtocol).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
}

export function extractUrls(content: string): string[] {
  const cleaned = content.replace(ZERO_WIDTH, "");
  const matches = new Set<string>();
  for (const match of cleaned.matchAll(URL_REGEX)) matches.add(match[0]);
  for (const match of cleaned.matchAll(BARE_DOMAIN_REGEX)) {
    // Bare domains already covered by a full URL are skipped.
    if (![...matches].some((url) => url.includes(match[0]))) matches.add(match[0]);
  }
  return [...matches];
}

export function extractInvites(content: string): string[] {
  const cleaned = content.replace(ZERO_WIDTH, "");
  return [...cleaned.matchAll(INVITE_REGEX)].map((match) => match[0]);
}

export function countMentions(content: string): number {
  return (content.replace(ZERO_WIDTH, "").match(MENTION_REGEX) ?? []).length;
}

export function isSuspiciousUrl(url: string, policy: LinkPolicy): { suspicious: boolean; reason: string | null } {
  const host = hostOf(url);
  if (!host) return { suspicious: true, reason: "unparseable URL" };

  if (policy.mode === "allowlist") {
    const allowed = policy.domains.some((domain) => host === domain.toLowerCase() || host.endsWith(`.${domain.toLowerCase()}`));
    return allowed ? { suspicious: false, reason: null } : { suspicious: true, reason: "domain is not on the allowlist" };
  }

  const blocked = policy.domains.some((domain) => host === domain.toLowerCase() || host.endsWith(`.${domain.toLowerCase()}`));
  if (blocked) return { suspicious: true, reason: "domain is on the blocklist" };
  if (policy.mode === "off" || !policy.useBuiltInHeuristics) return { suspicious: false, reason: null };

  if (IPV4_HOST.test(host) || IPV6_HOST.test(host)) return { suspicious: true, reason: "host is an IP address" };
  if (host.includes("xn--")) return { suspicious: true, reason: "punycode host" };
  if (URL_SHORTENERS.has(host)) return { suspicious: true, reason: "link shortener or gift domain" };
  if (host.includes("discord") && !TRUSTED_DISCORD_HOSTS.has(host)) {
    return { suspicious: true, reason: "look-alike Discord domain" };
  }
  if (host.includes("steamcommunity") && host !== "steamcommunity.com") {
    return { suspicious: true, reason: "look-alike Steam domain" };
  }
  if (host.split(".").length > 5) return { suspicious: true, reason: "excessive subdomain depth" };
  return { suspicious: false, reason: null };
}

interface AuthorState {
  messages: { at: number; hash: string }[];
  mentions: { at: number; count: number }[];
}

function hashContent(content: string): string {
  return createHash("sha1").update(normaliseText(content)).digest("hex");
}

/**
 * Stateful message analyser for one bot process.
 *
 * Content-based checks only run when the bot can read message content (the
 * `MessageContent` privileged intent). Without it the caller must not invoke
 * `analyze` with content it cannot see.
 */
export class MessageAnalyzer {
  private readonly state = new Map<string, AuthorState>();
  private operations = 0;

  constructor(private config: SpamConfig) {}

  updateConfig(config: SpamConfig): void {
    this.config = config;
  }

  analyze(input: MessageInput, now = Date.now()): SpamViolation[] {
    if (!this.config.enabled) return [];
    const violations: SpamViolation[] = [];
    const state = this.state.get(input.authorId) ?? { messages: [], mentions: [] };
    this.state.set(input.authorId, state);

    // --- stateful checks -------------------------------------------------
    // History is kept for the longest window any check needs; each check then
    // counts only the events inside its own window.
    const retentionMs =
      Math.max(this.config.flood.windowSeconds, this.config.duplicates.windowSeconds, this.config.mentions.windowSeconds) * 1000;
    state.messages.push({ at: now, hash: hashContent(input.content) });
    state.messages = state.messages.filter((message) => message.at > now - retentionMs);

    const floodStart = now - this.config.flood.windowSeconds * 1000;
    const floodCount = state.messages.filter((message) => message.at > floodStart).length;
    if (floodCount >= this.config.flood.maxMessages) {
      violations.push({
        code: "flood",
        label: "Message flood",
        detail: `${floodCount} messages in ${this.config.flood.windowSeconds}s`,
      });
    }

    const duplicateStart = now - this.config.duplicates.windowSeconds * 1000;
    const hash = hashContent(input.content);
    const repeats = state.messages.filter((message) => message.at > duplicateStart && message.hash === hash).length;
    if (repeats >= this.config.duplicates.maxRepeats) {
      violations.push({
        code: "repeated_message",
        label: "Repeated message",
        detail: `${repeats} identical messages in ${this.config.duplicates.windowSeconds}s`,
      });
    }

    const mentions = countMentions(input.content);
    state.mentions.push({ at: now, count: mentions });
    const mentionStart = now - this.config.mentions.windowSeconds * 1000;
    state.mentions = state.mentions.filter((entry) => entry.at > mentionStart);
    const windowMentions = state.mentions.reduce((sum, entry) => sum + entry.count, 0);
    if (mentions > this.config.mentions.maxPerMessage) {
      violations.push({
        code: "mention_spam",
        label: "Mention spam",
        detail: `${mentions} mentions in one message (limit ${this.config.mentions.maxPerMessage})`,
      });
    } else if (windowMentions > this.config.mentions.maxPerWindow) {
      violations.push({
        code: "mention_spam",
        label: "Mention spam",
        detail: `${windowMentions} mentions in ${this.config.mentions.windowSeconds}s (limit ${this.config.mentions.maxPerWindow})`,
      });
    }

    if (++this.operations % 1000 === 0) this.sweep(now);

    // --- stateless checks ------------------------------------------------
    const normalised = normaliseText(input.content);

    if (this.config.blockInvites) {
      const invites = extractInvites(input.content);
      if (invites.length > 0) {
        violations.push({ code: "invite", label: "Discord invite", detail: invites[0]?.slice(0, 80) ?? "invite link" });
      }
    }

    for (const url of extractUrls(input.content)) {
      const verdict = isSuspiciousUrl(url, this.config.links);
      if (verdict.suspicious) {
        violations.push({
          code: "suspicious_link",
          label: "Suspicious link",
          detail: `${hostOf(url) ?? "unknown host"}: ${verdict.reason}`,
        });
        break;
      }
    }

    for (const word of this.config.bannedWords) {
      const needle = normaliseText(word);
      if (needle.length > 0 && normalised.includes(needle)) {
        violations.push({ code: "banned_word", label: "Banned word", detail: "matches a configured banned word" });
        break;
      }
    }

    for (const phrase of this.config.scamPhrases) {
      const needle = normaliseText(phrase);
      if (needle.length > 0 && normalised.includes(needle)) {
        violations.push({ code: "scam_phrase", label: "Scam phrase", detail: `matches "${needle.slice(0, 40)}"` });
        break;
      }
    }

    const letters = input.content.replace(/[^a-zA-Z]/g, "");
    if (letters.length >= this.config.caps.minLength) {
      const upper = letters.replace(/[^A-Z]/g, "").length;
      if (upper / letters.length >= this.config.caps.ratio) {
        violations.push({
          code: "caps",
          label: "Excessive capitals",
          detail: `${Math.round((upper / letters.length) * 100)}% uppercase`,
        });
      }
    }

    for (const name of input.attachmentNames) {
      const extension = name.includes(".") ? (name.split(".").pop() ?? "").toLowerCase() : "";
      if (extension && this.config.blockedAttachmentExtensions.includes(extension)) {
        violations.push({ code: "blocked_attachment", label: "Blocked attachment type", detail: `.${extension}` });
        break;
      }
    }

    return violations;
  }

  reset(): void {
    this.state.clear();
  }

  private sweep(now: number): void {
    const cutoff = now - Math.max(this.config.flood.windowSeconds, this.config.duplicates.windowSeconds, this.config.mentions.windowSeconds) * 1000;
    for (const [authorId, state] of this.state) {
      if (state.messages.every((message) => message.at < cutoff)) this.state.delete(authorId);
    }
  }
}
