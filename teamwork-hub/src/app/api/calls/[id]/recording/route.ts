import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/db";
import { getViewer } from "@/lib/auth/viewer";
import { AuthzError } from "@/lib/authz/policy";
import { DomainError } from "@/lib/messaging/errors";
import { fetchCallRecording } from "@/lib/voice/calls";

const plain = (text: string, status: number) => new NextResponse(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

/**
 * Plays a voicemail. Staff with crm.manage, in the call's own organization, only. The audio is
 * fetched from the phone provider on the server with the server's credentials; the browser never
 * sees the provider's address or the credentials. Every play is audited.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const v = await getViewer();
  if (!v) return plain("Sign in required", 401);
  try {
    const r = await db.transaction((tx) => fetchCallRecording(tx, v, id));
    if (r.status === "none") return plain("This call has no voicemail recording.", 404);
    if (r.status === "not_configured") return plain(`The phone provider is not connected on this hub (missing ${r.missing.join(", ")}), so the recording cannot be played here. Nothing was fetched.`, 503);
    if (r.status === "unavailable") return plain(`The recording could not be played. ${r.detail}`, 502);
    return new NextResponse(Buffer.from(r.body), {
      headers: {
        "content-type": r.contentType,
        "content-length": String(r.body.byteLength),
        "content-disposition": 'inline; filename="voicemail.mp3"',
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (e) {
    if (e instanceof AuthzError || e instanceof DomainError) return plain("Not found or not permitted", 404);
    throw e;
  }
}
