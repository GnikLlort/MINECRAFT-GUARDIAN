"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { apiRequest, errorMessage } from "@/lib/api";
import type { Visibility } from "./SetupWizard";

export interface ChannelRow {
  id: string;
  name: string;
  parentId: string | null;
  parentName: string | null;
  topic: string | null;
  visibility: "public" | "restricted";
  accessible: boolean;
  permissionsOk: boolean;
  missing: string[];
  error: string | null;
  managed: { purpose: string; visibility: string } | null;
  routes: { id: string; label: string; sensitive: boolean }[];
}

export interface CategoryOption {
  id: string;
  name: string;
}

export interface RoleOption {
  id: string;
  name: string;
  managed: boolean;
}

export interface CatalogEntry {
  id: string;
  label: string;
  sensitive: boolean;
}

const selectClass = "rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-sm text-slate-100";
const buttonClass =
  "rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-100 hover:bg-slate-700 disabled:opacity-50";

function toggle(list: string[], value: string): string[] {
  return list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];
}

function isPublic(visibility: Visibility): boolean {
  return visibility === "public_readonly" || visibility === "public_chat";
}

export function ChannelManager({
  channels,
  categories,
  roles,
  catalog,
  canManage,
  visibilityLabels,
}: {
  channels: ChannelRow[];
  categories: CategoryOption[];
  roles: RoleOption[];
  catalog: CatalogEntry[];
  canManage: boolean;
  visibilityLabels: Record<Visibility, string>;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState<{ id: string; mode: "rename" | "visibility" } | null>(null);
  const [rename, setRename] = useState("");
  const [visibility, setVisibility] = useState<Visibility>("staff_log");
  const [staffRoleIds, setStaffRoleIds] = useState<string[]>([]);
  const [message, setMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const [newKind, setNewKind] = useState<"text" | "category">("text");
  const [newName, setNewName] = useState("");
  const [newParent, setNewParent] = useState("");
  const [newTopic, setNewTopic] = useState("");
  const [newVisibility, setNewVisibility] = useState<Visibility>("public_readonly");
  const [newStaff, setNewStaff] = useState<string[]>([]);
  const [newLinks, setNewLinks] = useState<string[]>([]);

  async function run(action: () => Promise<string>): Promise<void> {
    setBusy(true);
    setMessage(null);
    try {
      const text = await action();
      setMessage({ tone: "success", text });
      setEditing(null);
      router.refresh();
    } catch (cause) {
      setMessage({ tone: "error", text: errorMessage(cause) });
    } finally {
      setBusy(false);
    }
  }

  function open(row: ChannelRow, mode: "rename" | "visibility"): void {
    setMessage(null);
    if (editing?.id === row.id && editing.mode === mode) {
      setEditing(null);
      return;
    }
    setEditing({ id: row.id, mode });
    setRename(row.name);
    setVisibility((row.managed?.visibility as Visibility | undefined) ?? (row.visibility === "public" ? "public_chat" : "staff_only"));
    setStaffRoleIds([]);
  }

  const staffRoles = roles.filter((role) => !role.managed);
  const publicNew = isPublic(newVisibility);

  return (
    <div className="space-y-4">
      {message !== null && (
        <p className={`rounded-xl border p-3 text-sm ${message.tone === "error" ? "border-red-800 bg-red-950/40 text-red-200" : "border-emerald-800 bg-emerald-950/40 text-emerald-200"}`}>
          {message.text}
        </p>
      )}

      {canManage && (
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
          <h2 className="text-sm font-semibold tracking-wide text-slate-300 uppercase">Create a channel</h2>
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1 text-xs text-slate-400">
              Type
              <select className={selectClass} value={newKind} onChange={(event) => setNewKind(event.target.value as "text" | "category")}>
                <option value="text">Text channel</option>
                <option value="category">Category</option>
              </select>
            </label>
            <label className="flex flex-col gap-1 text-xs text-slate-400">
              Name
              <input className={selectClass} value={newName} placeholder="server-status" onChange={(event) => setNewName(event.target.value)} />
            </label>
            {newKind === "text" && (
              <label className="flex flex-col gap-1 text-xs text-slate-400">
                Category
                <select className={selectClass} value={newParent} onChange={(event) => setNewParent(event.target.value)}>
                  <option value="">None</option>
                  {categories.map((category) => (
                    <option key={category.id} value={category.id}>
                      {category.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {newKind === "text" && (
              <label className="flex flex-col gap-1 text-xs text-slate-400">
                Topic
                <input className={selectClass} value={newTopic} onChange={(event) => setNewTopic(event.target.value)} />
              </label>
            )}
            <label className="flex flex-col gap-1 text-xs text-slate-400">
              Visibility
              <select className={selectClass} value={newVisibility} onChange={(event) => setNewVisibility(event.target.value as Visibility)}>
                {(Object.keys(visibilityLabels) as Visibility[]).map((value) => (
                  <option key={value} value={value}>
                    {visibilityLabels[value]}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {!publicNew && (
            <div className="mt-3">
              <p className="text-xs text-slate-400">Staff roles that keep access</p>
              <div className="mt-1 flex flex-wrap gap-3">
                {staffRoles.map((role) => (
                  <label key={role.id} className="flex items-center gap-1 text-sm text-slate-200">
                    <input type="checkbox" checked={newStaff.includes(role.id)} onChange={() => setNewStaff((current) => toggle(current, role.id))} />
                    {role.name}
                  </label>
                ))}
              </div>
            </div>
          )}
          {newKind === "text" && (
            <div className="mt-3">
              <p className="text-xs text-slate-400">Notification categories to route here</p>
              <div className="mt-1 grid max-h-40 gap-1 overflow-y-auto sm:grid-cols-2 lg:grid-cols-3">
                {catalog.map((entry) => {
                  const blocked = publicNew && entry.sensitive;
                  return (
                    <label key={entry.id} className={`flex items-center gap-1 text-xs ${blocked ? "text-slate-600" : "text-slate-300"}`}>
                      <input
                        type="checkbox"
                        disabled={blocked}
                        checked={newLinks.includes(entry.id)}
                        onChange={() => setNewLinks((current) => toggle(current, entry.id))}
                      />
                      {entry.label}
                      {entry.sensitive && <span className="text-amber-500">staff</span>}
                    </label>
                  );
                })}
              </div>
            </div>
          )}
          <div className="mt-3">
            <button
              type="button"
              className={buttonClass}
              disabled={busy || newName.trim() === "" || (!publicNew && newStaff.length === 0)}
              onClick={() =>
                void run(async () => {
                  const result = await apiRequest<{ channelId: string; linked: string[] }>("/api/setup/channels", {
                    body: {
                      kind: newKind,
                      name: newName,
                      parentId: newKind === "text" && newParent !== "" ? newParent : null,
                      topic: newTopic === "" ? undefined : newTopic,
                      visibility: newVisibility,
                      staffRoleIds: publicNew ? [] : newStaff,
                      links: newKind === "text" ? newLinks : [],
                    },
                  });
                  setNewName("");
                  setNewTopic("");
                  setNewLinks([]);
                  return result.linked.length > 0
                    ? `Channel created and linked to ${result.linked.length} categor${result.linked.length === 1 ? "y" : "ies"}.`
                    : "Channel created.";
                })
              }
            >
              Create channel
            </button>
          </div>
        </div>
      )}

      <div className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-900/60">
        <table className="w-full border-collapse">
          <thead className="border-b border-slate-800">
            <tr>
              <th className="px-3 py-2 text-left text-xs font-semibold tracking-wide text-slate-400 uppercase">Channel</th>
              <th className="px-3 py-2 text-left text-xs font-semibold tracking-wide text-slate-400 uppercase">Visibility</th>
              <th className="px-3 py-2 text-left text-xs font-semibold tracking-wide text-slate-400 uppercase">Bot access</th>
              <th className="px-3 py-2 text-left text-xs font-semibold tracking-wide text-slate-400 uppercase">Notifications</th>
              {canManage && <th className="px-3 py-2" />}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/60">
            {channels.map((row) => {
              const active = editing?.id === row.id;
              return (
                <tr key={row.id} className="align-top">
                  <td className="px-3 py-2 text-sm text-slate-200">
                    <span className="font-medium">#{row.name}</span>
                    {row.parentName !== null && <span className="ml-2 text-xs text-slate-500">{row.parentName}</span>}
                    {row.topic !== null && <p className="text-xs text-slate-500">{row.topic}</p>}
                    {row.managed !== null && <p className="text-xs text-sky-400">managed by Guardian ({row.managed.purpose})</p>}
                  </td>
                  <td className="px-3 py-2 text-sm">
                    <span className={row.visibility === "public" ? "text-amber-300" : "text-emerald-300"}>
                      {row.visibility === "public" ? "everyone" : "restricted"}
                    </span>
                    {row.managed !== null && (
                      <p className="text-xs text-slate-500">{visibilityLabels[row.managed.visibility as Visibility] ?? row.managed.visibility}</p>
                    )}
                  </td>
                  <td className="px-3 py-2 text-sm">
                    {!row.accessible ? (
                      <span className="text-red-400">{row.error ?? "unreadable"}</span>
                    ) : row.permissionsOk ? (
                      <span className="text-emerald-400">can post</span>
                    ) : (
                      <span className="text-amber-400">missing {row.missing.join(", ")}</span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-xs text-slate-400">
                    {row.routes.length === 0 ? "—" : row.routes.map((route) => route.label).join(", ")}
                  </td>
                  {canManage && (
                    <td className="px-3 py-2">
                      <div className="flex flex-wrap gap-1">
                        <button type="button" className={buttonClass} onClick={() => open(row, "rename")}>
                          Rename
                        </button>
                        <button type="button" className={buttonClass} onClick={() => open(row, "visibility")}>
                          Visibility
                        </button>
                      </div>
                      {active && editing.mode === "rename" && (
                        <div className="mt-2 flex flex-wrap items-end gap-2">
                          <input className={selectClass} value={rename} onChange={(event) => setRename(event.target.value)} />
                          <button
                            type="button"
                            className={buttonClass}
                            disabled={busy || rename.trim() === ""}
                            onClick={() =>
                              void run(async () => {
                                await apiRequest(`/api/setup/channels/${row.id}`, { method: "PATCH", body: { name: rename } });
                                return `#${row.name} renamed.`;
                              })
                            }
                          >
                            Save name
                          </button>
                        </div>
                      )}
                      {active && editing.mode === "visibility" && (
                        <div className="mt-2 space-y-2">
                          <select className={selectClass} value={visibility} onChange={(event) => setVisibility(event.target.value as Visibility)}>
                            {(Object.keys(visibilityLabels) as Visibility[]).map((value) => (
                              <option key={value} value={value}>
                                {visibilityLabels[value]}
                              </option>
                            ))}
                          </select>
                          {!isPublic(visibility) && (
                            <div className="flex flex-wrap gap-2">
                              {staffRoles.map((role) => (
                                <label key={role.id} className="flex items-center gap-1 text-xs text-slate-300">
                                  <input type="checkbox" checked={staffRoleIds.includes(role.id)} onChange={() => setStaffRoleIds((current) => toggle(current, role.id))} />
                                  {role.name}
                                </label>
                              ))}
                            </div>
                          )}
                          <button
                            type="button"
                            className={buttonClass}
                            disabled={busy || (!isPublic(visibility) && staffRoleIds.length === 0)}
                            onClick={() => {
                              if (!window.confirm(`Apply the "${visibilityLabels[visibility]}" preset to #${row.name}? The @everyone, staff-role and bot overwrites are replaced; other overwrites are kept.`)) return;
                              void run(async () => {
                                await apiRequest(`/api/setup/channels/${row.id}/visibility`, {
                                  method: "PUT",
                                  body: { visibility, staffRoleIds: isPublic(visibility) ? [] : staffRoleIds },
                                });
                                return `Visibility of #${row.name} updated.`;
                              });
                            }}
                          >
                            Apply visibility
                          </button>
                        </div>
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
