import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { auditEvents, commPreferences, inboundMessages, jobs, messageDeliveries, messages, messagingProviderEvents, organizations, people, phoneCalls, tasks, threadParticipants, threads, undeliverableAddresses } from "@/db/schema";
import { AuthzError } from "@/lib/authz/policy";
import { goLiveEnv, goLiveReadiness } from "@/lib/golive/readiness";
import { __setSmsTransport } from "@/lib/messaging/channels/sms";
import type { OutboundMessage } from "@/lib/messaging/channels/types";
import { deliverOne } from "@/lib/messaging/delivery";
import { DomainError } from "@/lib/messaging/errors";
import { recordConsent } from "@/lib/messaging/preferences";
import { ingestMessagingWebhook } from "@/lib/messaging/webhooks/ingest";
import { twilioSignature } from "@/lib/messaging/webhooks/verify";
import { fetchCallRecording, FALLBACK_GRACE_SECONDS, latestCallsByNumber, listCalls, markCallHandled, MISSED_CALL_BASIS } from "@/lib/voice/calls";
import { parseCallerId, prettyNumber } from "@/lib/voice/numbers";
import { DEFAULT_PHONE_LINE, phoneLineFrom, SAMPLE_GREETING, SAMPLE_TEXT_BACK, savePhoneLineSettings, voiceHookUrl, type VoiceHook } from "@/lib/voice/settings";
import { twimlDial, twimlVoicemail } from "@/lib/voice/twiml";
import { ingestVoiceWebhook } from "@/lib/voice/webhook";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";

let ctx: Awaited<ReturnType<typeof seedOrg>>;
let other: Awaited<ReturnType<typeof seedOrg>>;
let slug: string;
let otherSlug: string;
const tx = () => testDb();

/** Far-future instants so the delivery jobs made here are never claimed by another test file's worker. */
const T0 = new Date("2031-05-06T17:00:00Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

const TOKEN = "test-twilio-auth-token";
const BASE = "https://hub.example.test";
const FORWARD = "+18125550190";
const GYM = "+18125550000";
const KEYS = ["SMS_PROVIDER", "SMS_ACCOUNT_SID", "SMS_AUTH_TOKEN", "SMS_FROM", "DELIVERY_ENABLED", "DELIVERY_TEST_RECIPIENTS", "APP_URL"];
const saved: Record<string, string | undefined> = {};

const sid = () => `CA${randomUUID().replace(/-/g, "")}`;
const recSid = () => `RE${randomUUID().replace(/-/g, "")}`;

type HookOpts = { badSig?: boolean; noSig?: boolean; orgSlug?: string; leg?: string; now?: Date };
function hook(name: VoiceHook, params: Record<string, string>, o: HookOpts = {}) {
  const org = o.orgSlug ?? slug;
  const url = `${BASE}/api/webhooks/voice/${name}?org=${org}${o.leg ? `&leg=${o.leg}` : ""}`;
  const headers = new Headers({ "content-type": "application/x-www-form-urlencoded" });
  if (!o.noSig) headers.set("x-twilio-signature", o.badSig ? "bad" : twilioSignature(TOKEN, url, params));
  return ingestVoiceWebhook(tx(), name, { raw: new URLSearchParams(params).toString(), headers, url, orgSlug: org, leg: o.leg ?? null }, o.now ?? T0);
}
const incoming = (callSid: string, from: string, o: HookOpts = {}) => hook("incoming", { CallSid: callSid, From: from, To: GYM, CallStatus: "ringing" }, o);
const dialResult = (callSid: string, from: string, status: string, o: HookOpts = {}) => hook("dial-result", { CallSid: callSid, From: from, To: GYM, DialCallStatus: status }, o);
const callRow = async (callSid: string, orgId = ctx.orgId) => (await tx().select().from(phoneCalls).where(and(eq(phoneCalls.orgId, orgId), eq(phoneCalls.callSid, callSid))))[0];
const delivery = async (id: string | null) => (id ? (await tx().select().from(messageDeliveries).where(eq(messageDeliveries.id, id)))[0] : undefined);
/** A whole missed call: rings the forwarded line, nobody answers. */
async function missed(from: string, o: HookOpts = {}) {
  const s = sid();
  await incoming(s, from, o);
  await dialResult(s, from, "no-answer", o);
  return callRow(s, o.orgSlug === otherSlug ? other.orgId : ctx.orgId);
}

const FULL = { forwardEnabled: "on", forwardTo: "(812) 555-0190", ringSeconds: "20", voicemailEnabled: "on", greeting: "You have reached the test gym. Please leave a message.", textBackEnabled: "on", textBackMessage: "Hi from {{org_name}}. Sorry we missed you, how can we help?", textBackWindowHours: "24" };
async function configure(overrides: Record<string, string | undefined> = {}, c = ctx) {
  const rod = await viewerFor(c, "rod");
  const raw: Record<string, unknown> = { ...FULL, ...overrides };
  for (const k of Object.keys(raw)) if (raw[k] === undefined) delete raw[k];
  return savePhoneLineSettings(tx(), rod, raw);
}
const setPhone = (personKey: string, phone: string | null, c = ctx) => tx().update(people).set({ phone }).where(eq(people.id, c.people[personKey]));
const sent: OutboundMessage[] = [];
function smsOn() {
  Object.assign(process.env, { SMS_PROVIDER: "twilio", SMS_ACCOUNT_SID: "ACtest", SMS_FROM: GYM, DELIVERY_ENABLED: "true" });
  __setSmsTransport(async (m) => {
    sent.push(m);
    return { providerMessageId: `SM${randomUUID().replace(/-/g, "")}` };
  });
}
const run = (deliveryId: string) => deliverOne(tx(), deliveryId, { attempts: 1, maxAttempts: 5 });

beforeAll(async () => {
  for (const k of KEYS) saved[k] = process.env[k];
  for (const k of KEYS) delete process.env[k];
  ctx = await seedOrg();
  other = await seedOrg();
  [{ slug }] = await tx().select({ slug: organizations.slug }).from(organizations).where(eq(organizations.id, ctx.orgId));
  [{ slug: otherSlug }] = await tx().select({ slug: organizations.slug }).from(organizations).where(eq(organizations.id, other.orgId));
  process.env.SMS_AUTH_TOKEN = TOKEN;
  process.env.APP_URL = BASE;
  await configure();
});
afterEach(async () => {
  for (const k of ["SMS_PROVIDER", "SMS_ACCOUNT_SID", "SMS_FROM", "DELIVERY_ENABLED", "DELIVERY_TEST_RECIPIENTS"]) delete process.env[k];
  __setSmsTransport(null);
  sent.length = 0;
  vi.unstubAllGlobals();
  await configure();
});
afterAll(async () => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await closeTestDb();
});

