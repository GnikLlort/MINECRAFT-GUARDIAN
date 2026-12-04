"use client";

import { useState } from "react";
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME, readCookie } from "@/lib/csrf";

export function LogoutButton() {
  const [busy, setBusy] = useState(false);

  async function logout(): Promise<void> {
    setBusy(true);
    await fetch("/api/auth/logout", {
      method: "POST",
      headers: { [CSRF_HEADER_NAME]: readCookie(document.cookie, CSRF_COOKIE_NAME) ?? "" },
    }).catch(() => undefined);
    window.location.assign("/login");
  }

  return (
    <button
      type="button"
      onClick={() => void logout()}
      disabled={busy}
      className="rounded-lg border border-slate-700 px-3 py-1.5 text-sm text-slate-300 hover:bg-slate-800 disabled:opacity-50"
    >
      Sign out
    </button>
  );
}
