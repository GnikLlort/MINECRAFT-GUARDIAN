"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { apiRequest, errorMessage } from "@/lib/api";

export type Visibility = "public_readonly" | "public_chat" | "staff_only" | "staff_log" | "support_team";

export interface SetupCandidateView {
  id: string;
  name: string;
  visibility: "public" | "restricted";
  accessible: boolean;
}

export interface SetupChannelView {
  key: string;
  name: string;
  topic: string;
  visibility: Visibility;
  links: string[];
  action: "create" | "reuse";
  existingChannelId: string | null;
  existingChannelName: string | null;
  match: "managed" | "routed" | "name" | null;
  candidates: SetupCandidateView[];
  visibilityMismatch: boolean;
  hasOverwrites: boolean;
  isNew: boolean;
}

export interface SetupGroupView {
  key: string;
  label: string;
  description: string;
  category: {
    key: string;
    name: string;
    action: "create" | "reuse";
    existingChannelId: string | null;
    existingChannelName: string | null;
    candidates: SetupCandidateView[];
  };
  channels: SetupChannelView[];
}

export interface SetupPlanView {
  guild: { id: string; name: string; memberCount: number };
  missingPermissions: string[];
  canCreateChannels: boolean;
  canCreateRoles: boolean;
  roles: { id: string; name: string; managed: boolean; position: number; suggested: boolean }[];
  groups: SetupGroupView[];
  running: boolean;
  operations: {
    id: string;
    status: string;
    createdAt: string;
    finishedAt: string | null;
    created: number;
    reused: number;
    failed: number;
  }[];
}

export interface SetupOperationView {
  id: string;
  status: string;
  items: {
    key: string;
    kind: string;
    name: string;
    action: string;
    visibility: string;
    links: string[];
    status: string;
    channelId: string | null;
    error: string | null;
  }[];
  roles: { name: string; roleId: string | null; status: string; error: string | null }[];
}

interface ItemChoice {
  action: "create" | "reuse" | "skip";
  existingChannelId: string | null;
  visibility: Visibility;
  applyPermissions: boolean;
  name: string;
}

type Phase = "configure" | "draft" | "confirmed" | "done";

const selectClass = "rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-sm text-slate-100";
const buttonClass =
  "rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-sm font-medium text-slate-100 hover:bg-slate-700 disabled:opacity-50";
const dangerClass =
  "rounded-lg border border-emerald-700 bg-emerald-900 px-3 py-1.5 text-sm font-medium text-emerald-50 hover:bg-emerald-800 disabled:opacity-50";

function isPublic(visibility: Visibility): boolean {
  return visibility === "public_readonly" || visibility === "public_chat";
}

function initialChoices(plan: SetupPlanView): Record<string, ItemChoice> {
  const choices: Record<string, ItemChoice> = {};
  for (const group of plan.groups) {
    choices[group.category.key] = {
      action: group.category.action,
      existingChannelId: group.category.existingChannelId,
      visibility: "public_chat",
      applyPermissions: false,
      name: group.category.name,
    };
    for (const channel of group.channels) {
      choices[channel.key] = {
        action: channel.action,
        existingChannelId: channel.existingChannelId,
        visibility: channel.visibility,
        // Never touch the overwrites of an existing channel unless the
        // owner ticks the box themselves.
        applyPermissions: false,
        name: channel.name,
      };
    }
  }
  return choices;
}

