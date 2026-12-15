import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "@/db";
import { athletes, commPreferences, leads, messageDeliveries, messages, people, phoneCalls, tasks, threadParticipants, threads, users, type PhoneCallOutcome } from "@/db/schema";
import { audit } from "@/lib/audit";
import { assertCan, type Viewer } from "@/lib/authz/policy";
import { defaultLeadOwner } from "@/lib/crm/intake";
import { enqueue } from "@/lib/jobs";
import { undeliverableSet } from "@/lib/messaging/addresses";
import { DomainError } from "@/lib/messaging/errors";
import { peopleByAddress } from "@/lib/messaging/inbound";
import { routeForAthlete } from "@/lib/messaging/routing";
import { parseCallerId, prettyNumber } from "./numbers";
import { fillOrgName, voiceConfig, type PhoneLineSettings } from "./settings";

export type PhoneCall = typeof phoneCalls.$inferSelect;
export type LineSettings = PhoneLineSettings & { orgName: string };

/** The delivery `basis` for the one text that answers a missed call. Never used for any other send. */
export const MISSED_CALL_BASIS = "missed_call_reply" as const;
/** When a call is closed by the "call ended" notice alone, the text waits this long in case the call was in fact answered. */
export const FALLBACK_GRACE_SECONDS = 60;

const pgCode = (e: unknown) => (e as { cause?: { code?: string } })?.cause?.code ?? (e as { code?: string })?.code;
const systemActor = (orgId: string) => ({ orgId, actorUserId: null, actorRole: "webhook" });

// ---------------------------------------------------------------------------
// Call record (idempotent on the provider's call id)
// ---------------------------------------------------------------------------

/** Exactly one person with this number: that person, and their open lead if they have one. Never guesses. */
async function matchCaller(tx: Tx, orgId: string, fromKey: string | null, whyNoKey: string | null) {
  if (!fromKey) return { personId: null, leadId: null, note: whyNoKey ?? "No caller number" };
  const ppl = await peopleByAddress(tx, orgId, "sms", fromKey);
  if (ppl.length === 0) return { personId: null, leadId: null, note: "No one on file has this number" };
  if (ppl.length > 1) return { personId: null, leadId: null, note: `${ppl.length} people on file share this number` };
  const [lead] = await tx
    .select({ id: leads.id })
    .from(leads)
    .where(and(eq(leads.orgId, orgId), isNull(leads.convertedAt), or(eq(leads.contactPersonId, ppl[0].id), eq(leads.personId, ppl[0].id))))
    .orderBy(desc(leads.createdAt))
    .limit(1);
  return { personId: ppl[0].id, leadId: lead?.id ?? null, note: null };
}

/** Finds or creates the row for this call and locks it. `created` is false on a provider retry. */
export async function ensureCall(tx: Tx, orgId: string, p: { callSid: string; from: string | null; to: string | null }, now: Date): Promise<{ call: PhoneCall; created: boolean }> {
  const caller = parseCallerId(p.from);
  const fromKey = caller.ok ? caller.e164 : null;
  const inserted = await tx
    .insert(phoneCalls)
    .values({ orgId, callSid: p.callSid, fromNumber: p.from?.slice(0, 60) ?? null, fromKey, toNumber: p.to?.slice(0, 60) ?? null, startedAt: now })
    .onConflictDoNothing({ target: [phoneCalls.orgId, phoneCalls.callSid] })
    .returning({ id: phoneCalls.id });
  const [call] = await tx
    .select()
    .from(phoneCalls)
    .where(and(eq(phoneCalls.orgId, orgId), eq(phoneCalls.callSid, p.callSid)))
    .for("update");
  if (!inserted.length) return { call, created: false };
  const m = await matchCaller(tx, orgId, fromKey, caller.ok ? null : caller.reason);
  const [updated] = await tx.update(phoneCalls).set({ matchedPersonId: m.personId, matchedLeadId: m.leadId, matchNote: m.note }).where(eq(phoneCalls.id, call.id)).returning();
  return { call: updated, created: true };
}

export async function findCall(tx: Tx, orgId: string, callSid: string): Promise<PhoneCall | null> {
  const [call] = await tx
    .select()
    .from(phoneCalls)
    .where(and(eq(phoneCalls.orgId, orgId), eq(phoneCalls.callSid, callSid)))
    .for("update");
  return call ?? null;
}

export async function setForwarded(tx: Tx, call: PhoneCall, to: string) {
  await tx.update(phoneCalls).set({ forwardedTo: to }).where(eq(phoneCalls.id, call.id));
}

