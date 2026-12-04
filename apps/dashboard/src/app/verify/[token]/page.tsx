import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/**
 * The link sent by direct message. The token is exchanged for an HttpOnly
 * cookie by the API and is not carried into the page URL.
 */
export default async function VerifyLinkPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  redirect(`/api/verify/open?token=${encodeURIComponent(token)}`);
}
