"use client";

import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME, readCookie } from "./csrf";

export interface ApiError {
  message: string;
  status: number;
}

/**
 * Sends one authenticated mutation. The CSRF token is read from the cookie
 * the session issued and echoed in the header; the server compares it with
 * the token stored on the session.
 */
export async function apiRequest<T>(
  url: string,
  options: { method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; body?: unknown } = {},
): Promise<T> {
  const method = options.method ?? "POST";
  const response = await fetch(url, {
    method,
    headers: {
      "content-type": "application/json",
      [CSRF_HEADER_NAME]: readCookie(document.cookie, CSRF_COOKIE_NAME) ?? "",
    },
    body: method === "GET" || options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const data: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = (data as { error?: { message?: string } }).error?.message;
    const error: ApiError = { message: message ?? `Request failed (${response.status})`, status: response.status };
    throw error;
  }
  return data as T;
}

/** The message of a failed request, for display. */
export function errorMessage(cause: unknown): string {
  if (typeof cause === "object" && cause !== null && "message" in cause) {
    return String((cause as { message: unknown }).message);
  }
  return cause instanceof Error ? cause.message : "The request failed";
}