async function callerLabel(tx: Tx, call: PhoneCall): Promise<string> {
  if (call.matchedPersonId) {
    const [p] = await tx.select({ first: people.firstName, last: people.lastName }).from(people).where(eq(people.id, call.matchedPersonId));
    if (p) return `${p.first} ${p.last}`;
  }
  return prettyNumber(call.fromKey ?? call.fromNumber);
}

// ---------------------------------------------------------------------------
// Outcomes
// ---------------------------------------------------------------------------

/**
 * The call was answered on the forwarded line. If the call had already been closed as missed by
 * the "call ended" notice and its text has not gone out yet, the text is cancelled.
 */
export async function markAnswered(tx: Tx, call: PhoneCall, now: Date, dialStatus?: string | null): Promise<PhoneCall> {
  if (call.outcome === "answered" || call.outcome === "voicemail") return call;
  let cancelText = false;
  if (call.outcome === "missed") {
    if (call.textBackStatus !== "queued" || !call.textBackDeliveryId) return call;
    const cancelled = await tx
      .update(messageDeliveries)
      .set({ status: "suppressed", statusReason: "Not sent: the call was answered after all", updatedAt: now })
      .where(and(eq(messageDeliveries.id, call.textBackDeliveryId), eq(messageDeliveries.status, "queued")))
      .returning({ id: messageDeliveries.id });
    // Already sent (or already decided): the record stays as it is.
    if (!cancelled.length) return call;
    cancelText = true;
  }
  if (call.taskId) await tx.update(tasks).set({ status: "cancelled" }).where(and(eq(tasks.id, call.taskId), inArray(tasks.status, ["open", "in_progress"])));
  const [u] = await tx
    .update(phoneCalls)
    .set({
      outcome: "answered",
      endedAt: now,
      dialStatus: dialStatus ?? call.dialStatus,
      updatedAt: now,
      ...(cancelText ? { textBackStatus: "cancelled" as const, textBackReason: "The call was answered after all", textBackAt: null, textBackUntil: null } : {}),
    })
    .where(eq(phoneCalls.id, call.id))
    .returning();
  return u;
}

/**
 * Nobody took the call. Idempotent: only a call that is still ringing becomes missed, so a retried
 * webhook never raises a second task or a second text.
 */
export async function markMissed(tx: Tx, call: PhoneCall, s: LineSettings, now: Date, opts: { dialStatus?: string | null; graceSeconds?: number } = {}): Promise<PhoneCall> {
  if (call.outcome !== "ringing") return call;
  const label = await callerLabel(tx, call);
  const [task] = await tx
    .insert(tasks)
    .values({
      orgId: call.orgId,
      title: `Missed call from ${label}`,
      description: `Call the person back, or reply to their text. Open Messages, then Calls, to see the call and mark it handled.${call.matchNote ? `\n${call.matchNote}.` : ""}`,
      dueAt: new Date(now.getTime() + 4 * 3_600_000),
      assigneeUserId: await defaultLeadOwner(tx, call.orgId),
      relatedPersonId: call.matchedPersonId,
      relatedType: "phone_call",
      relatedId: call.id,
      source: "phone_line",
      dedupeKey: `phone-call:${call.id}`,
    })
    .onConflictDoNothing()
    .returning({ id: tasks.id });
  const [missed] = await tx
    .update(phoneCalls)
    .set({ outcome: "missed", endedAt: now, dialStatus: opts.dialStatus ?? call.dialStatus, taskId: task?.id ?? call.taskId, updatedAt: now })
    .where(eq(phoneCalls.id, call.id))
    .returning();
  return textBack(tx, missed, s, now, opts.graceSeconds ?? 0);
}

/** Attaches a voicemail recording to the call. Safe to call again with the same recording. */
export async function attachRecording(tx: Tx, call: PhoneCall, r: { sid: string; url: string | null; durationSeconds: number | null }, now: Date): Promise<PhoneCall> {
  if (call.recordingSid && call.recordingSid !== r.sid) return call;
  const outcome: PhoneCallOutcome = call.outcome === "answered" ? "answered" : "voicemail";
  const [u] = await tx
    .update(phoneCalls)
    .set({ recordingSid: r.sid, recordingUrl: r.url ?? call.recordingUrl, recordingDurationSeconds: r.durationSeconds ?? call.recordingDurationSeconds, outcome, updatedAt: now })
    .where(eq(phoneCalls.id, call.id))
    .returning();
  if (u.taskId && call.outcome !== "voicemail" && outcome === "voicemail") {
    await tx
      .update(tasks)
      .set({ title: `Voicemail from ${await callerLabel(tx, u)}` })
      .where(and(eq(tasks.id, u.taskId), inArray(tasks.status, ["open", "in_progress"])));
  }
  return u;
}

