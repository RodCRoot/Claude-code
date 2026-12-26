import { randomUUID } from "node:crypto";
import type { DB, Tx } from "@/db";
import { messagingProviderEvents } from "@/db/schema";
import { webhookOrg } from "@/lib/messaging/inbound";
import { verifyTwilio } from "@/lib/messaging/webhooks/verify";
import { attachRecording, attachTranscript, ensureCall, FALLBACK_GRACE_SECONDS, findCall, markAnswered, markMissed, setForwarded, type LineSettings } from "./calls";
import { parseCallerId } from "./numbers";
import { CLOSED_MESSAGE, fillOrgName, phoneLineSettings, VOICEMAIL_MAX_SECONDS, voiceHookUrl, type VoiceHook } from "./settings";
import { twimlDial, twimlEmpty, twimlHangup, twimlSayAndHangup, twimlVoicemail } from "./twiml";

export type VoiceWebhookRequest = {
  /** Raw form-encoded body. */
  raw: string;
  headers: Headers;
  /** Exact public URL the provider called (the signature covers it, query string included). */
  url: string;
  /** `?org=<slug>`; without it the first organization is used (single-tenant deployment). */
  orgSlug?: string | null;
  /** `?leg=forward` marks a status notice about the forwarded leg, not the caller's leg. */
  leg?: string | null;
};

export type VoiceWebhookResponse = { httpStatus: number; body: string; contentType: string };

const json = (httpStatus: number, body: Record<string, unknown>): VoiceWebhookResponse => ({ httpStatus, body: JSON.stringify(body), contentType: "application/json" });
const twiml = (body: string): VoiceWebhookResponse => ({ httpStatus: 200, body, contentType: "text/xml" });

async function recordRejected(db: DB, hook: VoiceHook, reason: string) {
  await db.insert(messagingProviderEvents).values({
    provider: "twilio",
    providerEventId: `rejected:${randomUUID()}`,
    kind: `voice-${hook}`,
    signatureVerified: false,
    status: "rejected",
    error: reason,
    processedAt: new Date(),
  });
}

const ENDED = new Set(["completed", "busy", "failed", "no-answer", "canceled"]);

/**
 * Voice webhook pipeline: verify the provider's signature (same check and the same token as the
 * text message hook), find the organization, then apply the step inside one transaction with the
 * call's row locked. Every step is idempotent on the provider's call id, so a retried request
 * answers the same way without a second call record, task or text. Nothing here places a call or
 * sends a message; the missed-call text is only queued in the outbox.
 */
export async function ingestVoiceWebhook(db: DB, hook: VoiceHook, req: VoiceWebhookRequest, now = new Date()): Promise<VoiceWebhookResponse> {
  if (!process.env.SMS_AUTH_TOKEN) {
    await recordRejected(db, hook, "Not configured: set SMS_AUTH_TOKEN");
    return json(503, { error: "Webhook not configured" });
  }
  const params = Object.fromEntries(new URLSearchParams(req.raw));
  if (!verifyTwilio(process.env.SMS_AUTH_TOKEN, req.url, params, req.headers.get("x-twilio-signature"))) {
    await recordRejected(db, hook, "Signature did not verify");
    return json(401, { error: "Invalid signature" });
  }
  const forwardLeg = hook === "status" && req.leg === "forward";
  const callSid = ((forwardLeg ? params.ParentCallSid : params.CallSid) ?? "").trim();
  if (!callSid || callSid.length > 64) {
    await recordRejected(db, hook, "No call id in the request");
    return json(400, { error: "Missing CallSid" });
  }
  const org = await webhookOrg(db, req.orgSlug);
  if (!org) {
    await recordRejected(db, hook, `Unknown organization${req.orgSlug ? ` "${req.orgSlug.slice(0, 60)}"` : ""}`);
    // The caller still hears something sensible; retrying would not help.
    return twiml(hook === "incoming" ? twimlSayAndHangup("We cannot take your call right now. Please try again later. Goodbye.") : twimlEmpty());
  }
  try {
    const body = await db.transaction(async (tx) => {
      const s = await phoneLineSettings(tx, org.id);
      return apply(tx, hook, { orgId: org.id, callSid, params, forwardLeg, slug: req.orgSlug ?? null, s, now });
    });
    return twiml(body);
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "voice_webhook_failed", hook, message: (e as Error)?.message }));
    return json(500, { error: "Processing failed; please retry" });
  }
}

