import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { activitySessions, auditEvents, deviceConnections, devicePairingCodes, deviceWorkouts } from "@/db/schema";
import type { Viewer } from "@/lib/authz/policy";
import { DEVICE_CONSENT_VERSION, INGEST_MAX_AGE_DAYS, INGEST_MAX_ITEMS, mapActivityType, saveDeviceSettings, workoutMinutes } from "@/lib/anywhere/device-common";
import { ITEM_ERRORS, checkWorkoutItem, ingestWorkouts } from "@/lib/anywhere/device-ingest";
import { rateWorkout } from "@/lib/anywhere/device-workouts";
import { authenticateDevice, createPairingCode, deviceMe, pairDevice, type DeviceConnection } from "@/lib/anywhere/devices";
import { addDaysYmd, localToUtc, todayLocal } from "@/lib/time";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";

/**
 * What the phone sends: checking each workout, storing it once, and taking it away again.
 * "Now" is fixed at noon today (facility time). Every workout here is made up.
 */
type Ctx = Awaited<ReturnType<typeof seedOrg>>;
const TODAY = todayLocal();
const NOW = localToUtc(TODAY, "12:00");
const D = (n: number) => addDaysYmd(TODAY, n);
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const db = testDb();
let ctx: Ctx;
const V: Record<string, Viewer> = {};
let phone: DeviceConnection;
let secondPhone: DeviceConnection;
let danaPhone: DeviceConnection;

async function connect(who: string, athleteKey: string, label: string, now = NOW): Promise<DeviceConnection> {
  const made = await db.transaction((tx) => createPairingCode(tx, V[who], { athleteId: ctx.athletes[athleteKey], consent: true, consentVersion: DEVICE_CONSENT_VERSION }, now));
  const paired = await db.transaction((tx) => pairDevice(tx, { code: made.code, deviceLabel: label }, now));
  if (!paired.ok) throw new Error(`pairing failed: ${paired.error}`);
  return (await authenticateDevice(db, paired.token, now))!;
}
const send = (conn: DeviceConnection, body: unknown, now = NOW) => db.transaction((tx) => ingestWorkouts(tx, conn, body, now));
/** A valid workout on local day `date`, with only the required fields unless more are given. */
const item = (externalId: string, date: string, start: string, minutes: number, extra: Record<string, unknown> = {}) => {
  const startedAt = localToUtc(date, start);
  return { externalId, activityType: "running", startedAt: startedAt.toISOString(), endedAt: new Date(startedAt.getTime() + minutes * 60_000).toISOString(), durationSeconds: minutes * 60, ...extra };
};
const stored = (athleteKey = "maya") => db.select().from(deviceWorkouts).where(and(eq(deviceWorkouts.orgId, ctx.orgId), eq(deviceWorkouts.athleteId, ctx.athletes[athleteKey]))).orderBy(deviceWorkouts.startedAt);
const one = async (externalId: string, athleteKey = "maya") => (await stored(athleteKey)).find((w) => w.externalId === externalId);
const good = (over: Record<string, unknown> = {}) => ({ ...item("TEST-1", D(-1), "07:10", 32), ...over });
const check = (over: Record<string, unknown>) => checkWorkoutItem(good(over), NOW);
const errorOf = (over: Record<string, unknown>) => {
  const r = check(over);
  return r.ok ? null : r.error;
};

beforeAll(async () => {
  // No module seeds: nothing else is on these athletes' records, so every workout here stands alone.
  ctx = await seedOrg(TODAY, { modules: [] });
  for (const k of ["rod", "alex", "maya", "dana"]) V[k] = await viewerFor(ctx, k);
  await db.transaction((tx) => saveDeviceSettings(tx, V.rod, { familiesMayConnect: true }));
  phone = await connect("alex", "maya", "Phone one");
  secondPhone = await connect("maya", "maya", "Phone two", at(1));
  danaPhone = await connect("dana", "dana", "Dana phone");
});
beforeEach(async () => {
  await db.delete(deviceWorkouts).where(eq(deviceWorkouts.orgId, ctx.orgId));
  await db.delete(activitySessions).where(and(eq(activitySessions.orgId, ctx.orgId), eq(activitySessions.source, "device")));
});
afterAll(closeTestDb);