describe("caller ID and TwiML (pure)", () => {
  it("accepts only textable North American numbers", () => {
    expect(parseCallerId("+18125550101")).toEqual({ ok: true, e164: "+18125550101" });
    expect(parseCallerId("(812) 555-0101")).toEqual({ ok: true, e164: "+18125550101" });
    for (const bad of [null, "", "anonymous", "Restricted", "+266696687", "+7378742833", "+86282452253", "+18005550100", "+19005550100", "+441632960123", "+1812555010", "+11125550101", "client:someone"]) {
      expect(parseCallerId(bad).ok, String(bad)).toBe(false);
    }
    expect(prettyNumber("+18125550101")).toBe("(812) 555-0101");
    expect(prettyNumber(null)).toBe("Hidden number");
  });

  it("escapes everything it puts into TwiML", () => {
    const v = twimlVoicemail({ greeting: `Tom & Jerry's <gym> "open"`, maxSeconds: 120, recordingUrl: "https://x.test/r?org=a&b=1", transcriptionUrl: null });
    expect(v).toContain("Tom &amp; Jerry&apos;s &lt;gym&gt; &quot;open&quot;");
    expect(v).toContain('action="https://x.test/r?org=a&amp;b=1"');
    expect(v).not.toContain("transcribe");
    expect(twimlDial({ to: "+18125550190", timeoutSeconds: 20, actionUrl: "https://x.test/a", legStatusUrl: "https://x.test/s?leg=forward" })).toContain("<Number");
  });
});

