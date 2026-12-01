import { db } from "@/db";
import { getViewer } from "@/lib/auth/viewer";
import { can } from "@/lib/authz/policy";
import { readerPaymentView } from "@/lib/billing/terminal";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * State of one card reader payment, polled by the "waiting for the reader" panel. READ-ONLY: it reports
 * what verified Stripe events (and the desk's own cancel) have recorded and changes nothing. Billing staff
 * of the payment's organization only.
 */
export async function GET(_request: Request, ctx: { params: Promise<{ attemptId: string }> }) {
  const viewer = await getViewer();
  if (!viewer) return Response.json({ error: "Sign in first." }, { status: 401 });
  if (!can(viewer, "billing.manage")) return Response.json({ error: "Not allowed." }, { status: 403 });
  const { attemptId } = await ctx.params;
  const view = UUID.test(attemptId) ? await readerPaymentView(db, viewer, attemptId) : null;
  if (!view) return Response.json({ error: "Not found." }, { status: 404 });
  return Response.json({ attemptId: view.attemptId, state: view.state, message: view.message, slow: view.slow }, { headers: { "cache-control": "no-store" } });
}
