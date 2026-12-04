"use client";

export default function DashboardError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="rounded-xl border border-red-800 bg-red-950/40 p-6">
      <h2 className="text-base font-semibold text-red-200">This section could not be loaded</h2>
      <p className="mt-2 text-sm text-red-300">{error.message || "An unexpected error occurred."}</p>
      <button
        type="button"
        onClick={reset}
        className="mt-4 rounded-lg border border-red-700 px-3 py-1.5 text-sm text-red-100 hover:bg-red-900"
      >
        Try again
      </button>
    </div>
  );
}
