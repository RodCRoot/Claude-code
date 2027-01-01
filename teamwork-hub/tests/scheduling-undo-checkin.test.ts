import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { auditEvents, bookings } from "@/db/schema";
import { bookingNetCharge, creditSummary, verifyLedger } from "@/lib/credits";
import { bookSession, cancelBooking, markAttendance, restoreBookingCredit, undoCheckIn } from "@/lib/scheduling";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";
import { giveCredits, mkSession } from "./scheduling-helpers";

let ctx: Awaited<ReturnType<typeof seedOrg>>;
const db = testDb();
let bookingId: string;
let free: number;
beforeAll(async () => {
  ctx = await seedOrg();
  await db.execute(sql`update memberships set status = 'cancelled' where org_id = ${ctx.orgId}`);
  await giveCredits(ctx, "harper", 20);
}, 120_000);
afterAll(closeTestDb);

const erin = () => viewerFor(ctx, "erin");
const credits = async () => (await creditSummary(db, ctx.athletes.harper)).available;
const mark = async (outcome: "attended" | "no_show", now?: Date) => db.transaction(async (tx) => markAttendance(tx, await erin(), { bookingId, outcome, now }));
const undo = async (who = "erin") => db.transaction(async (tx) => undoCheckIn(tx, await viewerFor(ctx, who), { bookingId }));
const row = async () => (await db.select().from(bookings).where(eq(bookings.id, bookingId)))[0];

beforeEach(async () => {
  free = await credits();
  const s = await mkSession(ctx, { coach: null, startsInMs: 3 * 86_400_000 });
  bookingId = (await db.transaction(async (tx) => bookSession(tx, await erin(), { sessionId: s.id, athleteId: ctx.athletes.harper }))).booking.id;
  expect(await credits()).toBe(free - 1);
});

describe("undoing a check-in", () => {
  it("goes back to booked with the credit still held, however many times", async () => {
    for (let i = 0; i < 3; i++) {
      await mark("attended");
      await undo();
      expect(await row()).toMatchObject({ status: "booked", checkedInAt: null, checkInMethod: null });
      expect(await credits()).toBe(free - 1);
      expect((await bookingNetCharge(db, bookingId))!.settled).toBe(false);
      expect(await verifyLedger(db, ctx.orgId)).toEqual([]);
    }
    await expect(undo()).rejects.toThrow(/not checked in/);
    expect(await db.$count(auditEvents, and(eq(auditEvents.entityId, bookingId), eq(auditEvents.action, "booking.check_in_undo")))).toBe(3);
  });

  it("cancelling afterwards returns the credit", async () => {
    await mark("attended");
    await undo();
    await db.transaction(async (tx) => cancelBooking(tx, await erin(), { bookingId, mode: "auto" }));
    expect(await credits()).toBe(free);
    expect(await verifyLedger(db, ctx.orgId)).toEqual([]);
  });

  it("checking in, correcting and restoring afterwards charge once", async () => {
    await mark("attended");
    await undo();
    await expect(db.transaction(async (tx) => restoreBookingCredit(tx, await erin(), { bookingId, reason: "x" }))).rejects.toThrow(/no used/);
    await mark("attended");
    expect(await credits()).toBe(free - 1);
    const later = new Date(Date.now() + 4 * 86_400_000);
    await mark("no_show", later);
    await mark("attended", later);
    expect(await credits()).toBe(free - 1);
    if ((await bookingNetCharge(db, bookingId))!.corrections) await expect(undo()).rejects.toThrow(/corrected by hand/);
    await db.transaction(async (tx) => restoreBookingCredit(tx, await erin(), { bookingId, reason: "Goodwill" }));
    expect(await credits()).toBe(free);
    expect(await verifyLedger(db, ctx.orgId)).toEqual([]);
  });

  it("two people pressing Undo at once undo it once; families cannot", async () => {
    await mark("attended");
    for (const who of ["alex", "maya", "tess"]) await expect(undo(who), who).rejects.toThrow();
    const r = await Promise.allSettled([undo(), undo()]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(await verifyLedger(db, ctx.orgId)).toEqual([]);
  });
});
