import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, inArray, like } from "drizzle-orm";
import { automationRules, bookings, eventRegistrations, jobs, messageDeliveries, messages, messageTemplates, paymentAttempts, scheduleSessions, tasks, type AutomationTrigger } from "@/db/schema";
import { dispatch, evaluate, findCandidates, notifySession, previewRule, type Candidate } from "@/lib/automation/engine";
import { setRuleEnabled, TRIGGERS, updateRule } from "@/lib/automation/rules";
import { addStarters, STARTERS } from "@/lib/automation/starters";
import { renderTemplate, updateTemplate } from "@/lib/automation/templates";
import { lintFamilyMessage } from "@/lib/messaging/family-style";
import { recordManualPayment } from "@/lib/billing/invoices";
import { createEvent, setEventStatus } from "@/lib/events/events";
import { cancelEventRegistration, registerForEvent } from "@/lib/events/registration";
import { joinEventWaitlist } from "@/lib/events/waitlist";
import { createLeadFromInquiry } from "@/lib/crm/intake";
import { changeStage, scheduleAssessment } from "@/lib/crm/leads";
import { bookSession, cancelBooking } from "@/lib/scheduling";
import { cancelSession } from "@/lib/scheduling/sessions";
import { addDaysYmd, todayLocal } from "@/lib/time";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";
import { DAY, giveCredits, HOUR, mkServiceType, mkSession } from "./scheduling-helpers";

const T = todayLocal();
let ctx: Awaited<ReturnType<typeof seedOrg>>;
const db = testDb();
beforeAll(async () => {
  ctx = await seedOrg(T);
  await giveCredits(ctx, "maya", 20);
}, 120_000);
afterAll(closeTestDb);
beforeEach(async () => {
  await db.update(automationRules).set({ enabled: false }).where(eq(automationRules.orgId, ctx.orgId));
});

const enable = async (trigger: AutomationTrigger) => (await db.update(automationRules).set({ enabled: true }).where(and(eq(automationRules.orgId, ctx.orgId), eq(automationRules.trigger, trigger))).returning())[0];
const run = (trigger: AutomationTrigger, now?: Date) => db.transaction((tx) => evaluate(tx, { orgId: ctx.orgId, trigger }, now));
const find = async (trigger: AutomationTrigger, now?: Date): Promise<Candidate[]> => findCandidates(db, ctx.orgId, trigger, {}, {}, now);
const to = (c?: Candidate) => c?.recipients.map((r) => r.firstName).sort() ?? [];
/** Runs the queued messages of one rule and returns what each did. */
async function deliver(ruleId: string, now?: Date) {
  const rows = await db.select().from(jobs).where(and(eq(jobs.orgId, ctx.orgId), eq(jobs.type, "automation.dispatch"), like(jobs.dedupeKey, `auto:${ruleId}:%`)));
  const out = [];
  for (const j of rows) out.push(await db.transaction((tx) => dispatch(tx, j.payload as never, now)));
  return out;
}

