"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

const CSRF_HEADER = "x-csrf-token";

async function post(url: string, csrf: string, body?: unknown): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", [CSRF_HEADER]: csrf },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export function OnboardingActions({
  csrf,
  channels,
  initialChannelId,
  disabled,
}: {
  csrf: string;
  channels: { id: string; name: string }[];
  initialChannelId: string | null;
  disabled: boolean;
}) {
  const router = useRouter();
  const [channelId, setChannelId] = useState(initialChannelId ?? channels[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
      router.refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Something went wrong");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      {error && <p className="rounded-lg border border-red-800 bg-red-950/40 p-3 text-sm text-red-200">{error}</p>}
      {notice && <p className="rounded-lg border border-emerald-800 bg-emerald-950/40 p-3 text-sm text-emerald-200">{notice}</p>}

      <div className="flex flex-wrap items-end gap-3">
        <label className="text-sm text-slate-300">
          Default notification channel
          <select
            value={channelId}
            onChange={(event) => setChannelId(event.target.value)}
            disabled={disabled || busy}
            className="mt-1 block min-w-56 rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 text-sm text-slate-200"
          >
            {channels.map((channel) => (
              <option key={channel.id} value={channel.id}>
                #{channel.name}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          disabled={disabled || busy || !channelId}
          onClick={() =>
            run(async () => {
              const response = await post("/api/onboarding/channel", csrf, {
                channelId,
                applyToUnconfigured: true,
              });
              if (!response.ok) throw new Error("Could not save the channel");
              setNotice("Saved. Categories without a destination now post there.");
            })
          }
          className="rounded-lg bg-sky-600 px-3 py-2 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-50"
        >
          Use this channel
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            run(async () => {
              const response = await post("/api/tenants/verify", csrf);
              if (!response.ok) throw new Error("Could not verify the bot");
              setNotice("Bot status refreshed.");
            })
          }
          className="rounded-lg border border-slate-700 px-3 py-2 text-sm text-slate-200 hover:bg-slate-800 disabled:opacity-50"
        >
          Verify bot & permissions
        </button>
      </div>

      <div className="flex flex-wrap gap-3">
        <a
          href="/setup"
          className="rounded-lg border border-slate-700 px-3 py-2 text-sm text-slate-200 hover:bg-slate-800"
        >
          Preview & create recommended channels
        </a>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            run(async () => {
              const response = await post("/api/onboarding/complete", csrf);
              if (!response.ok) throw new Error("Could not finish onboarding");
              const data = (await response.json()) as { tenant?: { onboardingCompletedAt?: string | null } | null };
              if (!data.tenant?.onboardingCompletedAt) throw new Error("Could not finish onboarding");
              setNotice("Onboarding complete.");
              router.push("/");
            })
          }
          className="rounded-lg bg-emerald-600 px-3 py-2 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
        >
          Finish setup
        </button>
      </div>
    </div>
  );
}