export async function attachTranscript(tx: Tx, call: PhoneCall, text: string, now: Date): Promise<PhoneCall> {
  const [u] = await tx.update(phoneCalls).set({ transcript: text.trim().slice(0, 5000), updatedAt: now }).where(eq(phoneCalls.id, call.id)).returning();
  return u;
}

// ---------------------------------------------------------------------------
// Missed-call text back
// ---------------------------------------------------------------------------

async function skip(tx: Tx, call: PhoneCall, reason: string, now: Date): Promise<PhoneCall> {
  const [u] = await tx.update(phoneCalls).set({ textBackStatus: "skipped", textBackReason: reason, updatedAt: now }).where(eq(phoneCalls.id, call.id)).returning();
  return u;
}

/**
 * Queues the one text that answers a missed call, through the normal SMS channel and outbox.
 *
 * Its own category (`basis = missed_call_reply`): a one-time reply to a call the person just made,
 * so it does not need a prior opt-in and is not held for quiet hours. It is still never sent when
 * the number opted out (STOP), when the caller ID is hidden or not textable, or when this number
 * was already texted inside the window (the exclusion constraint on phone_calls decides that).
 */
async function textBack(tx: Tx, call: PhoneCall, s: LineSettings, now: Date, graceSeconds: number): Promise<PhoneCall> {
  if (call.textBackStatus) return call;
  if (!s.textBackEnabled) return skip(tx, call, "The missed-call text is turned off", now);
  const caller = parseCallerId(call.fromNumber);
  if (!caller.ok) return skip(tx, call, caller.reason, now);
  const to = caller.e164;
  if (to === s.forwardTo) return skip(tx, call, "The call came from the number calls are forwarded to", now);
  const ownNumbers = [process.env.SMS_FROM, call.toNumber].map((n) => parseCallerId(n)).flatMap((n) => (n.ok ? [n.e164] : []));
  if (ownNumbers.includes(to)) return skip(tx, call, "The call came from the gym's own number", now);

  // Opt-outs count for the number, not just one person: anyone on file with it who said STOP blocks it.
  const sameNumber = await peopleByAddress(tx, call.orgId, "sms", to);
  if (sameNumber.length) {
    const out = await tx
      .select({ id: commPreferences.id })
      .from(commPreferences)
      .where(and(eq(commPreferences.orgId, call.orgId), eq(commPreferences.channel, "sms"), eq(commPreferences.consent, "opted_out"), inArray(commPreferences.personId, sameNumber.map((p) => p.id))))
      .limit(1);
    if (out.length) return skip(tx, call, "This number opted out of texts", now);
  }
  if ((await undeliverableSet(tx, call.orgId, [{ channel: "sms", address: to }])).size) return skip(tx, call, "This number opted out of texts (STOP) or cannot receive them", now);

  // A known minor athlete is not texted directly unless the gym's messaging policy allows it.
  let role: "guardian" | "athlete" | "lead_contact" = call.matchedLeadId ? "lead_contact" : "guardian";
  if (call.matchedPersonId && !call.matchedLeadId) {
    const [a] = await tx.select({ id: athletes.id }).from(athletes).where(and(eq(athletes.personId, call.matchedPersonId), eq(athletes.orgId, call.orgId)));
    if (a) {
      const route = await routeForAthlete(tx, call.orgId, a.id);
      if (!route?.recipients.some((r) => r.personId === call.matchedPersonId)) return skip(tx, call, "This number belongs to a minor athlete, who is not texted directly", now);
      role = "athlete";
    }
  }

  // Claim the window. The exclusion constraint rejects it when this number already has a text in the window.
  const until = new Date(now.getTime() + s.textBackWindowHours * 3_600_000);
  try {
    await tx.transaction(async (sp) => {
      await sp.update(phoneCalls).set({ textBackAt: now, textBackUntil: until }).where(eq(phoneCalls.id, call.id));
    });
  } catch (e) {
    if (pgCode(e) !== "23P01") throw e;
    return skip(tx, call, `This number was already texted in the last ${s.textBackWindowHours} ${s.textBackWindowHours === 1 ? "hour" : "hours"}`, now);
  }

  const label = await callerLabel(tx, call);
  const [t] = await tx
    .insert(threads)
    .values({ orgId: call.orgId, subject: `Missed call from ${label}`, leadId: call.matchedLeadId, kind: call.matchedPersonId && !call.matchedLeadId ? "family" : "lead", lastMessageAt: now })
    .returning();
  let userId: string | null = null;
  if (call.matchedPersonId) {
    const [u] = await tx.select({ id: users.id }).from(users).where(and(eq(users.personId, call.matchedPersonId), eq(users.orgId, call.orgId)));
    userId = u?.id ?? null;
    await tx.insert(threadParticipants).values({ threadId: t.id, personId: call.matchedPersonId, userId, role });
  }
  const [m] = await tx
    .insert(messages)
    .values({ threadId: t.id, body: fillOrgName(s.textBackMessage, s.orgName), clientMutationId: `voice.textback:${call.id}`, createdAt: now })
    .returning();
  const [d] = await tx
    .insert(messageDeliveries)
    .values({ messageId: m.id, recipientPersonId: call.matchedPersonId, channel: "sms", address: to, status: "queued", basis: MISSED_CALL_BASIS, statusReason: "One-time reply to a missed call" })
    .returning();
  await enqueue(tx, { type: "messaging.deliver", orgId: call.orgId, payload: { deliveryId: d.id }, dedupeKey: `messaging.deliver:${d.id}`, runAt: new Date(now.getTime() + graceSeconds * 1000) });
  const [u] = await tx.update(phoneCalls).set({ textBackStatus: "queued", textBackReason: null, textBackDeliveryId: d.id, threadId: t.id, updatedAt: now }).where(eq(phoneCalls.id, call.id)).returning();
  await audit(tx, systemActor(call.orgId), "voice.text_back_queued", "phone_call", call.id, {
    summary: `Missed-call text queued to ${prettyNumber(to)}. Basis: one-time reply to a call this person made (no prior opt-in; not held for quiet hours).`,
    after: { basis: MISSED_CALL_BASIS, deliveryId: d.id, threadId: t.id, windowHours: s.textBackWindowHours, matchedPersonId: call.matchedPersonId },
  });
  return u;
}

