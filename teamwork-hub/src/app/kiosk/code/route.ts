import QRCode from "qrcode";
import { db } from "@/db";
import { getViewer } from "@/lib/auth/viewer";
import { can } from "@/lib/authz/policy";
import { env } from "@/lib/env";
import { doorCode } from "@/lib/scheduling/door-code";

/** The QR picture on the kiosk screen. Made fresh on every request and never cached. */
export async function GET() {
  const v = await getViewer();
  if (!v || !can(v, "schedule.checkin")) return new Response("Not found", { status: 404 });
  const link = `${env().APP_URL.replace(/\/$/, "")}/here?c=${encodeURIComponent(await doorCode(db, v))}`;
  const svg = await QRCode.toString(link, { type: "svg", margin: 2, errorCorrectionLevel: "M" });
  return new Response(svg, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "private, no-store" } });
}
