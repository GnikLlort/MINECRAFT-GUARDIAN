import { join } from "node:path";
import type { NextConfig } from "next";

/**
 * The `@guardian/*` packages ship TypeScript source, so Next.js compiles them
 * together with the app. `pg` and `pino` stay external: they are native or
 * worker-thread based and must not be bundled.
 */
const nextConfig: NextConfig = {
  output: "standalone",
  outputFileTracingRoot: join(import.meta.dirname, "../../"),
  transpilePackages: [
    "@guardian/shared",
    "@guardian/config",
    "@guardian/database",
    "@guardian/discord",
    "@guardian/permissions",
    "@guardian/security",
    "@guardian/moderation",
    "@guardian/minecraft",
    "@guardian/community",
    "@guardian/notifications",
    "@guardian/analytics",
    "@guardian/backup",
  ],
  // `discord.js` is only used for its REST client; it stays external so its
  // optional native compression module is resolved by Node at run time, as
  // it is in the bot.
  serverExternalPackages: ["pg", "pino", "discord.js"],
  experimental: {
    // The workspace packages and the server modules use the TypeScript
    // convention of importing `./file.js`, which resolves to `./file.ts`.
    // Turbopack does not apply this mapping, so the dashboard is built with
    // webpack (`next build --webpack`, `next dev --webpack`).
    extensionAlias: {
      ".js": [".ts", ".tsx", ".js"],
      ".mjs": [".mts", ".mjs"],
      ".cjs": [".cts", ".cjs"],
    },
  },
  reactStrictMode: true,
  poweredByHeader: false,
};

export default nextConfig;
