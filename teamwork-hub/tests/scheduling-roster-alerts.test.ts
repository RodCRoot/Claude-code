import { searchInvoices } from "@/lib/billing/queries";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { bookings, invoices, people, scheduleSessions } from "@/db/schema";
import { bookSession, markAttendance } from "@/lib/scheduling";
import { markRemaining } from "@/lib/scheduling/booking";
import { rosterAlerts } from "@/lib/scheduling/roster-alerts";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";
import { giveCredits, mkServiceType, mkSession } from "./scheduling-helpers";

const db = testDb();
let ctx: Awaited<ReturnType<typeof seedOrg>>;
beforeAll(async () => {
  ctx = await seedOrg();
}, 120_000);
afterAll(closeTestDb);

const alertsFor = async (user: string, kid: string, on: string) => (await rosterAlerts(db, await viewerFor(ctx, user), [ctx.athletes[kid]], on)).get(ctx.athletes[kid])!;

describe("roster alerts", () => {
  it("shows the family's overdue total to the front desk and never to a coach", async () => {
    await db.execute(sql`update invoices set status = 'void' where org_id = ${ctx.orgId} and payer_account_id = ${ctx.payers.parker}`);
    const bill = (n: string, totalMinor: number, dueDate: string) => db.insert(invoices).values({ orgId: ctx.orgId, payerAccountId: ctx.payers.parker, number: n, status: "open", subtotalMinor: totalMinor, totalMinor, dueDate });
    await bill("RA-1", 5000, "2026-03-01");
    expect((await alertsFor("erin", "maya", "2026-03-02")).find((a) => a.key === "past_due")).toMatchObject({ label: "Past due $50.00", href: expect.stringMatching(/^\/billing\/invoices\/[0-9a-f-]{36}$/) });
    expect((await alertsFor("erin", "maya", "2026-03-01")).some((a) => a.key === "past_due")).toBe(false); // due that day is not late
    await bill("RA-2", 2500, "2026-02-01");
    const two = (await alertsFor("erin", "maya", "2026-03-02")).find((a) => a.key === "past_due")!;
    expect(two).toMatchObject({ label: "Past due $75.00 (2 bills)", href: `/billing/invoices?status=past_due&athlete=${ctx.athletes.maya}` });
    const list = await searchInvoices(db, await viewerFor(ctx, "erin"), { status: "past_due", athleteId: ctx.athletes.maya });
    expect(list.rows.map((r) => r.invoice.number).sort()).toEqual(["RA-1", "RA-2"]);
    expect((await alertsFor("marcus", "maya", "2026-03-02")).some((a) => a.key === "past_due")).toBe(false);
  });
  it("marks birthdays on the day of the class", async () => {
    await db.update(people).set({ dateOfBirth: "2011-03-02" }).where(eq(people.id, ctx.people.maya_parker));
    expect((await alertsFor("marcus", "maya", "2026-03-02")).some((a) => a.key === "birthday")).toBe(true);
    expect((await alertsFor("marcus", "maya", "2026-03-03")).some((a) => a.key === "birthday")).toBe(false);
  });
  it("calls out a first visit, then stops", async () => {
    const st = await mkServiceType(ctx);
    await db.execute(sql`update bookings set status = 'no_show' where athlete_id = ${ctx.athletes.ethan} and status = 'attended'`);
    expect((await alertsFor("erin", "ethan", "2099-01-01")).some((a) => a.key === "first_visit")).toBe(true);
    const s = await mkSession(ctx, { serviceTypeId: st.id, startsInMs: -10 * 60_000 });
    await giveCredits(ctx, "ethan", 3);
    const erin = await viewerFor(ctx, "erin");
    await db.transaction(async (tx) => {
      const b = await bookSession(tx, erin, { sessionId: s.id, athleteId: ctx.athletes.ethan, override: { reason: "test" } });
      await markAttendance(tx, erin, { bookingId: b.booking.id, outcome: "attended" });
    });
    expect((await alertsFor("erin", "ethan", "2099-01-01")).some((a) => a.key === "first_visit")).toBe(false);
  });
  it("is staff only", async () => {
    await expect(alertsFor("alex", "maya", "2026-03-02")).rejects.toThrow();
  });
});

describe("finish the roster in one go", () => {
  it("checks in everyone still booked, leaves the rest alone, and is limited to who runs the session", async () => {
    const erin = await viewerFor(ctx, "erin");
    const st = await mkServiceType(ctx);
    const s = await mkSession(ctx, { serviceTypeId: st.id, startsInMs: -10 * 60_000, coach: ctx.users.marcus });
    const ids: string[] = [];
    for (const k of ["ethan", "sofia", "liam"]) {
      await giveCredits(ctx, k, 2);
      ids.push((await db.transaction((tx) => bookSession(tx, erin, { sessionId: s.id, athleteId: ctx.athletes[k], override: { reason: "test" } }))).booking.id);
    }
    await db.transaction((tx) => markAttendance(tx, erin, { bookingId: ids[0], outcome: "no_show" }));
    const rest = async (who: string) => db.transaction(async (tx) => markRemaining(tx, await viewerFor(ctx, who), { sessionId: s.id, outcome: "attended" }));
    await expect(rest("tess")).rejects.toThrow();
    await expect(rest("alex")).rejects.toThrow();
    expect(await rest("marcus")).toEqual({ done: 2, failed: [] });
    const rows = await db.select({ id: bookings.id, status: bookings.status }).from(bookings).where(eq(bookings.sessionId, s.id));
    expect(Object.fromEntries(rows.map((r) => [r.id, r.status]))).toEqual({ [ids[0]]: "no_show", [ids[1]]: "attended", [ids[2]]: "attended" });
    expect(await rest("marcus")).toEqual({ done: 0, failed: [] });
  });
  it("reports who could not be recorded instead of failing silently", async () => {
    const erin = await viewerFor(ctx, "erin");
    const st = await mkServiceType(ctx);
    const s = await mkSession(ctx, { serviceTypeId: st.id, startsInMs: 2 * 3_600_000 });
    await giveCredits(ctx, "sofia", 1);
    await db.transaction((tx) => bookSession(tx, erin, { sessionId: s.id, athleteId: ctx.athletes.sofia, override: { reason: "test" } }));
    const r = await db.transaction((tx) => markRemaining(tx, erin, { sessionId: s.id, outcome: "no_show" }));
    expect(r.done).toBe(0);
    expect(r.failed[0].reason).toContain("once the session has started");
    expect((await db.select().from(scheduleSessions).where(eq(scheduleSessions.id, s.id))).length).toBe(1);
  });
});
