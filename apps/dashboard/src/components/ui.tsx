import type { ReactNode } from "react";

export function Card({
  title,
  actions,
  children,
}: {
  title?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 shadow-sm">
      {(title !== undefined || actions !== undefined) && (
        <header className="mb-3 flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold tracking-wide text-slate-300 uppercase">{title}</h2>
          {actions}
        </header>
      )}
      {children}
    </section>
  );
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
      <p className="text-xs tracking-wide text-slate-400 uppercase">{label}</p>
      <p className="mt-1 text-2xl font-semibold text-slate-100">{value}</p>
      {hint !== undefined && <p className="mt-1 text-xs text-slate-500">{hint}</p>}
    </div>
  );
}

const TONES = {
  neutral: "bg-slate-800 text-slate-300 border-slate-700",
  info: "bg-sky-950 text-sky-300 border-sky-800",
  success: "bg-emerald-950 text-emerald-300 border-emerald-800",
  warning: "bg-amber-950 text-amber-300 border-amber-800",
  danger: "bg-red-950 text-red-300 border-red-800",
} as const;

export type Tone = keyof typeof TONES;

export function Badge({ children, tone = "neutral" }: { children: ReactNode; tone?: Tone }) {
  return (
    <span className={`inline-block rounded-full border px-2 py-0.5 text-xs font-medium ${TONES[tone]}`}>
      {children}
    </span>
  );
}

/** Maps a domain status word to a colour. Unknown values are neutral. */
export function statusTone(status: string): Tone {
  switch (status) {
    case "online":
    case "verified":
    case "completed":
    case "success":
    case "approved":
    case "resolved":
    case "active":
      return "success";
    case "offline":
    case "failed":
    case "failure":
    case "denied":
    case "quarantined":
    case "critical":
    case "high":
    case "banned":
      return "danger";
    case "pending":
    case "open":
    case "warning":
    case "medium":
    case "in_progress":
    case "staff_review":
    case "degraded":
      return "warning";
    case "claimed":
    case "low":
    case "info":
      return "info";
    default:
      return "neutral";
  }
}

export function Th({ children, className = "" }: { children?: ReactNode; className?: string }) {
  return (
    <th
      className={`px-3 py-2 text-left text-xs font-semibold tracking-wide text-slate-400 uppercase ${className}`}
    >
      {children}
    </th>
  );
}

export function Td({
  children,
  className = "",
  title,
}: {
  children?: ReactNode;
  className?: string;
  title?: string;
}) {
  return (
    <td className={`px-3 py-2 align-top text-sm text-slate-200 ${className}`} title={title}>
      {children}
    </td>
  );
}

export function Table({ head, children }: { head: ReactNode; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse">
        <thead className="border-b border-slate-800">
          <tr>{head}</tr>
        </thead>
        <tbody className="divide-y divide-slate-800/60">{children}</tbody>
      </table>
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="py-6 text-center text-sm text-slate-500">{children}</p>;
}

export function Mono({ children }: { children: ReactNode }) {
  return <code className="font-mono text-xs text-slate-400">{children}</code>;
}

export function BarChart({ values, labels }: { values: number[]; labels: string[] }) {
  const max = Math.max(1, ...values);
  return (
    <div className="flex h-24 items-end gap-0.5" role="img" aria-label="Activity over the selected range">
      {values.map((value, index) => (
        <div key={labels[index] ?? index} title={`${labels[index] ?? ""}: ${value}`} className="flex-1">
          <div
            className="rounded-t bg-sky-500/70"
            style={{ height: `${Math.max(value === 0 ? 0 : 2, (value / max) * 96)}px` }}
          />
        </div>
      ))}
    </div>
  );
}

export function PageHeader({ title, description }: { title: string; description?: string }) {
  return (
    <div className="mb-4">
      <h1 className="text-xl font-semibold text-slate-100">{title}</h1>
      {description !== undefined && <p className="mt-1 text-sm text-slate-400">{description}</p>}
    </div>
  );
}

export function Denied() {
  return (
    <p className="rounded-xl border border-amber-800 bg-amber-950/40 p-4 text-sm text-amber-200">
      Your account does not have permission to view this section.
    </p>
  );
}
