"use client";

import { useState } from "react";

export function TenantPrivacyActions({ csrf }: { csrf: string }) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  return (
    <div className="space-y-3">
      {notice && <p className="text-sm text-emerald-300">{notice}</p>}
      {error && <p className="text-sm text-red-300">{error}</p>}
      <div className="flex flex-wrap gap-3">
        <a
          href="/api/tenants/export"
          className="rounded-lg border border-slate-700 px-3 py-2 text-sm text-slate-200 hover:bg-slate-800"
        >
          Download my server data (JSON)
        </a>
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            if (!window.confirm("Ask the platform owner to delete this server's Guardian data?")) return;
            setBusy(true);
            setError(null);
            try {
              const response = await fetch("/api/tenants/delete-request", {
                method: "POST",
                headers: { "content-type": "application/json", "x-csrf-token": csrf },
                body: "{}",
              });
              if (!response.ok) throw new Error("The request could not be recorded");
              setNotice("Deletion requested. The platform owner will confirm it with you.");
            } catch (caught) {
              setError(caught instanceof Error ? caught.message : "The request could not be recorded");
            } finally {
              setBusy(false);
            }
          }}
          className="rounded-lg border border-red-800 px-3 py-2 text-sm text-red-200 hover:bg-red-950/40 disabled:opacity-50"
        >
          Request data deletion
        </button>
      </div>
      <p className="text-xs text-slate-500">
        Exports exclude bot tokens, integration secrets and other servers&apos; data. Deletion is not immediate:
        it is confirmed by the platform owner, who runs the purge so backups and audit obligations are handled.
      </p>
    </div>
  );
}
