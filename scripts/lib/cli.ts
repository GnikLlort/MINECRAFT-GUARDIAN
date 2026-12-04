import { loadBaseConfig, loadDotEnv, type BaseConfig, type EnvSource } from "@guardian/config";
import { createDatabase, type DatabaseHandle } from "@guardian/database";
import { createLogger, type Logger } from "@guardian/shared";

export interface CommandOptions<C extends BaseConfig = BaseConfig> {
  /** Environment to read the configuration from. Defaults to `process.env` after loading `.env`. */
  env?: EnvSource;
  /** Receives every output line. Defaults to stdout. */
  write?: (line: string) => void;
  logger?: Logger;
  /** Loads the application-specific configuration. Defaults to the base schema. */
  loadConfig?: (env: EnvSource) => C;
}

export interface CommandResult {
  exitCode: number;
  lines: string[];
}

/** Collects output lines and echoes them to the writer. */
export function createWriter(write: (line: string) => void = (line) => process.stdout.write(`${line}\n`)): {
  line: (text?: string) => void;
  lines: string[];
} {
  const lines: string[] = [];
  return {
    lines,
    line(text = "") {
      lines.push(text);
      write(text);
    },
  };
}

/**
 * Loads the configuration, opens a short-lived database handle and always
 * closes it. Used by every console script.
 */
export async function withConsoleDatabase<T, C extends BaseConfig = BaseConfig>(
  applicationName: string,
  options: CommandOptions<C>,
  run: (handle: DatabaseHandle, config: C, logger: Logger) => Promise<T>,
): Promise<T> {
  if (!options.env) loadDotEnv();
  const env = options.env ?? process.env;
  const config = options.loadConfig ? options.loadConfig(env) : (loadBaseConfig(env) as C);
  const logger = options.logger ?? createLogger({ service: applicationName, level: config.logLevel });
  const handle = createDatabase({ connectionString: config.databaseUrl, max: 2, applicationName });
  try {
    return await run(handle, config, logger);
  } finally {
    await handle.close();
  }
}

/** True when the module is the process entry point. */
export function isMain(moduleUrl: string, argv: string[] = process.argv): boolean {
  const entry = argv[1];
  if (!entry) return false;
  try {
    return new URL(moduleUrl).pathname === new URL(`file://${entry.startsWith("/") ? entry : `/${entry}`}`).pathname;
  } catch {
    return false;
  }
}

/** Turns an unknown error into a single-line message for the console. */
export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
