import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, asc, eq, like, sql } from "drizzle-orm";
import { bookings, classSeries, facilityClosures, jobs, locations, scheduleSessions } from "@/db/schema";
import { creditSummary, verifyLedger } from "@/lib/credits";
import { jobHandlers } from "@/lib/jobs-registry";
import { bookSession, cancelSession, findAvailableSlots, generateSeriesSessions } from "@/lib/scheduling";
import { closeGym, closuresBetween, closureLabel, previewClosure, reopenGym } from "@/lib/scheduling/closures";
import { addDaysYmd, isoWeekday, localToUtc, localYmd, todayLocal } from "@/lib/time";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";
import { giveCredits, mkSession } from "./scheduling-helpers";

let ctx: Awaited<ReturnType<typeof seedOrg>>;
const db = testDb();
beforeAll(async () => {
  ctx = await seedOrg();
  await db.execute(sql`update memberships set status = 'cancelled' where org_id = ${ctx.orgId}`);
  await giveCredits(ctx, "harper", 10);
}, 120_000);
afterAll(closeTestDb);

/** Far enough out that the seed has nothing there; each test takes its own week. */
const day = (n: number) => addDaysYmd(todayLocal(ctx.tz), 200 + n);
const at = (ymd: string, hm: string) => localToUtc(ymd, hm, ctx.tz);
const cls = (ymd: string, hm: string, extra: Partial<Parameters<typeof mkSession>[1]> = {}) => mkSession(ctx, { startsAt: at(ymd, hm), coach: null, ...extra });
const status = async (id: string) => (await db.select().from(scheduleSessions).where(eq(scheduleSessions.id, id)))[0];
const close = async (input: Parameters<typeof closeGym>[2]) => db.transaction(async (tx) => closeGym(tx, await viewerFor(ctx, "erin"), input));
const reopen = async (id: string) => db.transaction(async (tx) => reopenGym(tx, await viewerFor(ctx, "erin"), id));

