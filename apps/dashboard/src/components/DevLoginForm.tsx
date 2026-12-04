"use client";

import { useState, type FormEvent } from "react";

/** Development-only sign-in; the server refuses it unless AUTH_DEV_BYPASS is set. */
export function DevLoginForm() {
  const [discordId, setDiscordId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/auth/dev-login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ discordId: discordId.trim() }),
      });
      const data: unknown = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error((data as { error?: { message?: string } }).error?.message ?? "Sign-in failed");
      }
      window.location.assign((data as { redirectPath?: string }).redirectPath ?? "/");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Sign-in failed");
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(event) => void submit(event)} className="mt-6 border-t border-slate-800 pt-4">
      <p className="mb-2 text-xs tracking-wide text-amber-400 uppercase">Development bypass</p>
      <label className="block text-sm text-slate-300" htmlFor="discordId">
        Discord ID
      </label>
      <div className="mt-1 flex gap-2">
        <input
          id="discordId"
          value={discordId}
          onChange={(event) => setDiscordId(event.target.value)}
          placeholder="123456789012345678"
          className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm text-slate-100"
        />
        <button
          type="submit"
          disabled={busy}
          className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-sm text-slate-100 hover:bg-slate-700 disabled:opacity-50"
        >
          Sign in
        </button>
      </div>
      {error !== null && <p className="mt-2 text-xs text-red-400">{error}</p>}
    </form>
  );
}
