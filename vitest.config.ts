import { defineConfig } from "vitest/config";

const root = process.cwd();

/**
 * Workspace packages resolve through pnpm's root symlinks and their
 * package.json `exports` (which point at the TypeScript sources).
 *
 * One test-only substitution: `server-only` is a build-time guard that throws
 * outside a React Server Component environment; it is stubbed so that
 * dashboard route handlers can be exercised directly.
 */
const alias = {
  "server-only": `${root}/tests/helpers/server-only-stub.ts`,
};

export default defineConfig({
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: "unit",
          include: ["tests/unit/**/*.test.ts", "tests/minecraft/**/*.test.ts"],
          environment: "node",
          testTimeout: 20_000,
        },
      },
      {
        resolve: { alias },
        test: {
          name: "integration",
          include: [
            "tests/integration/**/*.test.ts",
            "tests/security/**/*.test.ts",
            "tests/community/**/*.test.ts",
          ],
          environment: "node",
          globalSetup: ["tests/helpers/global-setup.ts"],
          testTimeout: 60_000,
          hookTimeout: 180_000,
          // One PostgreSQL cluster is shared by the run; files run serially so
          // each file can own a database without fighting over resources.
          fileParallelism: false,
        },
      },
    ],
  },
});
