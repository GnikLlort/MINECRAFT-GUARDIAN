"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type State = "loading" | "missing" | "identity" | "captcha" | "completed" | "expired" | "closed" | "error";

interface SessionResponse {
  state: string;
  expiresAt?: string;
  attemptsLeft?: number;
  cdata?: string;
  action?: string;
}

interface TurnstileApi {
  render: (
    element: HTMLElement,
    options: {
      sitekey: string;
      action?: string;
      cData?: string;
      callback: (token: string) => void;
      "error-callback": () => void;
      "expired-callback": () => void;
      theme?: "dark" | "light" | "auto";
    },
  ) => string;
  reset: (widgetId?: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const TURNSTILE_SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

const MESSAGES: Record<string, string> = {
  invalid_link: "This verification link is not valid. Use the most recent link from your direct messages.",
  invalid_state: "That sign-in attempt expired. Start again from your verification link.",
  identity_mismatch: "You signed in with a different Discord account than the one that joined the server.",
  expired: "This verification link has expired. Ask a moderator for a new one.",
  closed: "This verification link has already been used.",
  identity_required: "Confirm your Discord account before solving the CAPTCHA.",
  too_many_attempts: "Too many attempts. Ask a moderator for a new link.",
  replayed: "That CAPTCHA was already used. Solve the new one.",
};

function loadTurnstile(): Promise<TurnstileApi> {
  return new Promise((resolve, reject) => {
    if (window.turnstile) {
      resolve(window.turnstile);
      return;
    }
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${TURNSTILE_SCRIPT}"]`);
    const script = existing ?? document.createElement("script");
    script.src = TURNSTILE_SCRIPT;
    script.async = true;
    script.onload = () =>
      window.turnstile ? resolve(window.turnstile) : reject(new Error("Turnstile did not load"));
    script.onerror = () => reject(new Error("Turnstile could not be loaded"));
    if (!existing) document.head.appendChild(script);
  });
}

export function VerifyFlow({ siteKey, initialError }: { siteKey: string; initialError?: string }) {
  const [state, setState] = useState<State>("loading");
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [message, setMessage] = useState<string | null>(
    initialError ? (MESSAGES[initialError] ?? "Verification failed.") : null,
  );
  const [busy, setBusy] = useState(false);
  const widget = useRef<HTMLDivElement | null>(null);
  const widgetId = useRef<string | null>(null);

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const response = await fetch("/api/verify/session", { cache: "no-store" });
      const data = (await response.json()) as SessionResponse;
      setSession(data);
      setState(data.state as State);
    } catch {
      setState("error");
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const renderWidget = useCallback(async (): Promise<void> => {
    if (!widget.current || !session?.cdata) return;
    try {
      const api = await loadTurnstile();
      if (widgetId.current !== null || !widget.current) return;
      widgetId.current = api.render(widget.current, {
        sitekey: siteKey,
        action: session.action,
        cData: session.cdata,
        theme: "dark",
        callback: (token) => void submitCaptcha(token),
        "error-callback": () => setMessage("The CAPTCHA could not be loaded. Reload the page to try again."),
        "expired-callback": () => {
          setMessage("The CAPTCHA expired. Solve it again.");
          if (widgetId.current !== null) api.reset(widgetId.current);
        },
      });
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : "The CAPTCHA could not be loaded.");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.cdata, session?.action, siteKey]);

  useEffect(() => {
    if (state === "captcha") void renderWidget();
  }, [state, renderWidget]);

  async function startIdentity(): Promise<void> {
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch("/api/verify/start", { method: "POST" });
      const data: unknown = await response.json().catch(() => ({}));
      if (!response.ok)
        throw new Error(
          (data as { error?: { message?: string } }).error?.message ?? "Could not start verification",
        );
      window.location.assign((data as { authorizationUrl: string }).authorizationUrl);
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : "Could not start verification");
      setBusy(false);
    }
  }

  async function submitCaptcha(turnstileToken: string): Promise<void> {
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch("/api/verify/captcha", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ turnstileToken }),
      });
      const data = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        code?: string;
        status?: string;
        reason?: string;
      };
      if (!data.ok) {
        setMessage(MESSAGES[data.code ?? ""] ?? "The CAPTCHA was rejected. Try again.");
        if (widgetId.current !== null) window.turnstile?.reset(widgetId.current);
        await refresh();
        return;
      }
      setState("completed");
      setSession({ state: "completed" });
      setMessage(
        data.status === "verified"
          ? "You are verified. Welcome!"
          : data.status === "quarantined"
            ? "Your account was placed in quarantine for a staff review."
            : "Thanks. A staff member will review your account.",
      );
    } catch {
      setMessage("The request failed. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-md rounded-2xl border border-slate-800 bg-slate-900/70 p-6">
      <h1 className="text-lg font-semibold text-slate-100">Server verification</h1>
      {state === "loading" && <p className="mt-3 text-sm text-slate-400">Loading…</p>}

      {state === "missing" && (
        <p className="mt-3 text-sm text-slate-300">
          Open the verification link from the direct message the bot sent you.
        </p>
      )}

      {state === "identity" && (
        <>
          <p className="mt-3 text-sm text-slate-300">
            Step 1 of 2: confirm that you own the Discord account that joined the server.
          </p>
          <button
            type="button"
            onClick={() => void startIdentity()}
            disabled={busy}
            className="mt-4 w-full rounded-lg bg-sky-600 px-4 py-2 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-50"
          >
            {busy ? "Redirecting…" : "Continue with Discord"}
          </button>
        </>
      )}

      {state === "captcha" && (
        <>
          <p className="mt-3 text-sm text-slate-300">Step 2 of 2: solve the CAPTCHA to finish.</p>
          {session?.attemptsLeft !== undefined && (
            <p className="mt-1 text-xs text-slate-500">
              {session.attemptsLeft} attempt(s) left on this link.
            </p>
          )}
          <div ref={widget} className="mt-4 min-h-16" />
        </>
      )}

      {state === "completed" && (
        <p className="mt-3 text-sm text-emerald-300">{message ?? "You are verified."}</p>
      )}
      {state === "expired" && <p className="mt-3 text-sm text-amber-300">{MESSAGES.expired}</p>}
      {state === "closed" && <p className="mt-3 text-sm text-amber-300">{MESSAGES.closed}</p>}
      {state === "error" && (
        <p className="mt-3 text-sm text-red-300">Something went wrong. Reload the page to try again.</p>
      )}

      {message !== null && state !== "completed" && state !== "expired" && state !== "closed" && (
        <p className="mt-3 text-sm text-amber-300">{message}</p>
      )}
    </div>
  );
}
