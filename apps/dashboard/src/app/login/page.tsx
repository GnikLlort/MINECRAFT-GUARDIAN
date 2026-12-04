import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE_NAME } from "@guardian/config";
import { DevLoginForm } from "@/components/DevLoginForm";
import { getServices } from "@/server/context";

export const dynamic = "force-dynamic";

const ERRORS: Record<string, string> = {
  invalid_state: "That sign-in attempt expired. Please try again.",
  forbidden: "Your Discord account does not have access to this dashboard.",
  invalid_request: "Discord did not return an authorization code. Please try again.",
  failed: "Sign-in failed. Please try again.",
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string; error?: string }>;
}) {
  const services = await getServices();
  const store = await cookies();
  const session = await services.auth.authenticate(store.get(SESSION_COOKIE_NAME)?.value);
  if (session) redirect("/");

  const params = await searchParams;
  const next = typeof params.next === "string" && params.next.startsWith("/") ? params.next : "/";
  const error = typeof params.error === "string" ? ERRORS[params.error] : undefined;
  const devBypass = services.config.authDevBypass && !services.config.isProduction;

  return (
    <main className="mx-auto mt-24 max-w-md px-4">
      <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-6">
        <h1 className="text-xl font-semibold text-slate-100">Guardian</h1>
        <p className="mt-2 text-sm text-slate-400">
          Sign in with the Discord account that holds a staff role in the configured server.
        </p>
        {error !== undefined && (
          <p className="mt-3 rounded-lg border border-amber-800 bg-amber-950/40 p-3 text-sm text-amber-200">
            {error}
          </p>
        )}
        <a
          href={`/api/auth/login?next=${encodeURIComponent(next)}`}
          className="mt-5 block w-full rounded-lg bg-sky-600 px-4 py-2 text-center text-sm font-medium text-white hover:bg-sky-500"
        >
          Sign in with Discord
        </a>
        {devBypass && <DevLoginForm />}
      </div>
    </main>
  );
}