describe("closing the gym", () => {
  it("cancels the day's classes, returns credits, tells families once, and leaves the next day alone", async () => {
    const [a, b, next] = [await cls(day(0), "06:00"), await cls(day(0), "17:00"), await cls(day(1), "06:00")];
    const erin = await viewerFor(ctx, "erin");
    const before = (await creditSummary(db, ctx.athletes.harper)).available;
    await db.transaction((tx) => bookSession(tx, erin, { sessionId: a.id, athleteId: ctx.athletes.harper }));
    const plan = await previewClosure(db, erin, { from: day(0) });
    expect(plan.sessions.map((s) => [s.id, s.booked])).toEqual([[a.id, 1], [b.id, 0]]);
    expect((await status(a.id)).status).toBe("scheduled"); // looking changes nothing
    const r = await close({ from: day(0), reason: "Snow" });
    expect(r).toMatchObject({ cancelled: 2, released: 1 });
    expect(await status(a.id)).toMatchObject({ status: "cancelled", cancelReason: "Closed: Snow", closureId: r.closure.id });
    expect((await status(next.id)).status).toBe("scheduled");
    expect((await creditSummary(db, ctx.athletes.harper)).available).toBe(before);
    expect(await verifyLedger(db, ctx.orgId)).toEqual([]);
    await expect(close({ from: day(0), reason: "Snow" })).rejects.toThrow(/already closed/);
    expect(await closuresBetween(db, ctx.orgId, at(day(0), "10:00"), at(day(0), "11:00"))).toHaveLength(1);

    // Reopened: classes are back without the people; closing again announces it again.
    expect(await reopen(r.closure.id)).toEqual({ restored: 2, conflicts: 0 });
    expect((await status(a.id)).status).toBe("scheduled");
    expect(await db.select().from(bookings).where(and(eq(bookings.sessionId, a.id), eq(bookings.status, "booked")))).toHaveLength(0);
    await db.transaction((tx) => bookSession(tx, erin, { sessionId: a.id, athleteId: ctx.athletes.harper }));
    await db.transaction((tx) => cancelSession(tx, erin, { sessionId: a.id, reason: "Coach ill" }));
    const told = await db.select().from(jobs).where(like(jobs.dedupeKey, `notify.session_cancelled:${a.id}%`)).orderBy(asc(jobs.createdAt));
    expect(told).toHaveLength(2);
    const sent = (await jobHandlers["notify.session_cancelled"](told[1].payload as Record<string, unknown>, told[1] as never)) as { sent?: number };
    expect(sent.sent).toBeGreaterThan(0);
    await expect(reopen(r.closure.id)).rejects.toThrow(/already reopened/);
  });

  it("closing early keeps the morning and drops a class that would still be running", async () => {
    const [am, over, pm] = [await cls(day(7), "09:00"), await cls(day(7), "14:30"), await cls(day(7), "17:00")];
    const r = await close({ from: day(7), fromTime: "15:00", reason: "Ice" });
    expect(await Promise.all([am, over, pm].map(async (s) => (await status(s.id)).status))).toEqual(["scheduled", "cancelled", "cancelled"]);
    expect(closureLabel(r.closure, ctx.tz)).toMatch(/from 3:00 PM$/);
  });

  it("one location closes on its own", async () => {
    const [loc] = await db.insert(locations).values({ orgId: ctx.orgId, name: `North ${randomUUID().slice(0, 4)}` }).returning();
    const [here, elsewhere] = [await cls(day(14), "09:00"), await cls(day(14), "10:00")];
    await db.update(scheduleSessions).set({ locationId: loc.id }).where(eq(scheduleSessions.id, here.id));
    await close({ from: day(14), locationId: loc.id, reason: "Power out" });
    expect([(await status(here.id)).status, (await status(elsewhere.id)).status]).toEqual(["cancelled", "scheduled"]);
  });

  it("a schedule generated later stays closed on those days, and reopening brings that class back", async () => {
    const first = day(21);
    const r = await close({ from: addDaysYmd(first, 7), to: addDaysYmd(first, 9), reason: "Holiday" });
    const [series] = await db
      .insert(classSeries)
      .values({ orgId: ctx.orgId, serviceTypeId: ctx.extra.scheduling.gpt, title: `S ${randomUUID().slice(0, 6)}`, weekdays: [isoWeekday(first)], startTimeLocal: "05:15", durationMinutes: 45, timezone: ctx.tz, startsOn: first, capacity: 4 })
      .returning();
    const erin = await viewerFor(ctx, "erin");
    const gen = () => db.transaction((tx) => generateSeriesSessions(tx, erin, { seriesId: series.id, fromYmd: first, weeks: 3 }));
    expect(await gen()).toEqual({ created: 2, skipped: 1 });
    expect(await gen()).toEqual({ created: 0, skipped: 3 });
    const list = async () => (await db.select().from(scheduleSessions).where(eq(scheduleSessions.seriesId, series.id)).orderBy(asc(scheduleSessions.startsAt))).map((s) => [localYmd(s.startsAt, ctx.tz), s.status]);
    expect(await list()).toEqual([[first, "scheduled"], [addDaysYmd(first, 7), "cancelled"], [addDaysYmd(first, 14), "scheduled"]]);
    // Still inside a second closure: it stays off until that one ends too.
    const inner = await close({ from: addDaysYmd(first, 7), reason: "Floor repair" });
    expect(await reopen(r.closure.id)).toMatchObject({ restored: 0 });
    expect((await list())[1][1]).toBe("cancelled");
    expect(await reopen(inner.closure.id)).toMatchObject({ restored: 1 });
    expect((await list())[1][1]).toBe("scheduled");
  });

  it("offers no private-session times while closed", async () => {
    const { rows } = await db.execute(sql`select sa.id as st, ca.coach_user_id as coach, ca.weekday from coach_availability ca, service_types sa where ca.org_id = ${ctx.orgId} and sa.org_id = ${ctx.orgId} and sa.kind = 'private' and sa.active and ca.effective_to is null limit 1`);
    const r = rows[0] as { st: string; coach: string; weekday: number };
    let d = day(60);
    while (isoWeekday(d) !== r.weekday) d = addDaysYmd(d, 1);
    const erin = await viewerFor(ctx, "erin");
    const slots = () => findAvailableSlots(db, erin, { serviceTypeId: r.st, fromYmd: d, days: 1, coachUserId: r.coach });
    expect((await slots()).length).toBeGreaterThan(0);
    await close({ from: d, reason: "Holiday" });
    expect(await slots()).toEqual([]);
  });

  it("is for schedule managers, needs a reason and sane dates", async () => {
    for (const who of ["marcus", "alex", "maya"]) await expect(db.transaction(async (tx) => closeGym(tx, await viewerFor(ctx, who), { from: day(90), reason: "x" })), who).rejects.toThrow();
    for (const bad of [{ from: day(90), reason: " " }, { from: "2020-01-01", reason: "x" }, { from: "2027-02-30", reason: "x" }, { from: day(90), to: day(89), reason: "x" }, { from: day(90), to: day(140), reason: "x" }, { from: day(90), fromTime: "25:00", reason: "x" }])
      await expect(close(bad), JSON.stringify(bad)).rejects.toThrow();
    expect(await db.select().from(facilityClosures).where(and(eq(facilityClosures.orgId, ctx.orgId), eq(facilityClosures.reason, "x")))).toHaveLength(0);
  });
});