describe("signature and configuration", () => {
  it("rejects unsigned and badly signed requests and records them; nothing is created", async () => {
    const s = sid();
    const none = await incoming(s, "+18125550111", { noSig: true });
    expect(none.httpStatus).toBe(401);
    const bad = await incoming(s, "+18125550111", { badSig: true });
    expect(bad.httpStatus).toBe(401);
    expect(await callRow(s)).toBeUndefined();
    const rejected = await tx().select().from(messagingProviderEvents).where(and(eq(messagingProviderEvents.kind, "voice-incoming"), eq(messagingProviderEvents.status, "rejected")));
    expect(rejected.length).toBeGreaterThanOrEqual(2);
    expect(rejected.every((r) => r.signatureVerified === false)).toBe(true);
  });

  it("answers 503 when the auth token is not set (never trusts an unverifiable request)", async () => {
    delete process.env.SMS_AUTH_TOKEN;
    try {
      const s = sid();
      const res = await incoming(s, "+18125550111");
      expect(res.httpStatus).toBe(503);
      expect(await callRow(s)).toBeUndefined();
    } finally {
      process.env.SMS_AUTH_TOKEN = TOKEN;
    }
  });

  it("a signature for one URL does not verify another (the org and step are part of what is signed)", async () => {
    const s = sid();
    const params = { CallSid: s, From: "+18125550111", To: GYM };
    const signedFor = `${BASE}/api/webhooks/voice/incoming?org=${slug}`;
    const headers = new Headers({ "x-twilio-signature": twilioSignature(TOKEN, signedFor, params) });
    const res = await ingestVoiceWebhook(tx(), "dial-result", { raw: new URLSearchParams(params).toString(), headers, url: `${BASE}/api/webhooks/voice/dial-result?org=${slug}`, orgSlug: slug }, T0);
    expect(res.httpStatus).toBe(401);
  });

  it("an unknown organization gets a spoken closing message and no call record", async () => {
    const s = sid();
    const res = await incoming(s, "+18125550111", { orgSlug: "no-such-org" });
    expect(res.httpStatus).toBe(200);
    expect(res.body).toContain("<Say>");
    expect(res.body).not.toContain("<Dial");
    expect(await tx().select().from(phoneCalls).where(eq(phoneCalls.callSid, s))).toHaveLength(0);
  });

  it("the route handler verifies against APP_URL + path and answers with TwiML; unknown steps 404", async () => {
    const { POST } = await import("@/app/api/webhooks/voice/[hook]/route");
    const s = sid();
    const params = { CallSid: s, From: "+18125550112", To: GYM };
    const path = `/api/webhooks/voice/incoming?org=${slug}`;
    const req = new Request(`http://127.0.0.1:3170${path}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": twilioSignature(TOKEN, `${BASE}${path}`, params) },
      body: new URLSearchParams(params).toString(),
    });
    const res = await POST(req, { params: Promise.resolve({ hook: "incoming" }) });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/xml");
    expect(await res.text()).toContain("<Dial");
    const unsigned = await POST(new Request(`http://127.0.0.1:3170${path}`, { method: "POST", body: new URLSearchParams(params).toString() }), { params: Promise.resolve({ hook: "incoming" }) });
    expect(unsigned.status).toBe(401);
    const nf = await POST(new Request("http://127.0.0.1:3170/api/webhooks/voice/nope", { method: "POST", body: "" }), { params: Promise.resolve({ hook: "nope" }) });
    expect(nf.status).toBe(404);
  });
});

describe("answered, missed and voicemail", () => {
  it("rings the forwarded line with the configured timeout; an answered call is logged with no task and no text", async () => {
    const s = sid();
    const res = await incoming(s, "+1 812 555 0101");
    expect(res.contentType).toBe("text/xml");
    expect(res.body).toContain(`<Dial timeout="20"`);
    expect(res.body).toContain(`>${FORWARD}</Number>`);
    expect(res.body).toContain(`action="${voiceHookUrl("dial-result", slug, BASE)}"`);
    expect(res.body).toContain("leg=forward");
    let c = await callRow(s);
    expect(c).toMatchObject({ outcome: "ringing", fromKey: "+18125550101", matchedPersonId: ctx.people.alex_parker, forwardedTo: FORWARD });

    const done = await dialResult(s, "+18125550101", "completed");
    expect(done.body).toContain("<Hangup/>");
    expect(done.body).not.toContain("<Record");
    c = await callRow(s);
    expect(c).toMatchObject({ outcome: "answered", textBackStatus: null, taskId: null, threadId: null });
    expect(await tx().select().from(tasks).where(and(eq(tasks.orgId, ctx.orgId), eq(tasks.relatedId, c.id)))).toHaveLength(0);
    // Answered calls are not in the to-do list.
    const erin = await viewerFor(ctx, "erin");
    expect((await listCalls(tx(), erin, "todo")).some((r) => r.id === c.id)).toBe(false);
    expect((await listCalls(tx(), erin, "all")).some((r) => r.id === c.id)).toBe(true);
  });

  it("the forwarded leg answering marks the call answered; the later 'call ended' notice changes nothing", async () => {
    const s = sid();
    await incoming(s, "+18125550113");
    await hook("status", { CallSid: sid(), ParentCallSid: s, CallStatus: "in-progress" }, { leg: "forward" });
    expect((await callRow(s)).outcome).toBe("answered");
    await hook("status", { CallSid: s, From: "+18125550113", To: GYM, CallStatus: "completed" });
    const c = await callRow(s);
    expect(c).toMatchObject({ outcome: "answered", textBackStatus: null });
  });

  it("an unanswered call plays the greeting and records; it is logged as missed with one task and one queued text", async () => {
    const s = sid();
    const from = "+18125550114";
    await incoming(s, from);
    const res = await dialResult(s, from, "no-answer");
    expect(res.body).toContain("<Say>You have reached the test gym. Please leave a message.</Say>");
    expect(res.body).toContain(`<Record maxLength="120"`);
    expect(res.body).toContain(`action="${voiceHookUrl("recording", slug, BASE)}"`);
    const c = await callRow(s);
    expect(c).toMatchObject({ outcome: "missed", dialStatus: "no-answer", textBackStatus: "queued", matchedPersonId: null, matchNote: "No one on file has this number" });
    const [task] = await tx().select().from(tasks).where(eq(tasks.id, c.taskId!));
    expect(task).toMatchObject({ title: "Missed call from (812) 555-0114", status: "open", relatedType: "phone_call", relatedId: c.id, source: "phone_line", assigneeUserId: ctx.users.erin });
    const d = (await delivery(c.textBackDeliveryId))!;
    expect(d).toMatchObject({ channel: "sms", address: from, status: "queued", basis: MISSED_CALL_BASIS, recipientPersonId: null });
    const [m] = await tx().select().from(messages).where(eq(messages.id, d.messageId));
    expect(m.body).toMatch(/^Hi from .+\. Sorry we missed you, how can we help\?$/);
    expect(m.body).not.toContain("{{");
    expect(m.campaignId).toBeNull();
    const [job] = await tx().select().from(jobs).where(eq(jobs.dedupeKey, `messaging.deliver:${d.id}`));
    expect(job).toMatchObject({ type: "messaging.deliver", status: "pending" });
    expect(job.runAt.getTime()).toBe(T0.getTime()); // not held for quiet hours
    const [a] = await tx().select().from(auditEvents).where(and(eq(auditEvents.action, "voice.text_back_queued"), eq(auditEvents.entityId, c.id)));
    expect(a.summary).toContain("one-time reply");
    expect((a.after as { basis: string }).basis).toBe(MISSED_CALL_BASIS);
  });

  it("a recording turns a missed call into a voicemail; the transcript is stored when one arrives", async () => {
    const s = sid();
    const from = "+18125550115";
    await incoming(s, from);
    await dialResult(s, from, "busy");
    const r = recSid();
    const rec = { CallSid: s, From: from, To: GYM, RecordingSid: r, RecordingUrl: `https://api.twilio.example/Recordings/${r}`, RecordingDuration: "17" };
    const res = await hook("recording", rec);
    expect(res.body).toContain("<Hangup/>");
    await hook("recording", { ...rec, RecordingStatus: "completed" }); // the status callback for the same recording
    let c = await callRow(s);
    expect(c).toMatchObject({ outcome: "voicemail", recordingSid: r, recordingDurationSeconds: 17, transcript: null });
    const [task] = await tx().select().from(tasks).where(eq(tasks.id, c.taskId!));
    expect(task.title).toBe("Voicemail from (812) 555-0115");
    expect(await tx().select().from(tasks).where(and(eq(tasks.orgId, ctx.orgId), eq(tasks.relatedId, c.id)))).toHaveLength(1);

    await hook("transcription", { CallSid: s, RecordingSid: r, TranscriptionStatus: "failed", TranscriptionText: "" });
    expect((await callRow(s)).transcript).toBeNull();
    await hook("transcription", { CallSid: s, RecordingSid: r, TranscriptionStatus: "completed", TranscriptionText: "  Hi, calling about summer camps.  " });
    c = await callRow(s);
    expect(c.transcript).toBe("Hi, calling about summer camps.");
    // An empty or failed recording changes nothing.
    const s2 = sid();
    await incoming(s2, "+18125550116");
    await dialResult(s2, "+18125550116", "no-answer");
    await hook("recording", { CallSid: s2, RecordingSid: recSid(), RecordingDuration: "0" });
    await hook("recording", { CallSid: s2, RecordingSid: recSid(), RecordingDuration: "9", RecordingStatus: "failed" });
    expect(await callRow(s2)).toMatchObject({ outcome: "missed", recordingSid: null });
  });

  it("asks for a transcript only when that setting is on", async () => {
    let res = await dialResult(sid(), "+18125550117", "no-answer");
    expect(res.body).not.toContain("transcribe");
    await configure({ transcribe: "on" });
    res = await dialResult(sid(), "+18125550118", "no-answer");
    expect(res.body).toContain(`transcribe="true" transcribeCallback="${voiceHookUrl("transcription", slug, BASE)}"`);
  });
});

describe("idempotent retries", () => {
  it("a retried webhook never makes a second call record, task, conversation or text", async () => {
    const s = sid();
    const from = "+18125550120";
    const a = await incoming(s, from);
    const b = await incoming(s, from);
    expect(b.body).toBe(a.body);
    const x = await dialResult(s, from, "no-answer");
    const y = await dialResult(s, from, "no-answer");
    const z = await dialResult(s, from, "no-answer", { now: at(1) });
    expect(y.body).toBe(x.body);
    expect(z.body).toBe(x.body);
    await hook("status", { CallSid: s, From: from, To: GYM, CallStatus: "completed" });
    const rows = await tx().select().from(phoneCalls).where(and(eq(phoneCalls.orgId, ctx.orgId), eq(phoneCalls.callSid, s)));
    expect(rows).toHaveLength(1);
    const c = rows[0];
    expect(await tx().select().from(tasks).where(and(eq(tasks.orgId, ctx.orgId), eq(tasks.relatedId, c.id)))).toHaveLength(1);
    expect(await tx().select().from(messageDeliveries).where(and(eq(messageDeliveries.address, from), eq(messageDeliveries.basis, MISSED_CALL_BASIS)))).toHaveLength(1);
    expect(await tx().select().from(threads).where(and(eq(threads.orgId, ctx.orgId), eq(threads.subject, "Missed call from (812) 555-0120")))).toHaveLength(1);
    expect(await tx().select().from(jobs).where(and(eq(jobs.orgId, ctx.orgId), sql`${jobs.payload}->>'deliveryId' = ${c.textBackDeliveryId}`))).toHaveLength(1);
    // Retrying the incoming step after the call was closed answers with voicemail, not a second ring.
    expect((await incoming(s, from)).body).not.toContain("<Dial");
  });
});

describe("line off, voicemail off, loop guard", () => {
  it("goes straight to voicemail when forwarding is off or has no number", async () => {
    await configure({ forwardEnabled: undefined });
    const s = sid();
    const res = await incoming(s, "+18125550121");
    expect(res.body).not.toContain("<Dial");
    expect(res.body).toContain("<Record");
    expect(await callRow(s)).toMatchObject({ outcome: "missed", dialStatus: "not-forwarded", forwardedTo: null, textBackStatus: "queued" });
  });

  it("says a short closing message and hangs up when voicemail is off too", async () => {
    await configure({ forwardEnabled: undefined, voicemailEnabled: undefined });
    const res = await incoming(sid(), "+18125550122");
    expect(res.body).toContain("<Say>");
    expect(res.body).toContain("<Hangup/>");
    expect(res.body).not.toContain("<Record");
    expect(res.body).not.toContain("<Dial");
  });

  it("with nothing saved yet the defaults apply: voicemail only, no text", async () => {
    await tx().update(organizations).set({ settings: sql`${organizations.settings} - 'phoneLine'` }).where(eq(organizations.id, ctx.orgId));
    const s = sid();
    const res = await incoming(s, "+18125550123");
    expect(res.body).toContain("<Record");
    expect(res.body).not.toContain("{{");
    expect(await callRow(s)).toMatchObject({ outcome: "missed", textBackStatus: "skipped", textBackReason: "The missed-call text is turned off", textBackDeliveryId: null });
  });

  it("never dials the number the call came from", async () => {
    const s = sid();
    const res = await incoming(s, FORWARD);
    expect(res.body).not.toContain("<Dial");
    expect(res.body).toContain("<Record");
    const c = await callRow(s);
    expect(c).toMatchObject({ outcome: "missed", dialStatus: "not-forwarded-own-number", forwardedTo: null, textBackStatus: "skipped", textBackReason: "The call came from the number calls are forwarded to" });
    expect(c.textBackDeliveryId).toBeNull();
  });

  it("does not text the gym's own number", async () => {
    const c = await missed(GYM);
    expect(c).toMatchObject({ textBackStatus: "skipped", textBackReason: "The call came from the gym's own number" });
  });
});

describe("missed-call text: who is never texted", () => {
  it("hidden, missing, foreign and toll-free caller IDs get no text", async () => {
    for (const [from, reason] of [
      ["anonymous", "The caller hid their number"],
      ["", "The caller's number was not sent"],
      ["+266696687", "The caller hid their number"],
      ["+18005550100", "Toll-free and premium numbers are not texted"],
      ["+441632960123", "Not a United States or Canada number, so it is not texted"],
    ] as const) {
      const c = await missed(from);
      expect(c, from).toMatchObject({ outcome: "missed", fromKey: null, matchedPersonId: null, textBackStatus: "skipped", textBackReason: reason, textBackDeliveryId: null, threadId: null });
      expect(c.taskId, from).not.toBeNull(); // staff still hear about the call
    }
  });

  it("a number whose person said STOP is not texted, and START allows it again", async () => {
    const from = "+18125550124";
    await setPhone("sam_rivera", "+1 (812) 555-0124");
    await recordConsent(tx(), { orgId: ctx.orgId, personId: ctx.people.sam_rivera, channel: "sms", consent: "opted_out", source: "sms_keyword", detail: "Replied STOP" });
    const c = await missed(from);
    expect(c).toMatchObject({ matchedPersonId: ctx.people.sam_rivera, textBackStatus: "skipped", textBackReason: "This number opted out of texts", textBackDeliveryId: null });
    await recordConsent(tx(), { orgId: ctx.orgId, personId: ctx.people.sam_rivera, channel: "sms", consent: "opted_in", source: "sms_keyword", detail: "Replied START" });
    expect(await missed(from, { now: at(5) })).toMatchObject({ textBackStatus: "queued" });
  });

  it("STOP by any person sharing the number blocks the text, even when the caller is ambiguous", async () => {
    const from = "+18125550125";
    await setPhone("casey_nguyen", from); // seeded as opted out of texts
    await setPhone("chris_parker", from);
    const c = await missed(from);
    expect(c).toMatchObject({ matchedPersonId: null, matchNote: "2 people on file share this number", textBackStatus: "skipped", textBackReason: "This number opted out of texts" });
    await setPhone("chris_parker", "+1 812 555 0199");
  });

  it("STOP from a number that is not on file is remembered for the number", async () => {
    const from = "+18125550126";
    const smsHook = (body: string) => {
      const params = { MessageSid: `SM${randomUUID().replace(/-/g, "")}`, From: from, To: GYM, Body: body };
      const url = `${BASE}/api/webhooks/messaging/twilio-sms?org=${slug}`;
      return ingestMessagingWebhook(tx(), "twilio-sms", { raw: new URLSearchParams(params).toString(), headers: new Headers({ "x-twilio-signature": twilioSignature(TOKEN, url, params) }), url, orgSlug: slug });
    };
    await smsHook("STOP");
    await smsHook("STOP");
    expect(await tx().select().from(undeliverableAddresses).where(and(eq(undeliverableAddresses.orgId, ctx.orgId), eq(undeliverableAddresses.reason, "sms_stop")))).toHaveLength(1);
    const c = await missed(from);
    expect(c).toMatchObject({ textBackStatus: "skipped", textBackReason: "This number opted out of texts (STOP) or cannot receive them", textBackDeliveryId: null });
    // The same number in another organization is not affected.
    await configure({}, other);
    expect(await missed(from, { orgSlug: otherSlug })).toMatchObject({ orgId: other.orgId, textBackStatus: "queued" });
    await smsHook("START");
    expect(await missed(from, { now: at(5) })).toMatchObject({ textBackStatus: "queued" });
  });

  it("an opt-out that arrives after the text was queued still stops it at send time", async () => {
    const from = "+18125550127";
    await setPhone("dana_brooks", from);
    const c = await missed(from);
    expect(c.textBackStatus).toBe("queued");
    await recordConsent(tx(), { orgId: ctx.orgId, personId: ctx.people.dana_brooks, channel: "sms", consent: "opted_out", source: "sms_keyword", detail: "Replied STOP" });
    smsOn();
    expect(await run(c.textBackDeliveryId!)).toEqual({ status: "suppressed" });
    expect(sent).toHaveLength(0);
    expect(await delivery(c.textBackDeliveryId)).toMatchObject({ status: "suppressed", statusReason: "This number opted out of texts before sending" });
  });

  it("a minor athlete's own number is not texted directly", async () => {
    const from = "+18125550128";
    await setPhone("maya_parker", from);
    const c = await missed(from);
    expect(c).toMatchObject({ matchedPersonId: ctx.people.maya_parker, textBackStatus: "skipped", textBackReason: "This number belongs to a minor athlete, who is not texted directly" });
    await setPhone("maya_parker", null);
  });

  it("the consent rules for every other text are unchanged: no opt-in, no SMS", async () => {
    const from = "+18125550129";
    await setPhone("jordan_parker", from); // SMS consent unknown
    const c = await missed(from);
    const d = (await delivery(c.textBackDeliveryId))!;
    // The same person, the same number, an ordinary message: still suppressed without opt-in.
    const [plain] = await tx().insert(messageDeliveries).values({ messageId: d.messageId, recipientPersonId: ctx.people.jordan_parker, channel: "sms", address: from, status: "queued" }).returning();
    smsOn();
    expect(await run(plain.id)).toEqual({ status: "suppressed" });
    expect(await run(d.id)).toEqual({ status: "sent" });
    expect(sent).toHaveLength(1);
    await setPhone("jordan_parker", "+1 812 555 0102");
  });
});

describe("one text per number per window", () => {
  it("a second missed call inside the window gets no second text; after the window it does", async () => {
    const from = "+18125550130";
    const first = await missed(from);
    expect(first).toMatchObject({ textBackStatus: "queued" });
    expect(first.textBackUntil!.getTime() - first.textBackAt!.getTime()).toBe(24 * 3_600_000);
    const second = await missed(from, { now: at(60) });
    expect(second).toMatchObject({ outcome: "missed", textBackStatus: "skipped", textBackReason: "This number was already texted in the last 24 hours", textBackDeliveryId: null, threadId: null });
    expect(second.taskId).not.toBeNull();
    const edge = await missed(from, { now: at(24 * 60 - 1) });
    expect(edge.textBackStatus).toBe("skipped");
    const later = await missed(from, { now: at(24 * 60) });
    expect(later.textBackStatus).toBe("queued");
    expect(await tx().select().from(messageDeliveries).where(and(eq(messageDeliveries.address, from), eq(messageDeliveries.basis, MISSED_CALL_BASIS)))).toHaveLength(2);
  });

  it("the window length is the saved setting", async () => {
    await configure({ textBackWindowHours: "2" });
    const from = "+18125550131";
    expect((await missed(from)).textBackStatus).toBe("queued");
    expect(await missed(from, { now: at(119) })).toMatchObject({ textBackStatus: "skipped", textBackReason: "This number was already texted in the last 2 hours" });
    expect((await missed(from, { now: at(121) })).textBackStatus).toBe("queued");
  });

  it("the database itself refuses an overlapping window (not only the code path)", async () => {
    const from = "+18125550132";
    const first = await missed(from);
    const s = sid();
    await incoming(s, from, { now: at(10) });
    const c = await callRow(s);
    const overlap = tx().update(phoneCalls).set({ textBackAt: at(10), textBackUntil: at(70) }).where(eq(phoneCalls.id, c.id));
    await expect(overlap).rejects.toMatchObject({ cause: { code: "23P01" } });
    // The same range for a different number, or in another organization, is fine.
    await tx().update(phoneCalls).set({ textBackAt: first.textBackUntil, textBackUntil: at(48 * 60) }).where(eq(phoneCalls.id, c.id));
    await tx().update(phoneCalls).set({ textBackAt: null, textBackUntil: null }).where(eq(phoneCalls.id, c.id));
  });
});

describe("delivery goes through the normal SMS channel", () => {
  it("without provider settings the text is recorded as not configured and nothing is sent", async () => {
    const c = await missed("+18125550133");
    expect(await run(c.textBackDeliveryId!)).toEqual({ status: "not_configured" });
    const d = (await delivery(c.textBackDeliveryId))!;
    expect(d.status).toBe("not_configured");
    expect(d.providerMessageId).toBeNull();
    const erin = await viewerFor(ctx, "erin");
    const row = (await listCalls(tx(), erin, "todo")).find((r) => r.id === c.id)!;
    expect(row).toMatchObject({ textBackStatus: "queued", deliveryStatus: "not_configured" });
  });

  it("DELIVERY_ENABLED=false keeps it unsent even with a provider set", async () => {
    const c = await missed("+18125550134");
    smsOn();
    process.env.DELIVERY_ENABLED = "false";
    expect(await run(c.textBackDeliveryId!)).toEqual({ status: "not_configured" });
    expect(sent).toHaveLength(0);
  });

  it("DELIVERY_TEST_RECIPIENTS redirects it like any other text", async () => {
    const c = await missed("+18125550135");
    smsOn();
    process.env.DELIVERY_TEST_RECIPIENTS = "qa@example.test,+18125550191";
    expect(await run(c.textBackDeliveryId!)).toEqual({ status: "test_redirected" });
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("+18125550191");
    expect(sent[0].body).toContain("[TEST");
    expect(await delivery(c.textBackDeliveryId)).toMatchObject({ status: "test_redirected", address: "+18125550135" });
  });

  it("when configured it is sent once to the caller's number", async () => {
    const c = await missed("+18125550136");
    smsOn();
    expect(await run(c.textBackDeliveryId!)).toEqual({ status: "sent" });
    expect(await run(c.textBackDeliveryId!)).toEqual({ skipped: "sent" });
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("+18125550136");
  });
});

describe("replies thread", () => {
  const reply = (from: string, body: string) => {
    const params = { MessageSid: `SM${randomUUID().replace(/-/g, "")}`, From: from, To: GYM, Body: body };
    const url = `${BASE}/api/webhooks/messaging/twilio-sms?org=${slug}`;
    return ingestMessagingWebhook(tx(), "twilio-sms", { raw: new URLSearchParams(params).toString(), headers: new Headers({ "x-twilio-signature": twilioSignature(TOKEN, url, params) }), url, orgSlug: slug });
  };

  it("a known person's reply lands in the missed-call conversation staff can see", async () => {
    const from = "+18125550140";
    await setPhone("alex_parker", from);
    const c = await missed(from);
    expect(c).toMatchObject({ matchedPersonId: ctx.people.alex_parker, matchedLeadId: null, textBackStatus: "queued" });
    const [t] = await tx().select().from(threads).where(eq(threads.id, c.threadId!));
    expect(t).toMatchObject({ kind: "family", subject: "Missed call from Alex Parker", athleteId: null, orgId: ctx.orgId });
    const parts = await tx().select().from(threadParticipants).where(eq(threadParticipants.threadId, t.id));
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ personId: ctx.people.alex_parker, role: "guardian" });
    smsOn();
    await run(c.textBackDeliveryId!);
    await reply(from, "Yes please, do you have camps in July?");
    const [inb] = await tx().select().from(inboundMessages).where(and(eq(inboundMessages.orgId, ctx.orgId), eq(inboundMessages.body, "Yes please, do you have camps in July?")));
    expect(inb).toMatchObject({ status: "threaded", threadId: c.threadId, matchedPersonId: ctx.people.alex_parker });
    const msgs = await tx().select().from(messages).where(eq(messages.threadId, c.threadId!));
    expect(msgs).toHaveLength(2);
    await setPhone("alex_parker", "+1 812 555 0101");
  });

  it("a lead's reply lands in a lead conversation tied to that lead", async () => {
    const from = "+18125550177"; // Morgan Ellery, a seeded lead
    const c = await missed(from);
    expect(c.matchedLeadId).toBe(ctx.extra.crm.lead_new_adult);
    expect(c.matchedPersonId).not.toBeNull();
    const [t] = await tx().select().from(threads).where(eq(threads.id, c.threadId!));
    expect(t).toMatchObject({ kind: "lead", leadId: ctx.extra.crm.lead_new_adult });
    const [p] = await tx().select().from(threadParticipants).where(eq(threadParticipants.threadId, t.id));
    expect(p.role).toBe("lead_contact");
    smsOn();
    await run(c.textBackDeliveryId!);
    await reply(from, "Thursday works for me");
    const [inb] = await tx().select().from(inboundMessages).where(and(eq(inboundMessages.orgId, ctx.orgId), eq(inboundMessages.body, "Thursday works for me")));
    expect(inb).toMatchObject({ status: "threaded", threadId: c.threadId });
  });

  it("an unknown number's reply waits in the unmatched queue with the call as context", async () => {
    const from = "+18125550141";
    const c = await missed(from);
    const [t] = await tx().select().from(threads).where(eq(threads.id, c.threadId!));
    expect(t).toMatchObject({ kind: "lead", leadId: null });
    expect(await tx().select().from(threadParticipants).where(eq(threadParticipants.threadId, t.id))).toHaveLength(0);
    smsOn();
    await run(c.textBackDeliveryId!);
    await reply(from, "Who is this?");
    const [inb] = await tx().select().from(inboundMessages).where(and(eq(inboundMessages.orgId, ctx.orgId), eq(inboundMessages.body, "Who is this?")));
    expect(inb).toMatchObject({ status: "unmatched", reason: "Sender not recognized", threadId: null, matchedPersonId: null });
    const erin = await viewerFor(ctx, "erin");
    const context = await latestCallsByNumber(tx(), erin, [inb.fromAddress, "not a number"]);
    expect(context.get(from)).toMatchObject({ id: c.id, outcome: "missed", threadId: c.threadId });
    // Another organization never sees this call as context.
    expect((await latestCallsByNumber(tx(), await viewerFor(other, "erin"), [from])).size).toBe(0);
  });
});

