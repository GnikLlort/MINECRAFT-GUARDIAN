"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { apiRequest, errorMessage } from "@/lib/api";

interface Props {
  tenantId: string;
  tenantName: string;
  status: string;
  plans: { id: string; name: string }[];
  features: { key: string; label: string; limited: boolean }[];
}

const field = "rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100";
const button =
  "rounded-lg border border-slate-600 bg-slate-800 px-3 py-2 text-sm text-slate-100 hover:bg-slate-700 disabled:opacity-50";

/** Explicit owner controls; all authorization, validation and audit run server-side. */
export function PlatformTenantActions({ tenantId, tenantName, status, plans, features }: Props) {
  const router = useRouter();
  const [reason, setReason] = useState("");
  const [planId, setPlanId] = useState(plans[0]?.id ?? "");
  const [trial, setTrial] = useState(false);
  const [expiry, setExpiry] = useState("");
  const [feature, setFeature] = useState(features[0]?.key ?? "");
  const [enabled, setEnabled] = useState(true);
  const [limit, setLimit] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const currentFeature = features.find((entry) => entry.key === feature);

  async function submit(action: string, values: Record<string, unknown>): Promise<void> {
    if (reason.trim().length < 3) {
      setMessage("Enter a reason of at least three characters.");
      return;
    }
    if (!window.confirm(`Confirm ${action.replaceAll("_", " ")} for ${tenantName} (${tenantId})?`)) return;
    setBusy(true);
    setMessage(null);
    try {
      await apiRequest(`/api/platform/tenants/${tenantId}`, {
        method: "PATCH",
        body: { action, confirmTenantId: tenantId, reason: reason.trim(), ...values },
      });
      setMessage("Change saved and recorded in the audit log.");
      router.refresh();
    } catch (error) {
      setMessage(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  function dateValue(): string | null {
    return expiry ? new Date(expiry).toISOString() : null;
  }

  return (
    <section
      className="space-y-4 rounded-xl border border-slate-700 bg-slate-900/60 p-4"
      aria-label="Platform owner controls"
    >
      <h2 className="text-base font-semibold text-slate-100">Platform owner controls</h2>
      <p className="text-sm text-amber-300">
        Suspension does not delete data. Some in-flight operations and other feature paths are not yet fully
        guarded; do not rely on this control as the sole security boundary.
      </p>
      <label className="flex flex-col gap-1 text-sm text-slate-300">
        Reason for change
        <input
          className={field}
          value={reason}
          maxLength={500}
          onChange={(event) => setReason(event.target.value)}
        />
      </label>
      <div className="flex flex-wrap gap-2">
        <button
          className={button}
          disabled={busy || status !== "active"}
          onClick={() => void submit("suspend", {})}
        >
          Suspend tenant
        </button>
        <button
          className={button}
          disabled={busy || status !== "suspended"}
          onClick={() => void submit("reactivate", {})}
        >
          Reactivate tenant
        </button>
      </div>
      <div className="grid gap-3 border-t border-slate-800 pt-4 sm:grid-cols-3">
        <label className="flex flex-col gap-1 text-sm text-slate-300">
          Manual plan
          <select className={field} value={planId} onChange={(event) => setPlanId(event.target.value)}>
            {plans.map((plan) => (
              <option key={plan.id} value={plan.id}>
                {plan.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm text-slate-300">
          Expiry (your local timezone; optional)
          <input
            className={field}
            type="datetime-local"
            value={expiry}
            onChange={(event) => setExpiry(event.target.value)}
          />
        </label>
        <label className="flex items-center gap-2 text-sm text-slate-300">
          <input type="checkbox" checked={trial} onChange={(event) => setTrial(event.target.checked)} /> Trial
          (expiry required)
        </label>
        <button
          className={button}
          disabled={busy || !planId || (trial && !expiry)}
          onClick={() => void submit("assign_plan", { planId, trial, expiresAt: dateValue() })}
        >
          Assign manual subscription
        </button>
      </div>
      <div className="grid gap-3 border-t border-slate-800 pt-4 sm:grid-cols-3">
        <label className="flex flex-col gap-1 text-sm text-slate-300">
          Entitlement
          <select
            className={field}
            value={feature}
            onChange={(event) => {
              setFeature(event.target.value);
              setLimit("");
            }}
          >
            {features.map((entry) => (
              <option key={entry.key} value={entry.key}>
                {entry.label}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm text-slate-300">
          Limit (blank means unlimited when enabled)
          <input
            className={field}
            type="number"
            min={0}
            max={1000000}
            step={1}
            value={limit}
            disabled={!currentFeature?.limited}
            onChange={(event) => setLimit(event.target.value)}
          />
        </label>
        <label className="flex items-center gap-2 text-sm text-slate-300">
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />{" "}
          Enabled
        </label>
        <button
          className={button}
          disabled={busy || !feature}
          onClick={() =>
            void submit("set_override", {
              feature,
              enabled,
              limitValue: currentFeature?.limited && limit !== "" ? Number(limit) : null,
              expiresAt: dateValue(),
            })
          }
        >
          Set override
        </button>
        <button
          className={button}
          disabled={busy || !feature}
          onClick={() => void submit("remove_override", { feature })}
        >
          Remove override
        </button>
      </div>
      <p className="text-xs text-slate-400">
        The expiry above also applies to an override. Subscriptions are manual; no payment is processed.
      </p>
      {message && (
        <p role="status" className="text-sm text-slate-200">
          {message}
        </p>
      )}
    </section>
  );
}