export function SetupWizard({
  plan,
  visibilityLabels,
}: {
  plan: SetupPlanView;
  visibilityLabels: Record<Visibility, string>;
}) {
  const router = useRouter();
  const [phase, setPhase] = useState<Phase>("configure");
  const [selectedGroups, setSelectedGroups] = useState<string[]>(() => plan.groups.map((group) => group.key));
  const [staffRoleIds, setStaffRoleIds] = useState<string[]>(() =>
    plan.roles.filter((role) => role.suggested && !role.managed).map((role) => role.id),
  );
  const [newRoles, setNewRoles] = useState("");
  const [choices, setChoices] = useState<Record<string, ItemChoice>>(() => initialChoices(plan));
  const [operation, setOperation] = useState<SetupOperationView | null>(null);
  const [summary, setSummary] = useState<{ created: number; reused: number; skipped: number; failed: number; rolesCreated: number; routesLinked: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function patch(key: string, change: Partial<ItemChoice>): void {
    setChoices((current) => ({ ...current, [key]: { ...current[key]!, ...change } }));
  }

  function toggle(list: string[], value: string): string[] {
    return list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];
  }

  function draftBody(): unknown {
    const items = plan.groups
      .filter((group) => selectedGroups.includes(group.key))
      .flatMap((group) => [group.category.key, ...group.channels.map((channel) => channel.key)])
      .map((key) => {
        const choice = choices[key]!;
        return {
          key,
          action: choice.action,
          existingChannelId: choice.action === "reuse" ? choice.existingChannelId : null,
          visibility: choice.visibility,
          applyPermissions: choice.action === "reuse" ? choice.applyPermissions : false,
          name: choice.name,
        };
      });
    return {
      groups: selectedGroups,
      staffRoleIds,
      rolesToCreate: newRoles
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name.length > 0),
      items,
    };
  }

  async function createDraft(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const result = await apiRequest<{ operation: SetupOperationView }>("/api/setup/operations", { body: draftBody() });
      setOperation(result.operation);
      setPhase("draft");
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  async function confirm(): Promise<void> {
    if (!operation) return;
    setBusy(true);
    setError(null);
    try {
      const result = await apiRequest<{ operation: SetupOperationView }>(`/api/setup/operations/${operation.id}/confirm`);
      setOperation(result.operation);
      setPhase("confirmed");
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  async function apply(): Promise<void> {
    if (!operation) return;
    if (!window.confirm("Create and link the confirmed channels now? Existing channels are only reused, never deleted.")) return;
    setBusy(true);
    setError(null);
    try {
      const result = await apiRequest<{
        operation: SetupOperationView;
        summary: { created: number; reused: number; skipped: number; failed: number; rolesCreated: number; routesLinked: number };
      }>(`/api/setup/operations/${operation.id}/apply`);
      setOperation(result.operation);
      setSummary(result.summary);
      setPhase("done");
      router.refresh();
    } catch (cause) {
      setError(errorMessage(cause));
      // A partial run can be resumed: reload the operation so the owner sees what is left.
      try {
        const latest = await apiRequest<{ operation: SetupOperationView }>(`/api/setup/operations/${operation.id}`, { method: "GET" });
        setOperation(latest.operation);
      } catch {
        /* keep the previous view */
      }
    } finally {
      setBusy(false);
    }
  }

  const chosenGroups = plan.groups.filter((group) => selectedGroups.includes(group.key));
  const staffRolesNeeded = chosenGroups.some((group) =>
    group.channels.some((channel) => {
      const choice = choices[channel.key];
      return choice !== undefined && choice.action !== "skip" && !isPublic(choice.visibility);
    }),
  );

  if (phase !== "configure" && operation) {
    const willCreate = operation.items.filter((item) => item.action === "create").length;
    const willReuse = operation.items.filter((item) => item.action === "reuse").length;
    const willSkip = operation.items.filter((item) => item.action === "skip").length;
    const links = operation.items.reduce((sum, item) => sum + (item.action === "skip" ? 0 : item.links.length), 0);
    return (
      <div className="space-y-4">
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
          <h2 className="text-sm font-semibold tracking-wide text-slate-300 uppercase">
            {phase === "draft" ? "Step 2 of 3 · Review the draft" : phase === "confirmed" ? "Step 3 of 3 · Apply" : "Setup finished"}
          </h2>
          <p className="mt-1 text-sm text-slate-400">
            {phase === "draft" && "Nothing has been created yet. Read the list, then confirm."}
            {phase === "confirmed" && "The draft is confirmed. Applying creates the channels and points the notification categories at them."}
            {phase === "done" && "Review the result below. Anything that failed can be applied again; finished items are verified, not repeated."}
          </p>
          <dl className="mt-3 grid gap-3 sm:grid-cols-4">
            <div>
              <dt className="text-xs text-slate-500 uppercase">Create</dt>
              <dd className="text-xl font-semibold text-slate-100">{summary?.created ?? willCreate}</dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500 uppercase">Reuse</dt>
              <dd className="text-xl font-semibold text-slate-100">{summary?.reused ?? willReuse}</dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500 uppercase">Skip</dt>
              <dd className="text-xl font-semibold text-slate-100">{summary?.skipped ?? willSkip}</dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500 uppercase">Routes linked</dt>
              <dd className="text-xl font-semibold text-slate-100">{summary?.routesLinked ?? links}</dd>
            </div>
          </dl>
          {error !== null && <p className="mt-3 text-sm text-red-400">{error}</p>}
          <div className="mt-4 flex flex-wrap gap-2">
            {phase === "draft" && (
              <>
                <button type="button" className={dangerClass} disabled={busy} onClick={() => void confirm()}>
                  {busy ? "Working…" : "I confirm this plan"}
                </button>
                <button
                  type="button"
                  className={buttonClass}
                  disabled={busy}
                  onClick={() => {
                    setPhase("configure");
                    setError(null);
                  }}
                >
                  Back to editing
                </button>
              </>
            )}
            {phase === "confirmed" && (
              <button type="button" className={dangerClass} disabled={busy} onClick={() => void apply()}>
                {busy ? "Applying… this can take a minute" : "Apply now"}
              </button>
            )}
            {phase === "done" && (
              <>
                <Link href="/notifications" className={buttonClass}>
                  Review notification routes
                </Link>
                <Link href="/channels" className={buttonClass}>
                  Manage channels
                </Link>
                {operation.status !== "completed" && (
                  <button type="button" className={dangerClass} disabled={busy} onClick={() => void apply()}>
                    {busy ? "Applying…" : "Apply the remaining items again"}
                  </button>
                )}
              </>
            )}
          </div>
        </div>

        <div className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-900/60">
          <table className="w-full border-collapse">
            <thead className="border-b border-slate-800">
              <tr>
                <th className="px-3 py-2 text-left text-xs font-semibold tracking-wide text-slate-400 uppercase">Item</th>
                <th className="px-3 py-2 text-left text-xs font-semibold tracking-wide text-slate-400 uppercase">Action</th>
                <th className="px-3 py-2 text-left text-xs font-semibold tracking-wide text-slate-400 uppercase">Visibility</th>
                <th className="px-3 py-2 text-left text-xs font-semibold tracking-wide text-slate-400 uppercase">Routes</th>
                <th className="px-3 py-2 text-left text-xs font-semibold tracking-wide text-slate-400 uppercase">Result</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {operation.items.map((item) => (
                <tr key={item.key}>
                  <td className="px-3 py-2 text-sm text-slate-200">
                    {item.kind === "category" ? `Category: ${item.name}` : `#${item.name}`}
                  </td>
                  <td className="px-3 py-2 text-sm text-slate-300">{item.action}</td>
                  <td className="px-3 py-2 text-sm text-slate-400">{visibilityLabels[item.visibility as Visibility] ?? item.visibility}</td>
                  <td className="px-3 py-2 text-xs text-slate-500">{item.links.join(", ") || "—"}</td>
                  <td className="px-3 py-2 text-sm">
                    <span className={item.status === "failed" ? "text-red-400" : item.status === "pending" ? "text-slate-500" : "text-emerald-400"}>
                      {item.status}
                    </span>
                    {item.error !== null && <p className="text-xs text-red-400">{item.error}</p>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {operation.roles.length > 0 && (
          <p className="text-sm text-slate-400">
            Roles:{" "}
            {operation.roles
              .map((role) => `${role.name} (${role.status}${role.error ? `: ${role.error}` : ""})`)
              .join(", ")}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
        <h2 className="text-sm font-semibold tracking-wide text-slate-300 uppercase">Step 1 of 3 · Choose what to set up</h2>
        <p className="mt-1 text-sm text-slate-400">
          {plan.guild.name} · {plan.guild.memberCount} members. Nothing is created until you review and confirm the draft.
        </p>
        {plan.missingPermissions.length > 0 && (
          <p className="mt-3 rounded-lg border border-amber-800 bg-amber-950/40 p-3 text-sm text-amber-200">
            The bot is missing these server permissions: {plan.missingPermissions.join(", ")}.
            {!plan.canCreateChannels && " It cannot create channels until Manage Channels is granted."}
          </p>
        )}
        {plan.running && (
          <p className="mt-3 rounded-lg border border-amber-800 bg-amber-950/40 p-3 text-sm text-amber-200">
            A setup is running right now. Wait for it to finish before starting another one.
          </p>
        )}
        {error !== null && <p className="mt-3 text-sm text-red-400">{error}</p>}
      </div>

      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
        <h3 className="text-sm font-semibold tracking-wide text-slate-300 uppercase">Staff roles</h3>
        <p className="mt-1 text-sm text-slate-400">
          Staff-only channels are visible to these roles. Tick the ones that should keep access.
        </p>
        <div className="mt-3 flex flex-wrap gap-3">
          {plan.roles
            .filter((role) => !role.managed)
            .map((role) => (
              <label key={role.id} className="flex items-center gap-1.5 text-sm text-slate-200">
                <input
                  type="checkbox"
                  checked={staffRoleIds.includes(role.id)}
                  onChange={() => setStaffRoleIds((current) => toggle(current, role.id))}
                />
                {role.name}
                {role.suggested && <span className="text-xs text-sky-400">suggested</span>}
              </label>
            ))}
          {plan.roles.filter((role) => !role.managed).length === 0 && (
            <span className="text-sm text-slate-500">No roles were found.</span>
          )}
        </div>
        <label className="mt-3 flex max-w-md flex-col gap-1 text-xs text-slate-400">
          Roles to create (comma separated, optional)
          <input
            type="text"
            value={newRoles}
            placeholder="Staff, Moderator"
            onChange={(event) => setNewRoles(event.target.value)}
            className={selectClass}
          />
          {!plan.canCreateRoles && <span className="text-amber-400">The bot does not have Manage Roles, so it cannot create roles.</span>}
        </label>
        {staffRolesNeeded && staffRoleIds.length === 0 && newRoles.trim() === "" && (
          <p className="mt-2 text-sm text-amber-400">You selected a staff-only channel but no staff role. Choose one or approve creating one.</p>
        )}
      </div>

      {plan.groups.map((group) => {
        const selected = selectedGroups.includes(group.key);
        const category = choices[group.category.key]!;
        return (
          <div key={group.key} className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
            <label className="flex items-center gap-2 text-sm font-semibold tracking-wide text-slate-200 uppercase">
              <input
                type="checkbox"
                checked={selected}
                onChange={() => setSelectedGroups((current) => toggle(current, group.key))}
              />
              {group.label}
            </label>
            <p className="mt-1 text-sm text-slate-400">{group.description}</p>
            {selected && (
              <div className="mt-3 space-y-3">
                <div className="rounded-lg border border-slate-800 bg-slate-950/50 p-3">
                  <p className="text-xs font-semibold tracking-wide text-slate-400 uppercase">Category</p>
                  <div className="mt-2 flex flex-wrap items-end gap-2">
                    <label className="flex flex-col gap-1 text-xs text-slate-400">
                      Action
                      <select
                        className={selectClass}
                        value={category.action}
                        onChange={(event) => patch(group.category.key, { action: event.target.value as ItemChoice["action"] })}
                      >
                        <option value="create">Create a new category</option>
                        <option value="reuse">Use an existing category</option>
                        <option value="skip">No category</option>
                      </select>
                    </label>
                    {category.action === "reuse" && (
                      <label className="flex flex-col gap-1 text-xs text-slate-400">
                        Category
                        <select
                          className={selectClass}
                          value={category.existingChannelId ?? ""}
                          onChange={(event) => patch(group.category.key, { existingChannelId: event.target.value || null })}
                        >
                          <option value="">Choose…</option>
                          {group.category.candidates.map((candidate) => (
                            <option key={candidate.id} value={candidate.id}>
                              {candidate.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>
                </div>
                {group.channels.map((channel) => {
                  const choice = choices[channel.key]!;
                  return (
                    <div key={channel.key} className="rounded-lg border border-slate-800 bg-slate-950/50 p-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-slate-100">#{choice.name}</span>
                        {channel.match !== null && (
                          <span className="rounded-full border border-sky-800 bg-sky-950 px-2 py-0.5 text-xs text-sky-300">
                            found by {channel.match === "managed" ? "an earlier setup" : channel.match === "routed" ? "its notification route" : "name"}
                          </span>
                        )}
                        {channel.isNew && (
                          <span className="rounded-full border border-emerald-800 bg-emerald-950 px-2 py-0.5 text-xs text-emerald-300">new</span>
                        )}
                      </div>
                      <p className="text-xs text-slate-500">
                        {channel.topic} · routes: {channel.links.join(", ")}
                      </p>
                      <div className="mt-2 flex flex-wrap items-end gap-2">
                        <label className="flex flex-col gap-1 text-xs text-slate-400">
                          Action
                          <select
                            className={selectClass}
                            value={choice.action}
                            onChange={(event) => patch(channel.key, { action: event.target.value as ItemChoice["action"] })}
                          >
                            <option value="create">Create</option>
                            <option value="reuse">Use an existing channel</option>
                            <option value="skip">Skip</option>
                          </select>
                        </label>
                        {choice.action === "reuse" && (
                          <label className="flex flex-col gap-1 text-xs text-slate-400">
                            Channel
                            <select
                              className={selectClass}
                              value={choice.existingChannelId ?? ""}
                              onChange={(event) => patch(channel.key, { existingChannelId: event.target.value || null })}
                            >
                              <option value="">Choose…</option>
                              {channel.candidates.map((candidate) => (
                                <option key={candidate.id} value={candidate.id}>
                                  #{candidate.name} ({candidate.visibility}
                                  {candidate.accessible ? "" : ", the bot cannot read it"})
                                </option>
                              ))}
                            </select>
                          </label>
                        )}
                        {choice.action !== "skip" && (
                          <label className="flex flex-col gap-1 text-xs text-slate-400">
                            Name
                            <input
                              type="text"
                              className={selectClass}
                              value={choice.name}
                              onChange={(event) => patch(channel.key, { name: event.target.value })}
                            />
                          </label>
                        )}
                        {choice.action === "create" && (
                          <label className="flex flex-col gap-1 text-xs text-slate-400">
                            Visibility
                            <select
                              className={selectClass}
                              value={choice.visibility}
                              onChange={(event) => patch(channel.key, { visibility: event.target.value as Visibility })}
                            >
                              {(Object.keys(visibilityLabels) as Visibility[]).map((value) => (
                                <option key={value} value={value}>
                                  {visibilityLabels[value]}
                                </option>
                              ))}
                            </select>
                          </label>
                        )}
                        {choice.action === "reuse" && (
                          <label className="flex items-center gap-1.5 pb-1 text-xs text-slate-300">
                            <input
                              type="checkbox"
                              checked={choice.applyPermissions}
                              onChange={(event) => patch(channel.key, { applyPermissions: event.target.checked })}
                            />
                            Apply the {visibilityLabels[choice.visibility]} preset to this channel
                          </label>
                        )}
                      </div>
                      {choice.action === "reuse" && channel.hasOverwrites && !choice.applyPermissions && (
                        <p className="mt-2 text-xs text-amber-400">
                          This channel has its own permission overwrites. They are left exactly as they are unless you tick the box.
                        </p>
                      )}
                      {choice.action === "reuse" && channel.visibilityMismatch && !choice.applyPermissions && (
                        <p className="mt-2 text-xs text-amber-400">
                          This channel is currently {channel.candidates.find((candidate) => candidate.id === choice.existingChannelId)?.visibility ?? "different"}; sensitive notifications may be refused unless you approve the preset.
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          className={dangerClass}
          disabled={busy || !plan.canCreateChannels || plan.running || selectedGroups.length === 0}
          onClick={() => void createDraft()}
        >
          {busy ? "Working…" : "Review the draft"}
        </button>
        <span className="text-sm text-slate-500">Nothing is created at this step.</span>
      </div>

      {plan.operations.length > 0 && (
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
          <h3 className="text-sm font-semibold tracking-wide text-slate-300 uppercase">Earlier setups</h3>
          <ul className="mt-2 space-y-1 text-sm text-slate-400">
            {plan.operations.map((entry) => (
              <li key={entry.id}>
                {new Date(entry.createdAt).toISOString().slice(0, 16).replace("T", " ")} UTC · {entry.status} · {entry.created} created, {entry.reused} reused, {entry.failed} failed
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