describe("call ended while it was still ringing (fallback)", () => {
  it("closes the call as missed and holds the text briefly", async () => {
    const s = sid();
    const from = "+18125550142";
    await incoming(s, from);
    await hook("status", { CallSid: s, From: from, To: GYM, CallStatus: "in-progress" });
    expect((await callRow(s)).outcome).toBe("ringing");
    await hook("status", { CallSid: s, From: from, To: GYM, CallStatus: "completed" });
    const c = await callRow(s);
    expect(c).toMatchObject({ outcome: "missed", dialStatus: "ended-completed", textBackStatus: "queued" });
    const [job] = await tx().select().from(jobs).where(eq(jobs.dedupeKey, `messaging.deliver:${c.textBackDeliveryId}`));
    expect(job.runAt.getTime()).toBe(T0.getTime() + FALLBACK_GRACE_SECONDS * 1000);
  });

  it("if the ring result then says the call was answered, the unsent text is cancelled and the window is released", async () => {
    const s = sid();
    const from = "+18125550143";
    await incoming(s, from);
    await hook("status", { CallSid: s, From: from, To: GYM, CallStatus: "completed" });
    const before = await callRow(s);
    await dialResult(s, from, "completed");
    const c = await callRow(s);
    expect(c).toMatchObject({ outcome: "answered", textBackStatus: "cancelled", textBackAt: null, textBackUntil: null });
    expect(await delivery(before.textBackDeliveryId)).toMatchObject({ status: "suppressed" });
    smsOn();
    expect(await run(before.textBackDeliveryId!)).toEqual({ skipped: "suppressed" });
    expect(sent).toHaveLength(0);
    const [task] = await tx().select().from(tasks).where(eq(tasks.id, before.taskId!));
    expect(task.status).toBe("cancelled");
    // A later real missed call from the same number can still be texted.
    expect((await missed(from, { now: at(3) })).textBackStatus).toBe("queued");
  });

  it("a text that already went out is left as it is", async () => {
    const s = sid();
    const from = "+18125550144";
    await incoming(s, from);
    await hook("status", { CallSid: s, From: from, To: GYM, CallStatus: "completed" });
    const before = await callRow(s);
    smsOn();
    await run(before.textBackDeliveryId!);
    await dialResult(s, from, "completed");
    expect(await callRow(s)).toMatchObject({ outcome: "missed", textBackStatus: "queued" });
    expect(await delivery(before.textBackDeliveryId)).toMatchObject({ status: "sent" });
  });
});

