"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { apiRequest, errorMessage } from "@/lib/api";

export interface ChannelOption {
  id: string;
  name: string;
  parentName: string | null;
  visibility: "public" | "restricted";
  accessible: boolean;
  permissionsOk: boolean;
  missing: string[];
  error: string | null;
}

export interface RouteView {
  category: string;
  group: string;
  label: string;
  description: string;
  sensitive: boolean;
  active: boolean;
  configured: boolean;
  enabled: boolean;
  channelId: string | null;
  overrideCount: number;
}

export interface GroupView {
  id: string;
  label: string;
  description: string;
}

interface RowState {
  channelId: string | null;
  enabled: boolean;
  busy: boolean;
  message: { tone: "success" | "error"; text: string } | null;
}

function channelLabel(channel: ChannelOption): string {
  return channel.parentName ? `${channel.parentName} / #${channel.name}` : `#${channel.name}`;
}

/** Why a channel cannot be selected for this category, or null when it can. */
function blockedReason(channel: ChannelOption, sensitive: boolean): string | null {
  if (!channel.accessible) return channel.error ?? "the bot cannot access it";
  if (!channel.permissionsOk) return `missing ${channel.missing.join(", ")}`;
  if (sensitive && channel.visibility === "public") return "readable by every member";
  return null;
}