type StepInput = { orgId: string; callSid: string; params: Record<string, string>; forwardLeg: boolean; slug: string | null; s: LineSettings; now: Date };

/** What the caller hears when nobody takes the call. */
function afterNoAnswer(i: StepInput): string {
  if (!i.s.voicemailEnabled) return twimlSayAndHangup(fillOrgName(CLOSED_MESSAGE, i.s.orgName));
  return twimlVoicemail({
    greeting: fillOrgName(i.s.greeting, i.s.orgName),
    maxSeconds: VOICEMAIL_MAX_SECONDS,
    recordingUrl: voiceHookUrl("recording", i.slug),
    transcriptionUrl: i.s.transcribe ? voiceHookUrl("transcription", i.slug) : null,
  });
}

function dial(i: StepInput, to: string): string {
  const status = voiceHookUrl("status", i.slug);
  return twimlDial({ to, timeoutSeconds: i.s.ringSeconds, actionUrl: voiceHookUrl("dial-result", i.slug), legStatusUrl: `${status}${status.includes("?") ? "&" : "?"}leg=forward` });
}

async function apply(tx: Tx, hook: VoiceHook, i: StepInput): Promise<string> {
  const { params: p, now } = i;
  const ids = { callSid: i.callSid, from: p.From ?? p.Caller ?? null, to: p.To ?? p.Called ?? null };
  switch (hook) {
    case "incoming": {
      const { call, created } = await ensureCall(tx, i.orgId, ids, now);
      if (!created) {
        // Provider retry: answer the way the first request was answered.
        if (call.outcome === "answered") return twimlHangup();
        if (call.outcome === "ringing" && call.forwardedTo) return dial(i, call.forwardedTo);
        return afterNoAnswer(i);
      }
      const caller = parseCallerId(ids.from);
      // Never forward a call to the number it came from (that would ring the caller's own phone in a loop).
      const loop = caller.ok && caller.e164 === i.s.forwardTo;
      if (i.s.forwardEnabled && i.s.forwardTo && !loop) {
        await setForwarded(tx, call, i.s.forwardTo);
        return dial(i, i.s.forwardTo);
      }
      await markMissed(tx, call, i.s, now, { dialStatus: loop ? "not-forwarded-own-number" : "not-forwarded" });
      return afterNoAnswer(i);
    }
    case "dial-result": {
      const { call } = await ensureCall(tx, i.orgId, ids, now);
      const status = (p.DialCallStatus ?? "").trim() || "unknown";
      if (status === "completed") {
        await markAnswered(tx, call, now, status);
        return twimlHangup();
      }
      await markMissed(tx, call, i.s, now, { dialStatus: status });
      return afterNoAnswer(i);
    }
    case "recording": {
      const sid = (p.RecordingSid ?? "").trim();
      const duration = p.RecordingDuration && /^\d+$/.test(p.RecordingDuration) ? Number(p.RecordingDuration) : null;
      const failed = !!p.RecordingStatus && p.RecordingStatus !== "completed";
      if (sid && !failed && duration !== 0) {
        const { call } = await ensureCall(tx, i.orgId, ids, now);
        const missed = await markMissed(tx, call, i.s, now, { dialStatus: "unknown" });
        await attachRecording(tx, missed, { sid: sid.slice(0, 64), url: p.RecordingUrl?.slice(0, 500) ?? null, durationSeconds: duration }, now);
      }
      return twimlHangup();
    }
    case "transcription": {
      const call = await findCall(tx, i.orgId, i.callSid);
      const text = (p.TranscriptionText ?? "").trim();
      if (call && text && (p.TranscriptionStatus ?? "completed") === "completed") await attachTranscript(tx, call, text, now);
      return twimlEmpty();
    }
    case "status": {
      const status = (p.CallStatus ?? "").trim();
      if (i.forwardLeg) {
        const call = await findCall(tx, i.orgId, i.callSid);
        if (call && status === "in-progress") await markAnswered(tx, call, now, "answered");
        return twimlEmpty();
      }
      if (!ENDED.has(status)) return twimlEmpty();
      const { call } = await ensureCall(tx, i.orgId, ids, now);
      // The call ended while it was still ringing (the caller hung up before anyone answered).
      await markMissed(tx, call, i.s, now, { dialStatus: `ended-${status}`, graceSeconds: FALLBACK_GRACE_SECONDS });
      return twimlEmpty();
    }
  }
}
