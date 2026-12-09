import { db } from "@/db";
import { VOICE_HOOKS, type VoiceHook } from "@/lib/voice/settings";
import { ingestVoiceWebhook } from "@/lib/voice/webhook";

/**
 * Phone line webhooks (no session auth; every request must carry a valid X-Twilio-Signature made
 * with SMS_AUTH_TOKEN). All answer with TwiML:
 *   /api/webhooks/voice/incoming       a call comes in: ring the owner's line, or go to voicemail
 *   /api/webhooks/voice/dial-result    the ringing ended: answered, or greeting + record
 *   /api/webhooks/voice/recording      a voicemail recording is ready
 *   /api/webhooks/voice/transcription  a written transcript is ready (only if asked for)
 *   /api/webhooks/voice/status         the call ended (catches callers who hang up while it rings)
 * Optional `?org=<slug>` (single-tenant default: first org). Nothing here places a call or sends a
 * message; the missed-call text is queued in the outbox and follows the normal delivery switches.
 */
export async function POST(request: Request, { params }: { params: Promise<{ hook: string }> }) {
  const { hook } = await params;
  if (!VOICE_HOOKS.includes(hook as VoiceHook)) return Response.json({ error: "Unknown webhook" }, { status: 404 });
  const reqUrl = new URL(request.url);
  // The provider signs the public URL it was given; behind a proxy that is APP_URL + path.
  const base = process.env.APP_URL?.replace(/\/$/, "");
  const publicUrl = base ? `${base}${reqUrl.pathname}${reqUrl.search}` : request.url;
  const raw = await request.text();
  const res = await ingestVoiceWebhook(db, hook as VoiceHook, { raw, headers: request.headers, url: publicUrl, orgSlug: reqUrl.searchParams.get("org"), leg: reqUrl.searchParams.get("leg") });
  return new Response(res.body, { status: res.httpStatus, headers: { "content-type": res.contentType, "cache-control": "no-store" } });
}
