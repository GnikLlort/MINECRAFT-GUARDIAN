"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { apiRequest, errorMessage } from "@/lib/api";

const inputClass = "rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-sm text-slate-100";
const buttonClass =
  "rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-sm font-medium text-slate-100 hover:bg-slate-700 disabled:opacity-50";

/** Adds one server to the monitor. The first check decides its status. */
export function NewServerForm() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [port, setPort] = useState("");
  const [edition, setEdition] = useState<"java" | "bedrock">("java");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function create(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await apiRequest("/api/minecraft/servers", {
        body: {
          name,
          address,
          edition,
          ...(port.trim() === "" ? {} : { port: Number(port) }),
        },
      });
      setName("");
      setAddress("");
      setPort("");
      router.refresh();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-end gap-3">
      <label className="flex flex-col gap-1 text-xs text-slate-400">
        Name
        <input className={inputClass} value={name} placeholder="Survival" onChange={(event) => setName(event.target.value)} />
      </label>
      <label className="flex flex-col gap-1 text-xs text-slate-400">
        Address
        <input className={inputClass} value={address} placeholder="play.example.com" onChange={(event) => setAddress(event.target.value)} />
      </label>
      <label className="flex flex-col gap-1 text-xs text-slate-400">
        Port (optional)
        <input className={`${inputClass} w-28`} type="number" min={1} max={65535} value={port} onChange={(event) => setPort(event.target.value)} />
      </label>
      <label className="flex flex-col gap-1 text-xs text-slate-400">
        Edition
        <select className={inputClass} value={edition} onChange={(event) => setEdition(event.target.value as "java" | "bedrock")}>
          <option value="java">Java</option>
          <option value="bedrock">Bedrock</option>
        </select>
      </label>
      <button
        type="button"
        className={buttonClass}
        disabled={busy || name.trim().length < 2 || address.trim() === ""}
        onClick={() => void create()}
      >
        {busy ? "Adding…" : "Add server"}
      </button>
      {error !== null && <p className="w-full text-sm text-red-400">{error}</p>}
    </div>
  );
}
