import Link from "next/link";

export default function NotFound() {
  return (
    <main className="mx-auto mt-24 max-w-md px-4 text-center">
      <h1 className="text-2xl font-semibold text-slate-100">Page not found</h1>
      <p className="mt-2 text-sm text-slate-400">The page you requested does not exist.</p>
      <Link href="/" className="mt-4 inline-block text-sm">
        Back to the dashboard
      </Link>
    </main>
  );
}