describe("staff: calls list, mark handled, recording", () => {
  it("lists missed calls and voicemails newest first, never exposing the provider's recording address", async () => {
    const a = await missed("+18125550145", { now: at(200) });
    const b = await missed("+18125550146", { now: at(201) });
    const r = recSid();
    await hook("recording", { CallSid: b.callSid, RecordingSid: r, RecordingUrl: "https://api.twilio.example/secret-location", RecordingDuration: "8" }, { now: at(202) });
    const erin = await viewerFor(ctx, "erin");
    const rows = await listCalls(tx(), erin, "todo");
    const ia = rows.findIndex((x) => x.id === a.id);
    const ib = rows.findIndex((x) => x.id === b.id);
    expect(ib).toBeGreaterThanOrEqual(0);
    expect(ib).toBeLessThan(ia);
    expect(rows[ib]).toMatchObject({ outcome: "voicemail", hasRecording: true, recordingDurationSeconds: 8, caller: "(812) 555-0146" });
    expect(JSON.stringify(rows)).not.toContain("secret-location");
    expect(JSON.stringify(rows)).not.toContain(r);
    for (let i = 1; i < rows.length; i++) expect(rows[i - 1].startedAt.getTime()).toBeGreaterThanOrEqual(rows[i].startedAt.getTime());
  });

  it("mark handled records who and when, completes the task, and is audited; it cannot be done twice", async () => {
    const c = await missed("+18125550147");
    const erin = await viewerFor(ctx, "erin");
    await markCallHandled(tx(), erin, c.id, at(30));
    const after = await callRow(c.callSid);
    expect(after.handledByUserId).toBe(erin.userId);
    expect(after.handledAt!.getTime()).toBe(at(30).getTime());
    const [task] = await tx().select().from(tasks).where(eq(tasks.id, c.taskId!));
    expect(task).toMatchObject({ status: "done", completedBy: erin.userId });
    const audits = await tx().select().from(auditEvents).where(and(eq(auditEvents.action, "voice.call_handled"), eq(auditEvents.entityId, c.id)));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorUserId: erin.userId, orgId: ctx.orgId });
    await expect(markCallHandled(tx(), erin, c.id)).rejects.toThrow(DomainError);
    expect((await listCalls(tx(), erin, "todo")).some((x) => x.id === c.id)).toBe(false);
    const handled = (await listCalls(tx(), erin, "handled")).find((x) => x.id === c.id)!;
    expect(handled.handledBy).toBeTruthy();
  });

  it("the recording is fetched on the server with the server's credentials, only when configured", async () => {
    const c = await missed("+18125550148");
    const r = recSid();
    await hook("recording", { CallSid: c.callSid, RecordingSid: r, RecordingUrl: "https://evil.example/steal", RecordingDuration: "5" });
    const erin = await viewerFor(ctx, "erin");
    const calls: { url: string; auth: string | null }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { "content-type": "audio/mpeg" } });
    });
    // Not configured (no account id): honest state, no request made.
    expect(await fetchCallRecording(tx(), erin, c.id)).toEqual({ status: "not_configured", missing: ["SMS_ACCOUNT_SID"] });
    expect(calls).toHaveLength(0);

    process.env.SMS_ACCOUNT_SID = "ACtest";
    const ok = await fetchCallRecording(tx(), erin, c.id);
    expect(ok.status).toBe("ok");
    if (ok.status === "ok") expect(new Uint8Array(ok.body)).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(calls).toHaveLength(1);
    // Built from the recording id, never from the address the webhook supplied.
    expect(calls[0].url).toBe(`https://api.twilio.com/2010-04-01/Accounts/ACtest/Recordings/${r}.mp3`);
    expect(calls[0].auth).toBe(`Basic ${Buffer.from(`ACtest:${TOKEN}`).toString("base64")}`);
    expect(await tx().select().from(auditEvents).where(and(eq(auditEvents.action, "voice.recording_played"), eq(auditEvents.entityId, c.id)))).toHaveLength(1);

    vi.stubGlobal("fetch", async () => new Response("gone", { status: 404 }));
    expect(await fetchCallRecording(tx(), erin, c.id)).toMatchObject({ status: "unavailable" });
    // A call with no recording, and a recording id that is not one.
    const none = await missed("+18125550149");
    expect(await fetchCallRecording(tx(), erin, none.id)).toEqual({ status: "none" });
    await tx().update(phoneCalls).set({ recordingSid: "../../Accounts/other" }).where(eq(phoneCalls.id, none.id));
    expect(await fetchCallRecording(tx(), erin, none.id)).toMatchObject({ status: "unavailable" });
  });
});

