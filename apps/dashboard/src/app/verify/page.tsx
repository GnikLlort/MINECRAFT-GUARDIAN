import type { Metadata } from "next";
import { VerifyFlow } from "@/components/VerifyFlow";
import { getServices } from "@/server/context";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Verification" };

export default async function VerifyPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const services = await getServices();
  const params = await searchParams;
  return (
    <main className="mt-16 px-4">
      <VerifyFlow
        siteKey={services.config.turnstileSiteKey}
        initialError={typeof params.error === "string" ? params.error : undefined}
      />
    </main>
  );
}