export function NotificationManager({
  routes,
  channels,
  groups,
  missingGuildPermissions,
}: {
  routes: RouteView[];
  channels: ChannelOption[];
  groups: GroupView[];
  missingGuildPermissions: string[];
}) {
  const router = useRouter();
  const [rows, setRows] = useState<Record<string, RowState>>(() =>
    Object.fromEntries(routes.map((route) => [route.category, { channelId: route.channelId, enabled: route.enabled, busy: false, message: null }])),
  );
  const [groupChannel, setGroupChannel] = useState<Record<string, string>>({});
  const [groupMessage, setGroupMessage] = useState<Record<string, { tone: "success" | "error"; text: string }>>({});
  const byId = new Map(channels.map((channel) => [channel.id, channel]));

  function patch(category: string, change: Partial<RowState>): void {
    setRows((current) => ({ ...current, [category]: { ...current[category]!, ...change } }));
  }

  async function save(category: string, next: { channelId: string | null; enabled: boolean }, text: string): Promise<void> {
    patch(category, { ...next, busy: true, message: null });
    try {
      await apiRequest(`/api/notifications/routes/${encodeURIComponent(category)}`, { method: "PUT", body: next });
      patch(category, { busy: false, message: { tone: "success", text } });
      router.refresh();
    } catch (cause) {
      // Keep the saved value on screen so the owner can see what was rejected.
      const saved = routes.find((route) => route.category === category);
      patch(category, {
        channelId: saved?.channelId ?? null,
        enabled: saved?.enabled ?? true,
        busy: false,
        message: { tone: "error", text: errorMessage(cause) },
      });
    }
  }

  async function test(category: string): Promise<void> {
    patch(category, { busy: true, message: null });
    try {
      const result = await apiRequest<{ message: string }>(`/api/notifications/routes/${encodeURIComponent(category)}/test`);
      patch(category, { busy: false, message: { tone: "success", text: result.message } });
      router.refresh();
    } catch (cause) {
      patch(category, { busy: false, message: { tone: "error", text: errorMessage(cause) } });
    }
  }

  async function reset(category: string): Promise<void> {
    if (!window.confirm("Reset this category to its default behaviour? The saved destination will be removed.")) return;
    patch(category, { busy: true, message: null });
    try {
      await apiRequest(`/api/notifications/routes/${encodeURIComponent(category)}`, { method: "DELETE" });
      patch(category, { channelId: null, enabled: true, busy: false, message: { tone: "success", text: "Reset to default." } });
      router.refresh();
    } catch (cause) {
      patch(category, { busy: false, message: { tone: "error", text: errorMessage(cause) } });
    }
  }

  async function applyToGroup(group: GroupView, categories: RouteView[]): Promise<void> {
    const channelId = groupChannel[group.id];
    if (!channelId) return;
    if (!window.confirm(`Route every ${group.label} category to ${channelLabel(byId.get(channelId)!)}?`)) return;
    setGroupMessage((current) => ({ ...current, [group.id]: { tone: "success", text: "Applying…" } }));
    let failed = 0;
    for (const route of categories) {
      const next = { channelId, enabled: rows[route.category]?.enabled ?? true };
      patch(route.category, { ...next, busy: true, message: null });
      try {
        await apiRequest(`/api/notifications/routes/${encodeURIComponent(route.category)}`, { method: "PUT", body: next });
        patch(route.category, { busy: false, message: { tone: "success", text: "Saved." } });
      } catch (cause) {
        failed += 1;
        patch(route.category, { busy: false, message: { tone: "error", text: errorMessage(cause) } });
      }
    }
    setGroupMessage((current) => ({
      ...current,
      [group.id]: failed > 0 ? { tone: "error", text: `${failed} categor${failed === 1 ? "y" : "ies"} could not be changed.` } : { tone: "success", text: "Applied to the group." },
    }));
    router.refresh();
  }

  return (
    <div className="space-y-4">
      {missingGuildPermissions.length > 0 && (
        <p className="rounded-xl border border-amber-800 bg-amber-950/40 p-3 text-sm text-amber-200">
          The bot is missing these server permissions: {missingGuildPermissions.join(", ")}. Channels it cannot post in are not selectable.
        </p>
      )}
      {groups.map((group) => {
        const categories = routes.filter((route) => route.group === group.id);
        if (categories.length === 0) return null;
        return (
          <details key={group.id} open className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
            <summary className="cursor-pointer text-sm font-semibold tracking-wide text-slate-200 uppercase">
              {group.label} <span className="text-slate-500">({categories.length})</span>
            </summary>
            <p className="mt-1 text-sm text-slate-400">{group.description}</p>
            <div className="mt-3 flex flex-wrap items-end gap-2 rounded-lg border border-slate-800 bg-slate-950/50 p-3">
              <label className="flex flex-col gap-1 text-xs text-slate-400">
                Use one channel for the whole group
                <select
                  className="rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-sm text-slate-100"
                  value={groupChannel[group.id] ?? ""}
                  onChange={(event) => setGroupChannel((current) => ({ ...current, [group.id]: event.target.value }))}
                >
                  <option value="">Choose a channel…</option>
                  {channels.map((channel) => {
                    const reason = blockedReason(channel, categories.some((route) => route.sensitive));
                    return (
                      <option key={channel.id} value={channel.id} disabled={reason !== null}>
                        {channelLabel(channel)}
                        {reason ? ` — ${reason}` : ""}
                      </option>
                    );
                  })}
                </select>
              </label>
              <button
                type="button"
                className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-100 hover:bg-slate-700 disabled:opacity-50"
                disabled={!groupChannel[group.id]}
                onClick={() => void applyToGroup(group, categories)}
              >
                Apply to group
              </button>
              {groupMessage[group.id] && (
                <span className={`text-xs ${groupMessage[group.id]!.tone === "error" ? "text-red-400" : "text-emerald-400"}`}>
                  {groupMessage[group.id]!.text}
                </span>
              )}
            </div>
            <div className="mt-3 divide-y divide-slate-800/60">
              {categories.map((route) => {
                const row = rows[route.category]!;
                const selected = row.channelId ? byId.get(row.channelId) : undefined;
                const reason = selected ? blockedReason(selected, route.sensitive) : null;
                return (
                  <div key={route.category} className="grid gap-2 py-3 lg:grid-cols-[minmax(0,2fr)_minmax(0,2fr)_auto] lg:items-start">
                    <div>
                      <p className="text-sm font-medium text-slate-100">
                        {route.label}
                        {route.sensitive && (
                          <span className="ml-2 rounded-full border border-amber-800 bg-amber-950 px-2 py-0.5 text-xs text-amber-300">
                            staff only
                          </span>
                        )}
                        {!route.active && (
                          <span className="ml-2 rounded-full border border-slate-700 bg-slate-800 px-2 py-0.5 text-xs text-slate-400">
                            not in use
                          </span>
                        )}
                      </p>
                      <p className="text-xs text-slate-500">{route.description}</p>
                      {route.overrideCount > 0 && (
                        <p className="mt-1 text-xs text-sky-400">
                          {route.overrideCount} server{route.overrideCount === 1 ? "" : "s"} use their own channel instead of this one.
                        </p>
                      )}
                    </div>
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <label className="flex items-center gap-1 text-xs text-slate-300">
                          <input
                            type="checkbox"
                            checked={row.enabled}
                            disabled={row.busy}
                            onChange={(event) =>
                              void save(route.category, { channelId: row.channelId, enabled: event.target.checked }, event.target.checked ? "Enabled." : "Disabled.")
                            }
                          />
                          Enabled
                        </label>
                        <select
                          aria-label={`Destination for ${route.label}`}
                          className="min-w-48 rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-sm text-slate-100"
                          value={row.channelId ?? ""}
                          disabled={row.busy}
                          onChange={(event) =>
                            void save(
                              route.category,
                              { channelId: event.target.value === "" ? null : event.target.value, enabled: row.enabled },
                              event.target.value === "" ? "Destination cleared." : "Saved.",
                            )
                          }
                        >
                          <option value="">
                            {route.configured ? "No channel (nothing is sent)" : "Default (not configured)"}
                          </option>
                          {row.channelId && !selected && <option value={row.channelId}>Unavailable channel ({row.channelId})</option>}
                          {channels.map((channel) => {
                            const blocked = blockedReason(channel, route.sensitive);
                            return (
                              <option key={channel.id} value={channel.id} disabled={blocked !== null}>
                                {channelLabel(channel)}
                                {blocked ? ` — ${blocked}` : ""}
                              </option>
                            );
                          })}
                        </select>
                      </div>
                      {selected && !reason && <p className="text-xs text-emerald-400">The bot can post in this channel.</p>}
                      {selected && reason && <p className="text-xs text-red-400">This channel cannot be used: {reason}.</p>}
                      {!route.configured && !row.channelId && (
                        <p className="text-xs text-slate-500">Uses the existing setting until you choose a channel here.</p>
                      )}
                      {row.message && (
                        <p className={`text-xs ${row.message.tone === "error" ? "text-red-400" : "text-emerald-400"}`}>{row.message.text}</p>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-100 hover:bg-slate-700 disabled:opacity-50"
                        disabled={row.busy || !row.channelId}
                        onClick={() => void test(route.category)}
                      >
                        Send test
                      </button>
                      <button
                        type="button"
                        className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs font-medium text-slate-300 hover:bg-slate-800 disabled:opacity-50"
                        disabled={row.busy || !route.configured}
                        onClick={() => void reset(route.category)}
                      >
                        Reset to default
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </details>
        );
      })}
    </div>
  );
}