describe("authorization and organization isolation", () => {
  it("only owner, admin and operations see calls; only owner and admin change settings", async () => {
    const c = await missed("+18125550151");
    await hook("recording", { CallSid: c.callSid, RecordingSid: recSid(), RecordingDuration: "5" });
    process.env.SMS_ACCOUNT_SID = "ACtest";
    vi.stubGlobal("fetch", async () => new Response(new Uint8Array([9]), { status: 200 }));
    const expectations: Record<string, { calls: boolean; settings: boolean }> = {
      rod: { calls: true, settings: true },
      erin: { calls: true, settings: false },
      marcus: { calls: false, settings: false },
      tess: { calls: false, settings: false },
      alex: { calls: false, settings: false },
      jordan: { calls: false, settings: false },
      chris: { calls: false, settings: false },
      sam: { calls: false, settings: false },
      casey: { calls: false, settings: false },
      dana: { calls: false, settings: false },
      maya: { calls: false, settings: false },
      kiosk: { calls: false, settings: false },
    };
    for (const [key, want] of Object.entries(expectations)) {
      const v = await viewerFor(ctx, key);
      if (want.calls) {
        expect((await listCalls(tx(), v, "all")).some((r) => r.id === c.id), key).toBe(true);
        expect((await fetchCallRecording(tx(), v, c.id)).status, key).toBe("ok");
        expect((await latestCallsByNumber(tx(), v, ["+18125550151"])).size, key).toBe(1);
      } else {
        await expect(listCalls(tx(), v, "all"), key).rejects.toThrow(AuthzError);
        await expect(fetchCallRecording(tx(), v, c.id), key).rejects.toThrow(AuthzError);
        await expect(markCallHandled(tx(), v, c.id), key).rejects.toThrow(AuthzError);
        await expect(latestCallsByNumber(tx(), v, ["+18125550151"]), key).rejects.toThrow(AuthzError);
      }
      if (want.settings) await savePhoneLineSettings(tx(), v, FULL);
      else await expect(savePhoneLineSettings(tx(), v, { ...FULL, forwardTo: "+18125550192" }), key).rejects.toThrow(AuthzError);
    }
    // Nobody without the right changed anything.
    const [org] = await tx().select().from(organizations).where(eq(organizations.id, ctx.orgId));
    expect(phoneLineFrom(org.settings).forwardTo).toBe(FORWARD);
    expect((await callRow(c.callSid)).handledAt).toBeNull();
    // A coach does not see the missed-call conversation in the inbox either.
    const { listThreadsForStaff } = await import("@/lib/messaging/threads");
    expect((await listThreadsForStaff(tx(), await viewerFor(ctx, "marcus"))).some((t) => t.id === c.threadId)).toBe(false);
    expect((await listThreadsForStaff(tx(), await viewerFor(ctx, "erin"))).some((t) => t.id === c.threadId)).toBe(true);
  });

  it("calls, matches, windows and settings never cross organizations", async () => {
    await configure({ forwardTo: "+18125550193" }, other);
    const from = "+18125550152";
    await setPhone("sam_rivera", from); // on file in this org only
    const s = sid();
    await incoming(s, from);
    await dialResult(s, from, "no-answer");
    // The same provider call id arriving for the other organization is its own record.
    const res = await incoming(s, from, { orgSlug: otherSlug });
    expect(res.body).toContain(">+18125550193</Number>");
    await dialResult(s, from, "no-answer", { orgSlug: otherSlug });
    const mine = await callRow(s, ctx.orgId);
    const theirs = await callRow(s, other.orgId);
    expect(mine.id).not.toBe(theirs.id);
    expect(mine.matchedPersonId).toBe(ctx.people.sam_rivera);
    expect(theirs).toMatchObject({ matchedPersonId: null, textBackStatus: "queued" }); // this org's window did not block theirs
    const [theirThread] = await tx().select().from(threads).where(eq(threads.id, theirs.threadId!));
    expect(theirThread.orgId).toBe(other.orgId);

    const otherRod = await viewerFor(other, "rod");
    const otherErin = await viewerFor(other, "erin");
    expect((await listCalls(tx(), otherErin, "all")).some((r) => r.id === mine.id)).toBe(false);
    expect((await listCalls(tx(), otherErin, "all")).some((r) => r.id === theirs.id)).toBe(true);
    await expect(markCallHandled(tx(), otherRod, mine.id)).rejects.toThrow(DomainError);
    await hook("recording", { CallSid: s, RecordingSid: recSid(), RecordingDuration: "5" });
    process.env.SMS_ACCOUNT_SID = "ACtest";
    const fetched: string[] = [];
    vi.stubGlobal("fetch", async (u: string) => {
      fetched.push(String(u));
      return new Response(new Uint8Array([1]), { status: 200 });
    });
    await expect(fetchCallRecording(tx(), otherRod, mine.id)).rejects.toThrow(DomainError);
    expect(fetched).toHaveLength(0);
    expect((await callRow(s, ctx.orgId)).handledAt).toBeNull();
    // The other organization's recording step did not touch this organization's call.
    expect((await callRow(s, other.orgId)).recordingSid).toBeNull();
    const [mineOrg] = await tx().select().from(organizations).where(eq(organizations.id, ctx.orgId));
    expect(phoneLineFrom(mineOrg.settings).forwardTo).toBe(FORWARD);
  });
});