// ---------------------------------------------------------------------------
// Staff: Calls list, mark handled, recording
// ---------------------------------------------------------------------------

export type CallsView = "todo" | "handled" | "all";

/** Calls for staff with crm.manage. The provider's recording address is never part of the result. */
export async function listCalls(tx: Tx, v: Viewer, view: CallsView = "todo") {
  assertCan(v, "crm.manage");
  const conds = [eq(phoneCalls.orgId, v.orgId)];
  if (view === "todo") conds.push(inArray(phoneCalls.outcome, ["missed", "voicemail"]), isNull(phoneCalls.handledAt));
  if (view === "handled") conds.push(sql`${phoneCalls.handledAt} is not null`);
  const rows = await tx
    .select({ c: phoneCalls, first: people.firstName, last: people.lastName, deliveryStatus: messageDeliveries.status, deliveryReason: messageDeliveries.statusReason, handledBy: users.displayName })
    .from(phoneCalls)
    .leftJoin(people, eq(people.id, phoneCalls.matchedPersonId))
    .leftJoin(messageDeliveries, eq(messageDeliveries.id, phoneCalls.textBackDeliveryId))
    .leftJoin(users, eq(users.id, phoneCalls.handledByUserId))
    .where(and(...conds))
    .orderBy(desc(phoneCalls.startedAt))
    .limit(200);
  return rows.map(({ c, first, last, deliveryStatus, deliveryReason, handledBy }) => ({
    id: c.id,
    startedAt: c.startedAt,
    outcome: c.outcome,
    caller: prettyNumber(c.fromKey ?? c.fromNumber),
    matchedPersonId: c.matchedPersonId,
    matchedLeadId: c.matchedLeadId,
    matchedName: first ? `${first} ${last}` : null,
    matchNote: c.matchNote,
    hasRecording: !!c.recordingSid,
    recordingDurationSeconds: c.recordingDurationSeconds,
    transcript: c.transcript,
    textBackStatus: c.textBackStatus,
    textBackReason: c.textBackReason,
    deliveryStatus,
    deliveryReason,
    threadId: c.threadId,
    handledAt: c.handledAt,
    handledBy,
  }));
}

export async function countCallsToDo(tx: Tx, v: Viewer): Promise<number> {
  assertCan(v, "crm.manage");
  const [{ n }] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(phoneCalls)
    .where(and(eq(phoneCalls.orgId, v.orgId), inArray(phoneCalls.outcome, ["missed", "voicemail"]), isNull(phoneCalls.handledAt)));
  return n;
}

