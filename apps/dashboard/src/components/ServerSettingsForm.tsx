"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { apiRequest, errorMessage } from "@/lib/api";

export interface ServerSettings {
  id: string;
  name: string;
  edition: "java" | "bedrock";
  address: string;
  port: number;
  transport: "auto" | "tcp" | "raknet" | "nethernet";
  enabled: boolean;
  pollingIntervalSeconds: number;
  timeoutMs: number;
  failuresBeforeOffline: number;
  successesBeforeOnline: number;
  notificationChannelId: string | null;
  notifyOnOffline: boolean;
  notifyOnRecovery: boolean;
  offlineChannelId: string | null;
  recoveryChannelId: string | null;
  errorChannelId: string | null;
  maintenanceChannelId: string | null;
  notifyOnError: boolean;
  notifyOnMaintenance: boolean;
  notifyOnStatusUpdate: boolean;
}

export interface ChannelChoice {
  id: string;
  label: string;
}

const inputClass = "rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-sm text-slate-100";
const buttonClass =
  "rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-sm font-medium text-slate-100 hover:bg-slate-700 disabled:opacity-50";

type ChannelField =
  | "notificationChannelId"
  | "offlineChannelId"
  | "recoveryChannelId"
  | "errorChannelId"
  | "maintenanceChannelId";

type ToggleField = "notifyOnOffline" | "notifyOnRecovery" | "notifyOnError" | "notifyOnMaintenance" | "notifyOnStatusUpdate";

const EVENTS: { toggle: ToggleField; channel: ChannelField; label: string; hint: string }[] = [
  { toggle: "notifyOnOffline", channel: "offlineChannelId", label: "Server offline", hint: "Sent when the server is confirmed offline." },
  { toggle: "notifyOnRecovery", channel: "recoveryChannelId", label: "Server back online", hint: "Sent when an outage is resolved." },
  { toggle: "notifyOnError", channel: "errorChannelId", label: "Monitoring errors", hint: "The status could not be read; this is not an outage." },
  { toggle: "notifyOnMaintenance", channel: "maintenanceChannelId", label: "Maintenance", hint: "Scheduled, started and ended notices." },
  { toggle: "notifyOnStatusUpdate", channel: "offlineChannelId", label: "Daily status update", hint: "One summary a day; sent to the offline channel." },
];