describe("settings", () => {
  it("defaults are safe and labelled as sample", () => {
    const d = phoneLineFrom(null);
    expect(d).toEqual(DEFAULT_PHONE_LINE);
    expect(d).toMatchObject({ forwardEnabled: false, textBackEnabled: false, ringSeconds: 20, textBackWindowHours: 24, greetingIsSample: true, textBackIsSample: true });
    expect(SAMPLE_GREETING + SAMPLE_TEXT_BACK).not.toMatch(/[—―]/);
    // Forwarding without a usable number is treated as off.
    expect(phoneLineFrom({ phoneLine: { forwardEnabled: true, forwardTo: "12" } }).forwardEnabled).toBe(false);
  });

  it("validates bounds and numbers, and audits each save with before and after", async () => {
    const rod = await viewerFor(ctx, "rod");
    const bad = async (o: Record<string, unknown>, field: string) => {
      const e = await savePhoneLineSettings(tx(), rod, { ...FULL, ...o }).catch((x) => x);
      expect(e, field).toBeInstanceOf(DomainError);
      expect((e as DomainError).fieldErrors, field).toHaveProperty(field);
    };
    await bad({ ringSeconds: "4" }, "ringSeconds");
    await bad({ ringSeconds: "61" }, "ringSeconds");
    await bad({ ringSeconds: "12.5" }, "ringSeconds");
    await bad({ textBackWindowHours: "0" }, "textBackWindowHours");
    await bad({ textBackWindowHours: "169" }, "textBackWindowHours");
    await bad({ forwardTo: "555-0100" }, "forwardTo");
    await bad({ forwardTo: "" }, "forwardTo");
    await bad({ forwardTo: "+18005550100" }, "forwardTo");
    await bad({ greeting: " " }, "greeting");
    await bad({ textBackMessage: "x".repeat(321) }, "textBackMessage");
    await bad({ textBackMessage: "Sorry we missed you — how can we help?" }, "textBackMessage");

    const before = (await tx().select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.action, "voice.settings_update")))).length;
    const saved1 = await savePhoneLineSettings(tx(), rod, { ...FULL, ringSeconds: "35", textBackApproved: "on", greetingApproved: "on" });
    expect(saved1).toMatchObject({ forwardTo: FORWARD, ringSeconds: 35, textBackIsSample: false, greetingIsSample: false });
    const audits = await tx().select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.action, "voice.settings_update")));
    expect(audits.length).toBe(before + 1);
    const last = audits.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).at(-1)!;
    expect(last.actorUserId).toBe(rod.userId);
    expect((last.before as { ringSeconds: number }).ringSeconds).toBe(20);
    expect((last.after as { ringSeconds: number }).ringSeconds).toBe(35);
    // The untouched sample wording stays sample even when "approved" is ticked.
    const sample = await savePhoneLineSettings(tx(), rod, { ...FULL, textBackMessage: SAMPLE_TEXT_BACK, greeting: SAMPLE_GREETING, textBackApproved: "on", greetingApproved: "on" });
    expect(sample).toMatchObject({ textBackIsSample: true, greetingIsSample: true });
  });
});