async function loadCall(tx: Tx, v: Viewer, id: string): Promise<PhoneCall> {
  assertCan(v, "crm.manage");
  if (!z.string().uuid().safeParse(id).success) throw new DomainError("Call not found.");
  const [c] = await tx
    .select()
    .from(phoneCalls)
    .where(and(eq(phoneCalls.id, id), eq(phoneCalls.orgId, v.orgId)))
    .for("update");
  if (!c) throw new DomainError("Call not found.");
  return c;
}

/** Staff mark a missed call or voicemail as dealt with. Completes its task. Audited. */
export async function markCallHandled(tx: Tx, v: Viewer, id: string, now = new Date()) {
  const c = await loadCall(tx, v, id);
  if (c.handledAt) throw new DomainError("This call was already marked handled.");
  await tx.update(phoneCalls).set({ handledAt: now, handledByUserId: v.userId, updatedAt: now }).where(eq(phoneCalls.id, c.id));
  if (c.taskId) {
    await tx
      .update(tasks)
      .set({ status: "done", completedAt: now, completedBy: v.userId })
      .where(and(eq(tasks.id, c.taskId), eq(tasks.orgId, v.orgId), inArray(tasks.status, ["open", "in_progress"])));
  }
  await audit(tx, { orgId: v.orgId, actorUserId: v.userId, actorRole: v.role }, "voice.call_handled", "phone_call", c.id, {
    summary: `Marked ${c.outcome === "voicemail" ? "voicemail" : "call"} from ${prettyNumber(c.fromKey ?? c.fromNumber)} as handled`,
    before: { handledAt: null },
    after: { handledAt: now.toISOString() },
  });
}

export type RecordingResult =
  | { status: "ok"; body: ArrayBuffer; contentType: string }
  | { status: "not_configured"; missing: string[] }
  | { status: "none" }
  | { status: "unavailable"; detail: string };

/**
 * Fetches a voicemail from the phone provider on the server, for staff with crm.manage in the
 * call's own organization. The address is built from the recording id (never from a stored or
 * client-supplied URL) and the credentials stay on the server.
 */
export async function fetchCallRecording(tx: Tx, v: Viewer, id: string): Promise<RecordingResult> {
  const c = await loadCall(tx, v, id);
  if (!c.recordingSid) return { status: "none" };
  const cfg = voiceConfig();
  if (!cfg.configured) return { status: "not_configured", missing: cfg.missing };
  if (!/^RE[0-9a-fA-F]{32}$/.test(c.recordingSid)) return { status: "unavailable", detail: "The recording id on this call is not valid." };
  const sid = process.env.SMS_ACCOUNT_SID!;
  const token = process.env.SMS_AUTH_TOKEN!;
  let res: Response;
  try {
    res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Recordings/${c.recordingSid}.mp3`, {
      headers: { Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}` },
    });
  } catch {
    return { status: "unavailable", detail: "The phone provider could not be reached." };
  }
  if (!res.ok) return { status: "unavailable", detail: res.status === 404 ? "The phone provider no longer has this recording." : `The phone provider answered ${res.status}.` };
  await audit(tx, { orgId: v.orgId, actorUserId: v.userId, actorRole: v.role }, "voice.recording_played", "phone_call", c.id, { summary: "Voicemail recording opened" });
  return { status: "ok", body: await res.arrayBuffer(), contentType: "audio/mpeg" };
}

/** The latest call from each of these numbers (for the unmatched replies queue). Keyed by +1XXXXXXXXXX. */
export async function latestCallsByNumber(tx: Tx, v: Viewer, numbers: string[]) {
  assertCan(v, "crm.manage");
  const keys = [...new Set(numbers.map((n) => parseCallerId(n)).flatMap((n) => (n.ok ? [n.e164] : [])))];
  const out = new Map<string, { id: string; startedAt: Date; outcome: PhoneCallOutcome; threadId: string | null }>();
  if (!keys.length) return out;
  const rows = await tx
    .select({ id: phoneCalls.id, fromKey: phoneCalls.fromKey, startedAt: phoneCalls.startedAt, outcome: phoneCalls.outcome, threadId: phoneCalls.threadId })
    .from(phoneCalls)
    .where(and(eq(phoneCalls.orgId, v.orgId), inArray(phoneCalls.fromKey, keys)))
    .orderBy(desc(phoneCalls.startedAt))
    .limit(500);
  for (const r of rows) if (r.fromKey && !out.has(r.fromKey)) out.set(r.fromKey, { id: r.id, startedAt: r.startedAt, outcome: r.outcome, threadId: r.threadId });
  return out;
}
