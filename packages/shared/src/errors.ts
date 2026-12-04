export type ErrorCode =
  | "VALIDATION"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "RATE_LIMITED"
  | "EXTERNAL_SERVICE"
  | "UNAVAILABLE"
  | "CONFIGURATION"
  | "INTERNAL";

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  VALIDATION: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  EXTERNAL_SERVICE: 502,
  UNAVAILABLE: 503,
  CONFIGURATION: 500,
  INTERNAL: 500,
};

export interface AppErrorOptions {
  statusCode?: number;
  /** Extra context. Only exposed to clients when the error is `expose`d. */
  details?: unknown;
  cause?: unknown;
  /** Whether `message`/`details` are safe to return to an API client. */
  expose?: boolean;
}

/** Base class for every error the application raises deliberately. */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly statusCode: number;
  readonly details: unknown;
  readonly expose: boolean;

  constructor(code: ErrorCode, message: string, options: AppErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "AppError";
    this.code = code;
    this.statusCode = options.statusCode ?? STATUS_BY_CODE[code];
    this.details = options.details;
    this.expose = options.expose ?? (code !== "INTERNAL" && code !== "CONFIGURATION");
  }

  static is(value: unknown): value is AppError {
    return value instanceof AppError;
  }

  /** Normalises any thrown value into an AppError. */
  static from(value: unknown): AppError {
    if (value instanceof AppError) return value;
    if (value instanceof Error) {
      return new AppError("INTERNAL", value.message, { cause: value, expose: false });
    }
    return new AppError("INTERNAL", "Unknown error", { cause: value, expose: false });
  }
}

export class ValidationError extends AppError {
  constructor(message = "Validation failed", details?: unknown) {
    super("VALIDATION", message, { details, expose: true });
    this.name = "ValidationError";
  }
}
export class UnauthorizedError extends AppError {
  constructor(message = "Authentication required") {
    super("UNAUTHORIZED", message);
    this.name = "UnauthorizedError";
  }
}
export class ForbiddenError extends AppError {
  constructor(message = "You do not have permission to perform this action") {
    super("FORBIDDEN", message);
    this.name = "ForbiddenError";
  }
}
export class NotFoundError extends AppError {
  constructor(message = "Resource not found") {
    super("NOT_FOUND", message);
    this.name = "NotFoundError";
  }
}
export class ConflictError extends AppError {
  constructor(message = "Resource already exists", details?: unknown) {
    super("CONFLICT", message, { details });
    this.name = "ConflictError";
  }
}
export class RateLimitError extends AppError {
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds: number, message = "Too many requests") {
    super("RATE_LIMITED", message, { details: { retryAfterSeconds } });
    this.name = "RateLimitError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
export class ExternalServiceError extends AppError {
  constructor(message = "Upstream service failed", options: { cause?: unknown; details?: unknown } = {}) {
    super("EXTERNAL_SERVICE", message, { ...options, expose: false });
    this.name = "ExternalServiceError";
  }
}
export class UnavailableError extends AppError {
  constructor(message = "Service temporarily unavailable", details?: unknown) {
    super("UNAVAILABLE", message, { details, expose: true });
    this.name = "UnavailableError";
  }
}
export class ConfigurationError extends AppError {
  constructor(message: string, details?: unknown) {
    super("CONFIGURATION", message, { details, expose: false });
    this.name = "ConfigurationError";
  }
}

export interface PublicErrorBody {
  error: { code: ErrorCode; message: string; details?: unknown };
}

/**
 * Converts any error into a response body that is safe to send to a browser.
 * Internal messages are replaced with a generic message.
 */
export function toPublicError(value: unknown, requestId?: string): { status: number; body: PublicErrorBody } {
  const error = AppError.from(value);
  const body: PublicErrorBody = {
    error: {
      code: error.code,
      message: error.expose ? error.message : "An unexpected error occurred",
    },
  };
  if (error.expose && error.details !== undefined) body.error.details = error.details;
  if (requestId && !error.expose) body.error.details = { requestId };
  return { status: error.statusCode, body };
}