describe("go-live readiness", () => {
  const item = async (id: string, env: Record<string, string | undefined> = {}, c = ctx) => {
    const r = await goLiveReadiness(tx(), await viewerFor(c, "rod"), { env: goLiveEnv({ APP_MODE: "demo", ...env }) });
    return r.sections.flatMap((s) => s.items).find((i) => i.id === id)!;
  };

  it("the phone line row follows the real state", async () => {
    const fresh = await seedOrg();
    expect(await item("messages.phone_line", {}, fresh)).toMatchObject({ status: "not_started", blocking: false, href: "/settings/phone" });
    expect(await item("legal.missed_call_text", {}, fresh)).toMatchObject({ status: "na", blocking: false });

    await configure({}, fresh);
    const partly = await item("messages.phone_line", {}, fresh);
    expect(partly.status).toBe("attention");
    expect(partly.detail).toContain("SMS_ACCOUNT_SID");
    expect(partly.detail).toContain("no call has reached the hub yet");
    expect(await item("legal.missed_call_text", {}, fresh)).toMatchObject({ status: "attention", blocking: true });

    const [{ slug: freshSlug }] = await tx().select({ slug: organizations.slug }).from(organizations).where(eq(organizations.id, fresh.orgId));
    const s = sid();
    await incoming(s, "+18125550153", { orgSlug: freshSlug });
    const env = { SMS_PROVIDER: "twilio", SMS_ACCOUNT_SID: "ACtest", SMS_AUTH_TOKEN: "x", SMS_FROM: GYM, DELIVERY_ENABLED: "true" };
    const done = await item("messages.phone_line", env, fresh);
    expect(done.status).toBe("done");
    expect(done.detail).toContain("1 call logged");
    expect((await item("messages.phone_line", { ...env, DELIVERY_ENABLED: "false" }, fresh)).status).toBe("attention");

    await savePhoneLineSettings(tx(), await viewerFor(fresh, "rod"), { ...FULL, textBackApproved: "on" });
    expect(await item("legal.missed_call_text", {}, fresh)).toMatchObject({ status: "done", blocking: false });
  });
});
