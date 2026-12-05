import { promises as dns } from "node:dns";
import { BlockList, isIP } from "node:net";
import { domainToASCII } from "node:url";
import { PingError } from "./types.js";

// Deny special-use IPv4 ranges, including documentation, benchmarking, CGNAT,
// multicast and reserved space. Never rely on the textual form of an address.
const blockedV4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  blockedV4.addSubnet(network, prefix, "ipv4");

// Only ordinary global unicast IPv6 is accepted. This also excludes IPv4-mapped
// addresses, NAT64, loopback, ULA, link-local and multicast. Exclude special
// IETF assignments, documentation and 6to4 within global unicast as well.
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const blockedV6 = new BlockList();
for (const [network, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  blockedV6.addSubnet(network, prefix, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  if (address.includes("%")) return false;
  const family = isIP(address);
  if (family === 4) return !blockedV4.check(address, "ipv4");
  if (family === 6) return globalV6.check(address, "ipv6") && !blockedV6.check(address, "ipv6");
  return false;
}

/** Normalise and validate a single hostname or IP literal, never a URL. */
export function validateHost(input: string): string {
  if (typeof input !== "string" || input !== input.trim() || input.includes("%")) {
    throw new PingError("dns", "Invalid Minecraft server address");
  }
  const literal = input.startsWith("[") && input.endsWith("]") ? input.slice(1, -1) : input;
  if (isIP(literal)) {
    if (!isPublicAddress(literal)) throw new PingError("dns", "Minecraft server address is not permitted");
    return literal;
  }
  if (/[\/\\?#@:]/.test(input)) throw new PingError("dns", "Invalid Minecraft server address");
  const host = domainToASCII(input.replace(/\.$/, "")).toLowerCase();
  if (
    !host ||
    host.length > 253 ||
    !host.includes(".") ||
    host.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  )
    throw new PingError("dns", "Invalid Minecraft server address");
  return host;
}

export function validatePort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new PingError("dns", "Invalid Minecraft server port");
  }
}

/** Bound DNS waits. Resolver failures are never allowed to produce a connection. */
export async function withDnsTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new PingError("dns", "Minecraft server DNS lookup timed out")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Resolve immediately before connecting and reject mixed public/private answers. */
export async function resolvePublicAddress(host: string, timeoutMs: number): Promise<string> {
  const normalized = validateHost(host);
  if (isIP(normalized)) return normalized;
  let answers: { address: string; family: number }[];
  try {
    // Absolute name prevents the OS resolver's DNS search suffixes from
    // turning an otherwise public-looking name into an internal hostname.
    answers = await withDnsTimeout(dns.lookup(`${normalized}.`, { all: true, verbatim: true }), timeoutMs);
  } catch {
    throw new PingError("dns", "Minecraft server address could not be resolved");
  }
  if (
    !Array.isArray(answers) ||
    answers.length === 0 ||
    answers.length > 64 ||
    answers.some((answer) => !isPublicAddress(answer.address))
  ) {
    throw new PingError("dns", "Minecraft server address is not permitted");
  }
  return answers[0]!.address;
}