describe("class reminder", () => {
  it("goes out once, the day before, and not for a class that was cancelled or booked late", async () => {
    const rule = await enable("session_reminder");
    const erin = await viewerFor(ctx, "erin");
    const s = await mkSession(ctx, { coach: null, startsInMs: 3 * DAY, title: "Reminder class" });
    const { booking } = await db.transaction((tx) => bookSession(tx, erin, { sessionId: s.id, athleteId: ctx.athletes.maya }));
    const mine = async (now: Date) => (await find("session_reminder", now)).filter((c) => c.entityId === booking.id);
    expect(await mine(new Date())).toHaveLength(0);
    const before = new Date(s.startsAt.getTime() - 20 * HOUR);
    const [c] = await mine(before);
    expect(to(c)).toContain("Alex");
    expect(c.vars.session_title).toBe("Reminder class");

    await run("session_reminder", before);
    const queued = await db.$count(jobs, like(jobs.dedupeKey, `auto:${rule.id}:booking:${booking.id}:%`));
    expect(queued).toBe(c.recipients.length);
    await run("session_reminder", new Date(before.getTime() + HOUR));
    expect(await db.$count(jobs, like(jobs.dedupeKey, `auto:${rule.id}:booking:${booking.id}:%`))).toBe(queued);
    await deliver(rule.id, before);
    const sent = await db.select().from(messages).where(like(messages.clientMutationId, `auto:${rule.id}:booking:${booking.id}:%`));
    expect(sent).toHaveLength(queued);
    expect(sent[0].body).toContain("Reminder class");
    // Nothing left the app: no provider is set up.
    const out = await db.select().from(messageDeliveries).where(inArray(messageDeliveries.messageId, sent.map((m) => m.id)));
    expect(out.filter((d) => d.channel !== "in_app" && ["sent", "delivered"].includes(d.status))).toEqual([]);

    // Moved to a new time: worth telling them again. Cancelled: never.
    await db.update(scheduleSessions).set({ startsAt: new Date(s.startsAt.getTime() + HOUR / 2) }).where(eq(scheduleSessions.id, s.id));
    expect((await mine(before))[0].period).not.toBe(c.period);
    await db.transaction((tx) => cancelBooking(tx, erin, { bookingId: booking.id, mode: "auto" }));
    expect(await mine(before)).toHaveLength(0);

    const soon = await mkSession(ctx, { coach: null, startsInMs: 5 * HOUR });
    const late = await db.transaction((tx) => bookSession(tx, erin, { sessionId: soon.id, athleteId: ctx.athletes.maya }));
    expect((await find("session_reminder")).some((x) => x.entityId === late.booking.id)).toBe(false);
    expect((await db.select().from(bookings).where(eq(bookings.id, late.booking.id)))[0].status).toBe("booked");
  });
});

describe("new families given a time", () => {
  it("are reminded once, and a cancellation makes a task because they have no login", async () => {
    const erin = await viewerFor(ctx, "erin");
    const st = await mkServiceType(ctx, { kind: "assessment", name: "Lead reminder assessment" });
    const s = await mkSession(ctx, { serviceTypeId: st.id, coach: null, startsInMs: 3 * DAY, title: "First assessment", capacity: 3 });
    const make = (n: string) =>
      db.transaction(async (tx) => {
        const r = await createLeadFromInquiry(tx, ctx.orgId, { inquiringFor: "child", contactFirstName: "Robin", contactLastName: n, email: `${n.toLowerCase()}@example.test`, athleteFirstName: "Kit", athleteLastName: n, athleteAge: 12, consentEmail: true });
        await scheduleAssessment(tx, erin, r.leadId, s.id);
        return r.leadId;
      });
    const [coming, gone] = [await make("Comingfam"), await make("Gonefam")];
    await db.transaction((tx) => changeStage(tx, erin, gone, { stage: "lost", lostReason: "Moved" }));

    const rule = await enable("session_reminder");
    const before = new Date(s.startsAt.getTime() - 20 * HOUR);
    const mine = async (now: Date) => (await find("session_reminder", now)).filter((c) => c.leadId);
    expect(await mine(new Date())).toHaveLength(0);
    const [c, ...rest] = await mine(before);
    expect(rest).toHaveLength(0); // the lost family is left alone
    expect(c).toMatchObject({ leadId: coming, entityType: "lead", vars: { session_title: "First assessment", athlete_first_name: "Kit" } });
    expect(to(c)).toEqual(["Robin"]);
    await run("session_reminder", before);
    await run("session_reminder", new Date(before.getTime() + HOUR));
    expect(await db.$count(jobs, like(jobs.dedupeKey, `auto:${rule.id}:lead:${coming}:%`))).toBe(1);
    const sent = (await deliver(rule.id, before)).filter((r) => r.messageId);
    expect(sent.length).toBeGreaterThan(0);
    const [m] = await db.select().from(messages).where(like(messages.clientMutationId, `auto:${rule.id}:lead:${coming}:%`));
    expect(m.body).toContain("Kit has First assessment");

    // Cancelled, with no rule on: nobody is messaged, and the person who owns the lead gets one task.
    await db.transaction((tx) => cancelSession(tx, erin, { sessionId: s.id, reason: "Coach is out" }));
    for (let i = 0; i < 2; i++) await db.transaction((tx) => notifySession(tx, "session_cancelled", { sessionId: s.id, version: 2 }));
    const todo = await db.select().from(tasks).where(like(tasks.dedupeKey, `lead-session:session_cancelled:%:${s.id}:%`));
    expect(todo.map((t) => t.title)).toEqual(["Find another time for Kit Comingfam"]);
    expect(todo[0]).toMatchObject({ relatedType: "lead", relatedId: coming, priority: "high" });
    expect(await mine(before)).toHaveLength(0);
  });
});

