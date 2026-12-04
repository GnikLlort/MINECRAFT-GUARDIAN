import pino, { type Logger } from "pino";

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

export interface LoggerOptions {
  /** Logical component name, e.g. "bot", "worker", "dashboard". */
  service: string;
  level?: LogLevel;
}

/**
 * Keys whose values must never reach the log stream. pino's redact syntax is
 * used so redaction happens before serialisation.
 */
const REDACT_PATHS = [
  "token",
  "accessToken",
  "access_token",
  "refreshToken",
  "refresh_token",
  "idToken",
  "sessionToken",
  "csrfToken",
  "turnstileToken",
  "captchaToken",
  "secret",
  "clientSecret",
  "client_secret",
  "password",
  "authorization",
  "cookie",
  "set-cookie",
  "apiKey",
  "api_key",
  "privateKey",
  "encryptionKey",
  "req.headers.authorization",
  "req.headers.cookie",
  "req.headers.set-cookie",
  "res.headers.set-cookie",
  "headers.authorization",
  "headers.cookie",
  "headers.set-cookie",
  "*.token",
  "*.accessToken",
  "*.access_token",
  "*.refreshToken",
  "*.refresh_token",
  "*.sessionToken",
  "*.csrfToken",
  "*.turnstileToken",
  "*.captchaToken",
  "*.secret",
  "*.clientSecret",
  "*.password",
  "*.authorization",
  "*.cookie",
  "*.apiKey",
  "*.privateKey",
  "*.*.token",
  "*.*.secret",
  "*.*.password",
  "*.*.authorization",
  "*.*.cookie",
];

const instances = new Map<string, Logger>();

/**
 * Returns a process-wide logger for a service. Loggers are cached so that
 * repeated calls do not create duplicate streams.
 */
export function createLogger(options: LoggerOptions): Logger {
  const level = options.level ?? (process.env.LOG_LEVEL as LogLevel | undefined) ?? "info";
  const cacheKey = `${options.service}:${level}`;
  const cached = instances.get(cacheKey);
  if (cached) return cached;

  const logger = pino({
    level,
    base: { service: options.service },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level: (label) => ({ level: label }),
    },
    redact: { paths: REDACT_PATHS, censor: "[REDACTED]" },
  });
  instances.set(cacheKey, logger);
  return logger;
}

export type { Logger };