export function ServerSettingsForm({ server, channels }: { server: ServerSettings; channels: ChannelChoice[] }) {
  const router = useRouter();
  const [form, setForm] = useState(server);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const [title, setTitle] = useState("");
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [suppress, setSuppress] = useState(true);

  function patch(change: Partial<ServerSettings>): void {
    setForm((current) => ({ ...current, ...change }));
  }

  function channelSelect(field: ChannelField, label: string): React.ReactNode {
    const value = form[field];
    const known = channels.some((channel) => channel.id === value);
    return (
      <label className="flex flex-col gap-1 text-xs text-slate-400">
        {label}
        <select
          className={inputClass}
          value={value ?? ""}
          onChange={(event) => patch({ [field]: event.target.value === "" ? null : event.target.value } as Partial<ServerSettings>)}
        >
          <option value="">No own channel</option>
          {value !== null && !known && <option value={value}>Unavailable channel ({value})</option>}
          {channels.map((channel) => (
            <option key={channel.id} value={channel.id}>
              {channel.label}
            </option>
          ))}
        </select>
      </label>
    );
  }

  async function save(): Promise<void> {
    setBusy(true);
    setMessage(null);
    try {
      await apiRequest(`/api/minecraft/servers/${server.id}`, {
        method: "PATCH",
        body: {
          name: form.name,
          edition: form.edition,
          address: form.address,
          port: Number(form.port),
          transport: form.transport,
          enabled: form.enabled,
          pollingIntervalSeconds: Number(form.pollingIntervalSeconds),
          timeoutMs: Number(form.timeoutMs),
          failuresBeforeOffline: Number(form.failuresBeforeOffline),
          successesBeforeOnline: Number(form.successesBeforeOnline),
          notificationChannelId: form.notificationChannelId,
          offlineChannelId: form.offlineChannelId,
          recoveryChannelId: form.recoveryChannelId,
          errorChannelId: form.errorChannelId,
          maintenanceChannelId: form.maintenanceChannelId,
          notifyOnOffline: form.notifyOnOffline,
          notifyOnRecovery: form.notifyOnRecovery,
          notifyOnError: form.notifyOnError,
          notifyOnMaintenance: form.notifyOnMaintenance,
          notifyOnStatusUpdate: form.notifyOnStatusUpdate,
        },
      });
      setMessage({ tone: "success", text: "Settings saved." });
      router.refresh();
    } catch (cause) {
      setMessage({ tone: "error", text: errorMessage(cause) });
    } finally {
      setBusy(false);
    }
  }

  async function schedule(): Promise<void> {
    setBusy(true);
    setMessage(null);
    try {
      await apiRequest(`/api/minecraft/servers/${server.id}/maintenance`, {
        body: {
          title,
          startsAt: new Date(startsAt).toISOString(),
          endsAt: new Date(endsAt).toISOString(),
          suppressNotifications: suppress,
        },
      });
      setTitle("");
      setStartsAt("");
      setEndsAt("");
      setMessage({ tone: "success", text: "Maintenance window scheduled." });
      router.refresh();
    } catch (cause) {
      setMessage({ tone: "error", text: errorMessage(cause) });
    } finally {
      setBusy(false);
    }
  }

  async function remove(): Promise<void> {
    if (!window.confirm(`Delete ${server.name}? Its check history and incidents are removed from the dashboard.`)) return;
    setBusy(true);
    setMessage(null);
    try {
      await apiRequest(`/api/minecraft/servers/${server.id}`, { method: "DELETE" });
      router.push("/minecraft");
    } catch (cause) {
      setMessage({ tone: "error", text: errorMessage(cause) });
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      {message !== null && (
        <p className={`rounded-xl border p-3 text-sm ${message.tone === "error" ? "border-red-800 bg-red-950/40 text-red-200" : "border-emerald-800 bg-emerald-950/40 text-emerald-200"}`}>
          {message.text}
        </p>
      )}

      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
        <h2 className="text-sm font-semibold tracking-wide text-slate-300 uppercase">Server</h2>
        {server.edition === "bedrock" && <p className="mt-2 text-sm text-amber-300">This legacy server is not monitored. Its configuration and history are preserved; only Java Edition is supported.</p>}
        <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="flex flex-col gap-1 text-xs text-slate-400">
            Name
            <input className={inputClass} value={form.name} onChange={(event) => patch({ name: event.target.value })} />
          </label>
          <label className="flex flex-col gap-1 text-xs text-slate-400">
            Address
            <input className={inputClass} value={form.address} onChange={(event) => patch({ address: event.target.value })} />
          </label>
          <label className="flex flex-col gap-1 text-xs text-slate-400">
            Port
            <input className={inputClass} type="number" min={1} max={65535} value={form.port} onChange={(event) => patch({ port: Number(event.target.value) })} />
          </label>
          <label className="flex flex-col gap-1 text-xs text-slate-400">
            Edition
            <select className={inputClass} value={form.edition} onChange={(event) => patch({ edition: event.target.value as ServerSettings["edition"] })}>
              <option value="java">Java</option>
              {server.edition === "bedrock" && <option value="bedrock" disabled>Unsupported legacy edition</option>}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-slate-400">
            Transport
            <select className={inputClass} value={form.transport} onChange={(event) => patch({ transport: event.target.value as ServerSettings["transport"] })}>
              <option value="auto">Automatic</option>
              <option value="tcp">TCP (Java)</option>
              {server.edition === "bedrock" && server.transport !== "auto" && server.transport !== "tcp" && <option value={server.transport} disabled>Unsupported legacy transport</option>}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-slate-400">
            Check every (seconds)
            <input className={inputClass} type="number" min={15} max={86400} value={form.pollingIntervalSeconds} onChange={(event) => patch({ pollingIntervalSeconds: Number(event.target.value) })} />
          </label>
          <label className="flex flex-col gap-1 text-xs text-slate-400">
            Timeout (ms)
            <input className={inputClass} type="number" min={500} max={30000} value={form.timeoutMs} onChange={(event) => patch({ timeoutMs: Number(event.target.value) })} />
          </label>
          <label className="flex flex-col gap-1 text-xs text-slate-400">
            Failures before offline
            <input className={inputClass} type="number" min={1} max={20} value={form.failuresBeforeOffline} onChange={(event) => patch({ failuresBeforeOffline: Number(event.target.value) })} />
          </label>
          <label className="flex flex-col gap-1 text-xs text-slate-400">
            Successes before online
            <input className={inputClass} type="number" min={1} max={20} value={form.successesBeforeOnline} onChange={(event) => patch({ successesBeforeOnline: Number(event.target.value) })} />
          </label>
          <label className="flex items-center gap-2 pt-5 text-sm text-slate-200">
            <input type="checkbox" checked={form.enabled} onChange={(event) => patch({ enabled: event.target.checked })} />
            Monitored
          </label>
        </div>
        <p className="mt-2 text-xs text-slate-500">
          Changing the address, port, edition or transport resets the status to unknown; the next check decides.
        </p>
      </div>

      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
        <h2 className="text-sm font-semibold tracking-wide text-slate-300 uppercase">Notifications</h2>
        <p className="mt-1 text-sm text-slate-400">
          An event without its own channel uses the server default; if that is empty too, the Minecraft category destination on the Notifications page is used.
        </p>
        <div className="mt-3 max-w-md">{channelSelect("notificationChannelId", "Server default channel")}</div>
        <div className="mt-3 divide-y divide-slate-800/60">
          {EVENTS.map((event) => (
            <div key={event.toggle} className="grid gap-2 py-3 lg:grid-cols-[minmax(0,2fr)_minmax(0,2fr)] lg:items-end">
              <div>
                <label className="flex items-center gap-2 text-sm font-medium text-slate-100">
                  <input
                    type="checkbox"
                    checked={form[event.toggle]}
                    onChange={(change) => patch({ [event.toggle]: change.target.checked } as Partial<ServerSettings>)}
                  />
                  {event.label}
                </label>
                <p className="text-xs text-slate-500">{event.hint}</p>
              </div>
              {event.toggle === "notifyOnStatusUpdate" ? (
                <p className="text-xs text-slate-500">Uses the channel chosen for “Server offline”.</p>
              ) : (
                channelSelect(event.channel, "Channel")
              )}
            </div>
          ))}
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" className={buttonClass} disabled={busy} onClick={() => void save()}>
            {busy ? "Working…" : "Save settings"}
          </button>
          <button
            type="button"
            className="rounded-lg border border-red-800 bg-red-950 px-3 py-1.5 text-sm font-medium text-red-200 hover:bg-red-900 disabled:opacity-50"
            disabled={busy}
            onClick={() => void remove()}
          >
            Delete server
          </button>
        </div>
      </div>

      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
        <h2 className="text-sm font-semibold tracking-wide text-slate-300 uppercase">Schedule maintenance</h2>
        <p className="mt-1 text-sm text-slate-400">
          A future window is announced now. While it runs, offline and recovery alerts are paused if the box is ticked.
        </p>
        <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="flex flex-col gap-1 text-xs text-slate-400">
            Title
            <input className={inputClass} value={title} placeholder="Plugin upgrade" onChange={(event) => setTitle(event.target.value)} />
          </label>
          <label className="flex flex-col gap-1 text-xs text-slate-400">
            Starts
            <input className={inputClass} type="datetime-local" value={startsAt} onChange={(event) => setStartsAt(event.target.value)} />
          </label>
          <label className="flex flex-col gap-1 text-xs text-slate-400">
            Ends
            <input className={inputClass} type="datetime-local" value={endsAt} onChange={(event) => setEndsAt(event.target.value)} />
          </label>
          <label className="flex items-center gap-2 pt-5 text-sm text-slate-200">
            <input type="checkbox" checked={suppress} onChange={(event) => setSuppress(event.target.checked)} />
            Pause outage alerts
          </label>
        </div>
        <div className="mt-3">
          <button
            type="button"
            className={buttonClass}
            disabled={busy || title.trim().length < 2 || startsAt === "" || endsAt === ""}
            onClick={() => void schedule()}
          >
            Schedule
          </button>
        </div>
      </div>
    </div>
  );
}