describe("camps and clinics", () => {
  const mkEvent = async (capacity: number) => {
    const erin = await viewerFor(ctx, "erin");
    const { event } = await db.transaction((tx) =>
      createEvent(tx, erin, { name: `Clinic ${randomUUID().slice(0, 6)}`, kind: "clinic", capacity, priceMinor: 5000, sessions: [{ date: addDaysYmd(T, 10), startTime: "09:00", endTime: "11:00" }] }),
    );
    await db.transaction((tx) => setEventStatus(tx, erin, { eventId: event.id, status: "published" }));
    return event;
  };
  const register = async (who: string, eventId: string, kids: string[]) => {
    const v = await viewerFor(ctx, who);
    await db.transaction((tx) => registerForEvent(tx, v, { eventId, athleteIds: kids.map((k) => ctx.athletes[k]), idempotencyKey: randomUUID() }));
    return db.select().from(eventRegistrations).where(eq(eventRegistrations.eventId, eventId));
  };
  const about = async (trigger: AutomationTrigger, name: string, now?: Date) => (await find(trigger, now)).filter((c) => c.vars.event_name?.includes(name));

  it("siblings make one sign-up message and one payment reminder, which stops once they pay", async () => {
    const rule = await enable("event_payment_due");
    const event = await mkEvent(5);
    const regs = await register("alex", event.id, ["maya", "eli"]);
    const [signup] = await about("event_registered", event.name);
    expect(await about("event_registered", event.name)).toHaveLength(1);
    expect(signup.vars.athlete_first_name).toBe("Eli and Maya");
    expect(signup.vars.payment_status).toContain("$100.00");
    // Jordan may see the bill but not pay it.
    expect(to(signup)).toEqual(["Alex", "Jordan"]);

    expect(await about("event_payment_due", event.name)).toHaveLength(0);
    const dayTwo = new Date(regs[0].holdExpiresAt!.getTime() - 20 * HOUR);
    const [due] = await about("event_payment_due", event.name, dayTwo);
    expect(to(due)).toEqual(["Alex"]);

    // A payment still processing means no nagging.
    const [attempt] = await db.insert(paymentAttempts).values({ orgId: ctx.orgId, invoiceId: regs[0].invoiceId!, provider: "stripe", amountMinor: 10000, currency: "USD", status: "processing", idempotencyKey: randomUUID() }).returning();
    expect(await about("event_payment_due", event.name, dayTwo)).toHaveLength(0);
    await db.update(paymentAttempts).set({ status: "failed" }).where(eq(paymentAttempts.id, attempt.id));

    // Queued, then paid before it goes out: nothing is sent.
    await run("event_payment_due", dayTwo);
    const erin = await viewerFor(ctx, "erin");
    await db.transaction((tx) => recordManualPayment(tx, erin, { invoiceId: regs[0].invoiceId!, amountMinor: 10000, method: "cash", reference: "test", idempotencyKey: randomUUID() } as never));
    const mine = await db.select().from(jobs).where(like(jobs.dedupeKey, `auto:${rule.id}:invoice:${regs[0].invoiceId}:%`));
    expect(mine).toHaveLength(1);
    expect(await db.transaction((tx) => dispatch(tx, mine[0].payload as never, dayTwo))).toEqual({ skipped: "no longer applies" });
    expect((await about("event_registered", event.name))[0].vars.payment_status).toBe("The spot is confirmed.");
  });

  it("an offered waitlist spot reaches only people who can take it, until it runs out", async () => {
    const event = await mkEvent(1);
    const [reg] = await register("dana", event.id, ["dana"]);
    const [alex, erin] = [await viewerFor(ctx, "alex"), await viewerFor(ctx, "erin")];
    await db.transaction((tx) => joinEventWaitlist(tx, alex, { eventId: event.id, athleteIds: [ctx.athletes.maya] }));
    expect(await about("event_spot_offered", event.name)).toHaveLength(0);
    await db.transaction((tx) => cancelEventRegistration(tx, erin, { registrationId: reg.id, reason: "test" }));
    const [offer] = await about("event_spot_offered", event.name);
    expect(to(offer)).toEqual(["Alex"]);
    expect(offer.vars.event_link).toContain(`/shop/camps/${event.id}`);
    expect(await about("event_spot_offered", event.name, new Date(Date.now() + 3 * DAY))).toHaveLength(0);
    // Staff can preview it without sending.
    const rule = await enable("event_spot_offered");
    const p = await previewRule(db, erin, rule.id);
    const item = p.items.find((i) => i.label.includes(event.name))!;
    expect(item.missing).toEqual([]);
    expect(item.body).toContain("Maya");
  });
});

