import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { bookings, users } from "@/db/schema";
import { safeNext, withNext } from "@/lib/auth/next-path";
import { bookSession, markAttendance } from "@/lib/scheduling";
import { DOOR_CODE_MINUTES, doorBookings, doorCheckIn, doorCode, readDoorCode } from "@/lib/scheduling/door-code";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";
import { giveCredits, mkServiceType, mkSession } from "./scheduling-helpers";

const db = testDb();
let ctx: Awaited<ReturnType<typeof seedOrg>>;
/** Noon today at the gym, so "an hour before" and "after" stay on the same local day. */
let noon: Date;
beforeAll(async () => {
  ctx = await seedOrg();
  const { localToUtc, todayLocal } = await import("@/lib/time");
  noon = localToUtc(todayLocal(ctx.tz), "12:00", ctx.tz);
}, 120_000);
afterAll(closeTestDb);
const min = (n: number) => new Date(noon.getTime() + n * 60_000);

async function booked(kid: string, startsAt: Date) {
  const st = await mkServiceType(ctx);
  await giveCredits(ctx, kid, 1);
  const s = await mkSession(ctx, { serviceTypeId: st.id, startsAt });
  const erin = await viewerFor(ctx, "erin");
  return (await db.transaction((tx) => bookSession(tx, erin, { sessionId: s.id, athleteId: ctx.athletes[kid], override: { reason: "test" }, now: new Date(startsAt.getTime() - 3 * 86_400_000) }))).booking.id;
}
const statusOf = async (id: string) => (await db.select({ s: bookings.status, m: bookings.checkInMethod }).from(bookings).where(eq(bookings.id, id)))[0];

describe("check in from your own phone", () => {
  it("lets a parent check in their child while the code is fresh, and records how", async () => {
    const id = await booked("maya", min(30));
    const alex = await viewerFor(ctx, "alex");
    const code = await doorCode(db, await viewerFor(ctx, "erin"), noon);
    expect((await doorBookings(db, alex, code, noon))!.find((b) => b.bookingId === id)).toMatchObject({ name: "Maya", state: "open" });
    expect(await db.transaction((tx) => doorCheckIn(tx, alex, { code, bookingId: id, now: noon }))).toEqual({ changed: true });
    expect(await statusOf(id)).toEqual({ s: "attended", m: "self" });
    expect(await db.transaction((tx) => doorCheckIn(tx, alex, { code, bookingId: id, now: noon }))).toEqual({ changed: false });
  });
  it("refuses an old, altered, future or other gym's code", async () => {
    const id = await booked("maya", min(30));
    const alex = await viewerFor(ctx, "alex");
    const code = await doorCode(db, await viewerFor(ctx, "erin"), noon);
    expect(readDoorCode(ctx.orgId, code, min(DOOR_CODE_MINUTES))).toEqual({ locationId: null });
    expect(readDoorCode(ctx.orgId, code, min(DOOR_CODE_MINUTES + 1))).toBeNull();
    expect(readDoorCode(ctx.orgId, code, min(-10))).toBeNull();
    expect(readDoorCode("00000000-0000-0000-0000-000000000000", code, noon)).toBeNull();
    expect(readDoorCode(ctx.orgId, code.slice(0, -1) + (code.endsWith("A") ? "B" : "A"), noon)).toBeNull();
    expect(readDoorCode(ctx.orgId, "", noon)).toBeNull();
    await expect(db.transaction((tx) => doorCheckIn(tx, alex, { code, bookingId: id, now: min(20) }))).rejects.toThrow("run out");
    expect((await statusOf(id)).s).toBe("booked");
  });
  it("never reaches another family's athlete", async () => {
    const id = await booked("maya", min(30));
    const sam = await viewerFor(ctx, "sam");
    const code = await doorCode(db, await viewerFor(ctx, "erin"), noon);
    expect((await doorBookings(db, sam, code, noon))!.map((b) => b.bookingId)).not.toContain(id);
    await expect(db.transaction((tx) => doorCheckIn(tx, sam, { code, bookingId: id, now: noon }))).rejects.toThrow("today's list");
  });
  it("opens an hour before and closes at the end", async () => {
    const id = await booked("maya", min(90));
    const alex = await viewerFor(ctx, "alex");
    const erin = await viewerFor(ctx, "erin");
    await expect(db.transaction(async (tx) => doorCheckIn(tx, alex, { code: await doorCode(tx, erin, noon), bookingId: id, now: noon }))).rejects.toThrow("an hour before");
    await expect(db.transaction(async (tx) => doorCheckIn(tx, alex, { code: await doorCode(tx, erin, min(200)), bookingId: id, now: min(200) }))).rejects.toThrow("ended");
  });
  it("a kiosk tied to one location makes codes for that location only; families cannot make codes", async () => {
    const id = await booked("maya", min(30)); // this session has no location
    const [loc] = (await db.execute(`select id from locations where org_id = '${ctx.orgId}' limit 1`)).rows as { id: string }[];
    const kiosk = { ...(await viewerFor(ctx, "erin")), role: "kiosk" as const };
    await db.update(users).set({ locationId: loc.id }).where(eq(users.id, kiosk.userId));
    const code = await doorCode(db, kiosk, noon);
    expect(readDoorCode(ctx.orgId, code, noon)).toEqual({ locationId: loc.id });
    expect((await doorBookings(db, await viewerFor(ctx, "alex"), code, noon))!.map((b) => b.bookingId)).not.toContain(id);
    await expect(doorCode(db, await viewerFor(ctx, "alex"))).rejects.toThrow();
  });
  it("a family still cannot take attendance without the code", async () => {
    const id = await booked("maya", min(30));
    const alex = await viewerFor(ctx, "alex");
    await expect(db.transaction((tx) => markAttendance(tx, alex, { bookingId: id, outcome: "attended", method: "self" }))).rejects.toThrow();
  });
});

describe("going back to the page you asked for", () => {
  it("accepts only paths inside the app", () => {
    expect(safeNext("/here?c=abc.any.x")).toBe("/here?c=abc.any.x");
    expect(safeNext("/billing/invoices/1")).toBe("/billing/invoices/1");
    for (const bad of ["//evil.test", "/\\evil.test", "https://evil.test", "javascript:alert(1)", "/", "", null, undefined, "/login", "/login?next=/x", "/api/people/lookup", "/a b", "/a\nb", "/" + "x".repeat(400)]) expect(safeNext(bad), String(bad)).toBeNull();
    expect(withNext("/login/mfa", "/here?c=1")).toBe("/login/mfa?next=%2Fhere%3Fc%3D1");
    expect(withNext("/login/mfa", null)).toBe("/login/mfa");
  });
});
