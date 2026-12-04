"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME, readCookie } from "@/lib/csrf";

export interface ActionButtonProps {
  label: string;
  url: string;
  method?: "POST" | "PATCH" | "PUT" | "DELETE";
  body?: unknown;
  confirm?: string;
  variant?: "default" | "danger";
  onSuccess?: (data: unknown) => void;
}

/**
 * Sends one mutation with the CSRF token and refreshes the server-rendered
 * page afterwards. Every mutation in the dashboard goes through this button,
 * so the token handling exists in exactly one place.
 */
export function ActionButton({
  label,
  url,
  method = "POST",
  body,
  confirm,
  variant = "default",
  onSuccess,
}: ActionButtonProps) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(): Promise<void> {
    if (confirm !== undefined && !window.confirm(confirm)) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(url, {
        method,
        headers: {
          "content-type": "application/json",
          [CSRF_HEADER_NAME]: readCookie(document.cookie, CSRF_COOKIE_NAME) ?? "",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data: unknown = await response.json().catch(() => ({}));
      if (!response.ok) {
        const message = (data as { error?: { message?: string } }).error?.message;
        throw new Error(message ?? `Request failed (${response.status})`);
      }
      onSuccess?.(data);
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  const classes =
    variant === "danger"
      ? "border-red-800 bg-red-950 text-red-200 hover:bg-red-900"
      : "border-slate-700 bg-slate-800 text-slate-100 hover:bg-slate-700";

  return (
    <span className="inline-flex flex-col items-start gap-1">
      <button
        type="button"
        onClick={() => void run()}
        disabled={busy}
        className={`rounded-lg border px-2.5 py-1 text-xs font-medium disabled:opacity-50 ${classes}`}
      >
        {busy ? "Working…" : label}
      </button>
      {error !== null && <span className="text-xs text-red-400">{error}</span>}
    </span>
  );
}