it("every new rule starts switched off", async () => {
  const fresh = await seedOrg();
  expect(await db.$count(automationRules, and(eq(automationRules.orgId, fresh.orgId), eq(automationRules.enabled, true)))).toBe(0);
});

describe("starter messages", () => {
  it("adds only what is missing, once, all off, and every wording renders", async () => {
    const [erin, tess] = [await viewerFor(ctx, "erin"), await viewerFor(ctx, "tess")];
    await db.delete(automationRules).where(and(eq(automationRules.orgId, ctx.orgId), inArray(automationRules.trigger, ["session_reminder", "lead_created"])));
    await expect(db.transaction((tx) => addStarters(tx, tess))).rejects.toThrow();
    const both = await Promise.all([db.transaction((tx) => addStarters(tx, erin)), db.transaction((tx) => addStarters(tx, erin))]);
    expect(both.sort()).toEqual([0, 2]);
    for (const s of STARTERS) {
      expect(lintFamilyMessage(`${s.template.subject ?? ""}\n${s.template.body}`).issues, s.trigger).toEqual([]);
      expect(renderTemplate(`${s.template.subject ?? ""} ${s.template.body}`, {}).unknown, s.trigger).toEqual([]);
    }
    // Exactly one per trigger.
    expect(STARTERS.map((s) => s.trigger).sort()).toEqual(TRIGGERS.map((t) => t.key).sort());
  });

  it("a rule cannot be on while its wording is marked sample", async () => {
    const erin = await viewerFor(ctx, "erin");
    const [rule] = await db.select().from(automationRules).where(and(eq(automationRules.orgId, ctx.orgId), eq(automationRules.trigger, "session_reminder")));
    const on = (enabled: boolean) => db.transaction((tx) => setRuleEnabled(tx, erin, rule.id, enabled));
    const save = (isSample: boolean) => db.transaction((tx) => updateTemplate(tx, erin, rule.templateId!, { name: "Reminder", channel: "sms", body: "Hi {{recipient_first_name}}, see you soon. Thanks, {{org_name}}", isSample }));
    await expect(on(true)).rejects.toThrow(/still marked sample/);
    await save(false);
    await on(true);
    await expect(save(true)).rejects.toThrow(/switched on uses this template/);
    const [sample] = await db.select().from(messageTemplates).where(and(eq(messageTemplates.orgId, ctx.orgId), eq(messageTemplates.isSample, true))).limit(1);
    await expect(db.transaction((tx) => updateRule(tx, erin, rule.id, { name: rule.name, trigger: rule.trigger, templateId: sample.id, days: undefined, sport: undefined, serviceKind: undefined }))).rejects.toThrow(/still marked sample/);
    await on(false);
  });
});