describe("checking one workout (pure)", () => {
  it("accepts the smallest workout and keeps every missing measurement as null", () => {
    const r = check({});
    if (!r.ok) throw new Error(r.error);
    expect(r.value).toMatchObject({ externalId: "TEST-1", activityType: "running", durationSeconds: 1920, avgHeartRate: null, maxHeartRate: null, activeEnergyKcal: null, distanceMeters: null, sourceName: null });
    const withNulls = check({ avgHeartRate: null, maxHeartRate: null, activeEnergyKcal: null, distanceMeters: null, sourceName: null });
    expect(withNulls.ok && withNulls.value).toMatchObject({ avgHeartRate: null, maxHeartRate: null, activeEnergyKcal: null, distanceMeters: null, sourceName: null });
    const blank = check({ sourceName: "   " });
    expect(blank.ok && blank.value.sourceName).toBeNull();
  });

  it("rounds measurements, cleans the source name and accepts times with any offset or fraction", () => {
    const r = check({ avgHeartRate: 141.6, maxHeartRate: 180.2, activeEnergyKcal: 310.49, distanceMeters: 5012.7, durationSeconds: 1919.6, sourceName: "  Sample\u0000 Watch  " });
    expect(r.ok && r.value).toMatchObject({ avgHeartRate: 142, maxHeartRate: 180, activeEnergyKcal: 310, distanceMeters: 5013, durationSeconds: 1920, sourceName: "Sample  Watch" });
    const startedAt = localToUtc(D(-1), "07:10");
    const local = (d: Date, offsetMinutes: number) => {
      const shifted = new Date(d.getTime() + offsetMinutes * 60_000).toISOString().slice(0, 19);
      const sign = offsetMinutes < 0 ? "-" : "+";
      const abs = Math.abs(offsetMinutes);
      return `${shifted}.123456789${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
    };
    const off = check({ startedAt: local(startedAt, -300), endedAt: local(new Date(startedAt.getTime() + 32 * 60_000), 330) });
    if (!off.ok) throw new Error(off.error);
    expect(off.value.startedAt.getTime()).toBe(startedAt.getTime() + 123);
    expect(off.value.endedAt.getTime()).toBe(startedAt.getTime() + 32 * 60_000 + 123);
  });

  it("answers each kind of bad workout with its own code, and zero is never accepted for a measurement", () => {
    const cases: [Record<string, unknown>, (typeof ITEM_ERRORS)[number]][] = [
      [{ externalId: "" }, "invalid_external_id"],
      [{ externalId: "has space" }, "invalid_external_id"],
      [{ externalId: "x".repeat(129) }, "invalid_external_id"],
      [{ externalId: 12345 }, "invalid_external_id"],
      [{ externalId: undefined }, "invalid_external_id"],
      [{ activityType: "" }, "invalid_activity_type"],
      [{ activityType: 7 }, "invalid_activity_type"],
      [{ activityType: "x".repeat(61) }, "invalid_activity_type"],
      [{ startedAt: "yesterday morning" }, "invalid_time"],
      [{ startedAt: `${D(-1)}T07:10:00` }, "invalid_time"], // no offset: the Hub would have to guess
      [{ startedAt: `${D(-1)} 07:10:00Z` }, "invalid_time"],
      [{ startedAt: 1_700_000_000 }, "invalid_time"],
      [{ endedAt: null }, "invalid_time"],
      [{ startedAt: `${D(-1)}T25:10:00Z` }, "invalid_time"],
      [{ endedAt: good().startedAt }, "end_before_start"],
      [{ endedAt: localToUtc(D(-1), "06:00").toISOString() }, "end_before_start"],
      [{ startedAt: localToUtc(D(-3), "07:00").toISOString() }, "too_long"],
      [{ durationSeconds: 0 }, "invalid_duration"],
      [{ durationSeconds: -5 }, "invalid_duration"],
      [{ durationSeconds: "1920" }, "invalid_duration"],
      [{ durationSeconds: undefined }, "invalid_duration"],
      [{ durationSeconds: 32 * 60 + 61 }, "invalid_duration"], // longer than the time between start and end
      [{ avgHeartRate: 0 }, "invalid_heart_rate"],
      [{ avgHeartRate: 24 }, "invalid_heart_rate"],
      [{ maxHeartRate: 251 }, "invalid_heart_rate"],
      [{ maxHeartRate: "180" }, "invalid_heart_rate"],
      [{ avgHeartRate: 170, maxHeartRate: 160 }, "invalid_heart_rate"],
      [{ activeEnergyKcal: 0 }, "invalid_active_energy"],
      [{ activeEnergyKcal: -1 }, "invalid_active_energy"],
      [{ activeEnergyKcal: 20_001 }, "invalid_active_energy"],
      [{ distanceMeters: 0 }, "invalid_distance"],
      [{ distanceMeters: 1_000_001 }, "invalid_distance"],
      [{ sourceName: "x".repeat(81) }, "invalid_source_name"],
      [{ sourceName: 5 }, "invalid_source_name"],
    ];
    for (const [over, code] of cases) expect(errorOf(over), JSON.stringify(over).slice(0, 60)).toBe(code);
    for (const junk of [null, 5, "workout", [], [good()]]) expect(checkWorkoutItem(junk, NOW)).toMatchObject({ ok: false });
    // The id is echoed only when it is well formed.
    expect(checkWorkoutItem({ ...good(), activityType: 1 }, NOW)).toEqual({ ok: false, error: "invalid_activity_type", externalId: "TEST-1" });
    expect(checkWorkoutItem({ ...good(), externalId: "has space" }, NOW)).toEqual({ ok: false, error: "invalid_external_id", externalId: null });
    // The edges that are allowed.
    expect(errorOf({ durationSeconds: 32 * 60 + 60 })).toBeNull();
    expect(errorOf({ durationSeconds: 1 })).toBeNull();
    expect(errorOf({ avgHeartRate: 25, maxHeartRate: 250, activeEnergyKcal: 1, distanceMeters: 1 })).toBeNull();
    expect(errorOf({ avgHeartRate: 150, maxHeartRate: 150 })).toBeNull();
  });

  it("refuses a workout from the future and one older than the window, by the server's clock", () => {
    const soon = (minutes: number) => ({ startedAt: at(minutes - 20).toISOString(), endedAt: at(minutes).toISOString(), durationSeconds: 600 });
    expect(errorOf(soon(0))).toBeNull();
    expect(errorOf(soon(5))).toBeNull(); // five minutes of clock difference is allowed
    expect(errorOf(soon(6))).toBe("in_future");
    expect(errorOf({ startedAt: at(10).toISOString(), endedAt: at(40).toISOString(), durationSeconds: 600 })).toBe("in_future");
    const old = (days: number, minutes = 0) => {
      const s = new Date(NOW.getTime() - days * 86_400_000 + minutes * 60_000);
      return { startedAt: s.toISOString(), endedAt: new Date(s.getTime() + 600_000).toISOString(), durationSeconds: 600 };
    };
    expect(errorOf(old(INGEST_MAX_AGE_DAYS, 1))).toBeNull();
    expect(errorOf(old(INGEST_MAX_AGE_DAYS, -1))).toBe("too_old");
    expect(errorOf(old(400))).toBe("too_old");
  });

  it("maps what the phone calls an activity to the fixed list, and keeps the words when it does not know them", () => {
    expect(mapActivityType("running")).toEqual({ type: "running", raw: null });
    expect(mapActivityType("  Strength_Training ")).toEqual({ type: "strength_training", raw: null });
    expect(mapActivityType("trackAndField")).toEqual({ type: "track_and_field", raw: null });
    expect(mapActivityType("traditionalStrengthTraining")).toEqual({ type: "strength_training", raw: null });
    expect(mapActivityType("highIntensityIntervalTraining")).toEqual({ type: "hiit", raw: null });
    expect(mapActivityType("Yoga")).toEqual({ type: "flexibility", raw: null });
    expect(mapActivityType("other")).toEqual({ type: "other", raw: null });
    expect(mapActivityType("Underwater Basket Weaving")).toEqual({ type: "other", raw: "Underwater Basket Weaving" });
    expect(mapActivityType("z".repeat(60)).raw).toHaveLength(60);
  });
});

describe("storing a batch", () => {
  it("stores each good workout once, tells the phone about each one, and never stores what was not asked for", async () => {
    const out = await send(phone, {
      workouts: [
        item("TEST-A", D(-1), "07:10", 32, { avgHeartRate: 142, maxHeartRate: 171, activeEnergyKcal: 310, distanceMeters: 5012, sourceName: "Sample Watch", heartRateSeries: [120, 130, 150], route: [{ lat: 1, lon: 2 }], sleepHours: 7.5, restingHeartRate: 55, hrv: 61, bodyMassKg: 50 }),
        item("TEST-B", D(-2), "18:00", 45, { activityType: "Underwater Basket Weaving" }),
        { externalId: "TEST-C", activityType: "running" },
        "not an object",
        item("TEST-D", D(-3), "06:00", 20, { distanceMeters: 0 }),
      ],
    });
    if (!out.ok) throw new Error(out.error);
    expect(out.results).toEqual([
      { index: 0, externalId: "TEST-A", status: "created" },
      { index: 1, externalId: "TEST-B", status: "created" },
      { index: 2, externalId: "TEST-C", status: "rejected", error: "invalid_time" },
      { index: 3, externalId: null, status: "rejected", error: "invalid_item" },
      { index: 4, externalId: "TEST-D", status: "rejected", error: "invalid_distance" },
    ]);
    expect(out.counts).toEqual({ created: 2, updated: 0, unchanged: 0, rejected: 3, deleted: 0 });
    expect(out.serverTime.getTime()).toBe(NOW.getTime());

    const rows = await stored();
    expect(rows.map((r) => r.externalId)).toEqual(["TEST-B", "TEST-A"]);
    const a = rows[1];
    expect(a).toMatchObject({ provider: "apple_health", connectionId: phone.id, activityType: "running", activityTypeRaw: null, localDate: D(-1), durationSeconds: 1920, avgHeartRate: 142, maxHeartRate: 171, activeEnergyKcal: 310, distanceMeters: 5012, sourceName: "Sample Watch", matchState: "unmatched", activitySessionId: null, duplicateOfId: null });
    expect(a.receivedAt.getTime()).toBe(NOW.getTime());
    expect(rows[0]).toMatchObject({ activityType: "other", activityTypeRaw: "Underwater Basket Weaving", avgHeartRate: null, maxHeartRate: null, activeEnergyKcal: null, distanceMeters: null, sourceName: null });
    // Only the summary columns exist: nothing the phone added on its own is anywhere in the row.
    const text = JSON.stringify(rows);
    for (const never of ["heartRateSeries", "route", "sleep", "resting", "hrv", "bodyMass", "7.5", "\"lat\""]) expect(text).not.toContain(never);
    expect(Object.keys(a).sort()).toEqual(
      ["activeEnergyKcal", "activitySessionId", "activityType", "activityTypeRaw", "athleteId", "avgHeartRate", "connectionId", "createdAt", "distanceMeters", "duplicateOfId", "durationSeconds", "endedAt", "externalId", "id", "isDemo", "localDate", "matchDecidedAt", "matchDecidedBy", "matchState", "matchedActivitySessionId", "matchedBookingId", "matchedEventDate", "matchedEventId", "matchedWorkoutId", "maxHeartRate", "orgId", "provider", "ratedAs", "ratedAt", "ratedBy", "receivedAt", "sourceName", "startedAt", "updatedAt"].sort(),
    );
    // A workout alone writes no load row: its load is not known until someone rates it.
    expect(await db.select().from(activitySessions).where(and(eq(activitySessions.orgId, ctx.orgId), eq(activitySessions.source, "device")))).toHaveLength(0);

    const [conn] = await db.select().from(deviceConnections).where(eq(deviceConnections.id, phone.id));
    expect(conn.lastSyncAt?.getTime()).toBe(NOW.getTime());
    const me = await deviceMe(db, conn, at(1));
    expect(me.lastSyncAt?.getTime()).toBe(NOW.getTime());
    expect(me.newestWorkoutEndedAt?.getTime()).toBe(a.endedAt.getTime());
    expect(me.newestWorkoutReceivedAt?.getTime()).toBe(NOW.getTime());
  });

  it("sending the same batch again changes nothing, from the same phone or from the family's other phone", async () => {
    const batch = { workouts: [item("TEST-A", D(-1), "07:10", 32, { avgHeartRate: 142 }), item("TEST-B", D(-2), "18:00", 45)] };
    await send(phone, batch);
    const before = await stored();
    const auditsBefore = (await db.select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.action, "anywhere.device.sync")))).length;
    for (const [conn, when] of [[phone, at(5)], [secondPhone, at(6)], [phone, at(7)]] as const) {
      const again = await send(conn, batch, when);
      if (!again.ok) throw new Error(again.error);
      expect(again.counts).toEqual({ created: 0, updated: 0, unchanged: 2, rejected: 0, deleted: 0 });
      expect(again.results.map((r) => r.status)).toEqual(["unchanged", "unchanged"]);
    }
    const after = await stored();
    expect(after.map((r) => [r.id, r.connectionId, r.updatedAt.getTime(), r.receivedAt.getTime()])).toEqual(before.map((r) => [r.id, r.connectionId, r.updatedAt.getTime(), r.receivedAt.getTime()]));
    // A sync that changed nothing writes no audit line; the phone is still seen.
    expect((await db.select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.action, "anywhere.device.sync")))).length).toBe(auditsBefore);
    const [conn] = await db.select().from(deviceConnections).where(eq(deviceConnections.id, phone.id));
    expect(conn.lastSyncAt?.getTime()).toBe(at(7).getTime());
  });

  it("the same id twice in one batch is one workout, and two phones sending at once make one row", async () => {
    const twice = await send(phone, { workouts: [item("TEST-A", D(-1), "07:10", 32), item("TEST-A", D(-1), "07:10", 32), item("TEST-A", D(-1), "07:10", 34)] });
    if (!twice.ok) throw new Error(twice.error);
    expect(twice.results.map((r) => r.status)).toEqual(["created", "unchanged", "updated"]);
    expect(await stored()).toHaveLength(1);
    expect((await one("TEST-A"))!.durationSeconds).toBe(34 * 60);

    const batch = { workouts: [item("TEST-RACE", D(-4), "09:00", 30)] };
    const both = await Promise.all([send(phone, batch, at(1)), send(secondPhone, batch, at(1)), send(phone, batch, at(1))]);
    expect(both.map((r) => r.ok && r.results[0].status).sort()).toEqual(["created", "unchanged", "unchanged"]);
    expect((await stored()).filter((r) => r.externalId === "TEST-RACE")).toHaveLength(1);
  });

  it("a changed workout is updated in place; another athlete with the same id has their own", async () => {
    await send(phone, { workouts: [item("TEST-A", D(-1), "07:10", 32, { avgHeartRate: 142, distanceMeters: 5000 })] });
    const first = (await one("TEST-A"))!;
    const changed = await send(secondPhone, { workouts: [item("TEST-A", D(-1), "07:12", 30, { activityType: "walking", maxHeartRate: 150 })] }, at(9));
    expect(changed.ok && changed.results).toEqual([{ index: 0, externalId: "TEST-A", status: "updated" }]);
    const second = (await one("TEST-A"))!;
    expect(second.id).toBe(first.id);
    // What the phone no longer sends is no longer known: null, not the old value and not zero.
    expect(second).toMatchObject({ activityType: "walking", durationSeconds: 1800, avgHeartRate: null, maxHeartRate: 150, distanceMeters: null, connectionId: secondPhone.id });
    expect(second.receivedAt.getTime()).toBe(first.receivedAt.getTime());
    expect(second.updatedAt.getTime()).toBe(at(9).getTime());

    await send(danaPhone, { workouts: [item("TEST-A", D(-1), "12:00", 20)] });
    expect(await stored("dana")).toHaveLength(1);
    expect(await stored("maya")).toHaveLength(1);
    expect((await one("TEST-A", "dana"))!.id).not.toBe(first.id);
    // And Dana's phone cannot take Maya's away.
    const del = await send(danaPhone, { deleted: ["TEST-A"] }, at(10));
    expect(del.ok && del.counts.deleted).toBe(1);
    expect(await stored("dana")).toHaveLength(0);
    expect(await stored("maya")).toHaveLength(1);
  });

  it("files a late-night workout under the facility's day, not the UTC day", async () => {
    await send(phone, { workouts: [item("TEST-LATE", D(-1), "23:20", 30), item("TEST-EARLY", D(-1), "00:10", 20)] });
    expect((await one("TEST-LATE"))!.localDate).toBe(D(-1));
    expect((await one("TEST-EARLY"))!.localDate).toBe(D(-1));
    expect((await one("TEST-LATE"))!.startedAt.toISOString().slice(0, 10)).toBe(TODAY); // already tomorrow in UTC
  });

  it("refuses a body that is not a batch, and a batch over the limit, without storing anything", async () => {
    for (const body of [null, "text", 5, [], {}, { workouts: {} }, { workouts: [], deleted: "x" }, { deleted: 7 }]) expect(await send(phone, body), JSON.stringify(body)).toEqual({ ok: false, error: "invalid_request" });
    const many = Array.from({ length: INGEST_MAX_ITEMS + 1 }, (_, i) => item(`TEST-${i}`, D(-1), "07:10", 32));
    expect(await send(phone, { workouts: many })).toEqual({ ok: false, error: "too_many_items" });
    expect(await send(phone, { deleted: many.map((m) => m.externalId) })).toEqual({ ok: false, error: "too_many_items" });
    expect(await stored()).toHaveLength(0);
    const empty = await send(phone, { workouts: [] });
    expect(empty.ok && empty.counts).toEqual({ created: 0, updated: 0, unchanged: 0, rejected: 0, deleted: 0 });
    const full = await send(phone, { workouts: Array.from({ length: INGEST_MAX_ITEMS }, (_, i) => item(`TEST-${i}`, D(-(1 + (i % 20))), `${String(i % 5).padStart(2, "0")}:00`, 10)) });
    expect(full.ok && full.counts.created).toBe(INGEST_MAX_ITEMS);
  });

  it("the audit line for a sync carries counts only", async () => {
    await send(phone, { workouts: [item("TEST-AUDIT-MARKER", D(-1), "07:10", 32, { avgHeartRate: 143, sourceName: "Source-name-marker" }), { externalId: "TEST-BAD-MARKER" }] });
    const audits = await db.select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.action, "anywhere.device.sync"), eq(auditEvents.entityId, phone.id)));
    expect(audits.length).toBeGreaterThan(0);
    const last = audits.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[audits.length - 1];
    expect(last.summary).toBe("Apple Watch sync: 1 new, 0 changed, 0 removed, 1 refused. Matching: 0 attached, 0 released, 0 second recordings.");
    expect(last.actorUserId).toBeNull();
    for (const a of audits) for (const marker of ["TEST-AUDIT-MARKER", "TEST-BAD-MARKER", "Source-name-marker", "143"]) expect(JSON.stringify([a.summary, a.before, a.after])).not.toContain(marker);
  });
});

describe("taking workouts away", () => {
  it("the phone's deleted list removes those workouts and reports each id", async () => {
    await send(phone, { workouts: [item("TEST-A", D(-1), "07:10", 32), item("TEST-B", D(-2), "18:00", 45)] });
    const out = await send(secondPhone, { deleted: ["TEST-A", "TEST-NEVER", "has space", 7, "TEST-A"] }, at(3));
    if (!out.ok) throw new Error(out.error);
    expect(out.deleted).toEqual([
      { index: 0, externalId: "TEST-A", status: "deleted" },
      { index: 1, externalId: "TEST-NEVER", status: "not_found" },
      { index: 2, externalId: null, status: "rejected", error: "invalid_external_id" },
      { index: 3, externalId: null, status: "rejected", error: "invalid_external_id" },
      { index: 4, externalId: "TEST-A", status: "not_found" },
    ]);
    expect(out.counts).toEqual({ created: 0, updated: 0, unchanged: 0, rejected: 0, deleted: 1 });
    expect((await stored()).map((r) => r.externalId)).toEqual(["TEST-B"]);
    // Deleting again is not an error, and the workout can come back if the phone sends it again.
    const again = await send(phone, { deleted: ["TEST-A"] }, at(4));
    expect(again.ok && again.deleted).toEqual([{ index: 0, externalId: "TEST-A", status: "not_found" }]);
    const back = await send(phone, { workouts: [item("TEST-A", D(-1), "07:10", 32)] }, at(5));
    expect(back.ok && back.results[0].status).toBe("created");
  });

  it("a workout a person had rated takes its one load row with it; a changed one keeps the rating and follows the watch's minutes", async () => {
    await send(phone, { workouts: [item("TEST-A", D(-1), "07:10", 32), item("TEST-B", D(-2), "18:00", 45)] });
    for (const id of ["TEST-A", "TEST-B"]) await db.transaction(async (tx) => rateWorkout(tx, V.maya, { workoutId: (await one(id))!.id, rpe: 6 }, at(1)));
    const loadRows = () => db.select().from(activitySessions).where(and(eq(activitySessions.orgId, ctx.orgId), eq(activitySessions.athleteId, ctx.athletes.maya), eq(activitySessions.source, "device")));
    expect((await loadRows()).map((r) => [r.activityDate, r.durationMinutes, r.sessionRpe]).sort()).toEqual([[D(-1), 32, 6], [D(-2), 45, 6]].sort());

    const changed = await send(phone, { workouts: [item("TEST-B", D(-2), "18:00", 51)] }, at(2));
    expect(changed.ok && changed.results[0].status).toBe("updated");
    expect((await loadRows()).find((r) => r.activityDate === D(-2))).toMatchObject({ durationMinutes: workoutMinutes(51 * 60), sessionRpe: 6 });
    expect((await one("TEST-B"))!.ratedBy).toBe(V.maya.userId);

    const out = await send(phone, { deleted: ["TEST-A"] }, at(3));
    expect(out.ok && out.counts.deleted).toBe(1);
    expect((await loadRows()).map((r) => r.activityDate)).toEqual([D(-2)]);
    expect(await stored()).toHaveLength(1);
  });
});

describe("the database's own rules (hand-written CHECKs), whatever the code does", () => {
  // Each change is tried in its own transaction and must be refused by the named constraint.
  const refused = async (change: () => Promise<unknown>, constraint: string) => {
    let message = "";
    try {
      await change();
    } catch (e) {
      message = `${(e as Error).message} ${String((e as { cause?: { constraint?: string; message?: string } }).cause?.constraint ?? "")} ${String((e as { cause?: { message?: string } }).cause?.message ?? "")}`;
    }
    expect(message, `expected ${constraint} to refuse`).toContain(constraint);
  };

  it("a zero can never stand in for a measurement that is not known, and a workout cannot end before it starts", async () => {
    await send(phone, { workouts: [item("TEST-A", D(-1), "07:10", 32)] });
    const w = (await one("TEST-A"))!;
    const set = (values: Partial<typeof deviceWorkouts.$inferInsert>) => () => db.update(deviceWorkouts).set(values).where(eq(deviceWorkouts.id, w.id));
    await refused(set({ avgHeartRate: 0 }), "device_workouts_heart_rate_ck");
    await refused(set({ maxHeartRate: 0 }), "device_workouts_heart_rate_ck");
    await refused(set({ avgHeartRate: 180, maxHeartRate: 150 }), "device_workouts_heart_rate_ck");
    await refused(set({ activeEnergyKcal: 0 }), "device_workouts_no_zero_ck");
    await refused(set({ distanceMeters: 0 }), "device_workouts_no_zero_ck");
    await refused(set({ durationSeconds: 0 }), "device_workouts_duration_ck");
    await refused(set({ endedAt: w.startedAt, durationSeconds: 1 }), "device_workouts_times_ck");
    await refused(set({ activityType: "sleep" as never }), "device_workouts_type_ck");
    // Nothing above changed the row.
    expect(await one("TEST-A")).toEqual(w);
  });

  it("a workout that stands alone has no target, an attached one has no load row of its own, and a decision names its person", async () => {
    await send(phone, { workouts: [item("TEST-A", D(-1), "07:10", 32), item("TEST-B", D(-2), "18:00", 45)] });
    const a = (await one("TEST-A"))!;
    const b = (await one("TEST-B"))!;
    const { activitySessionId } = await db.transaction((tx) => rateWorkout(tx, V.maya, { workoutId: a.id, rpe: 5 }, at(1)));
    const set = (id: string, values: Partial<typeof deviceWorkouts.$inferInsert>) => () => db.update(deviceWorkouts).set(values).where(eq(deviceWorkouts.id, id));
    // Standing alone and pointing at something at the same time.
    await refused(set(b.id, { matchedActivitySessionId: activitySessionId }), "device_workouts_alone_ck");
    // Attached (by the rule) while still carrying its own load row: that would count the activity twice.
    await refused(set(a.id, { matchState: "auto", matchedWorkoutId: null, matchedActivitySessionId: activitySessionId }), "device_workouts_own_load_ck");
    // "A person decided" with no person.
    await refused(set(b.id, { matchState: "detached" }), "device_workouts_decided_ck");
    // A second recording cannot be a duplicate of itself.
    await refused(set(b.id, { duplicateOfId: b.id }), "device_workouts_duplicate_ck");
  });

  it("a connection is either live with a token hash or ended with none, and a pairing code cannot outlive ten minutes", async () => {
    const live = (await db.select().from(deviceConnections).where(eq(deviceConnections.id, danaPhone.id)))[0];
    expect(live.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    const set = (values: Partial<typeof deviceConnections.$inferInsert>) => () => db.update(deviceConnections).set(values).where(eq(deviceConnections.id, danaPhone.id));
    await refused(set({ revokedAt: at(5), revokedVia: "family", revokedBy: V.dana.userId }), "device_connections_revoked_ck"); // ended, hash still there
    await refused(set({ tokenHash: null }), "device_connections_revoked_ck"); // live, no hash
    await refused(set({ tokenHash: "not-a-hash" }), "device_connections_token_ck");
    await refused(() => db.update(devicePairingCodes).set({ expiresAt: at(60 * 24) }).where(eq(devicePairingCodes.orgId, ctx.orgId)), "device_pairing_codes_expiry_ck");
    expect((await db.select().from(deviceConnections).where(eq(deviceConnections.id, danaPhone.id)))[0]).toEqual(live);
  });
});
