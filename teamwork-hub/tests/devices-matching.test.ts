import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import { activitySessions, anywhereAfterChecks, anywhereSportLogs, auditEvents, bookings, deviceConnections, deviceWorkouts, scheduleSessions, serviceTypes } from "@/db/schema";
import { AuthzError, athleteCapabilities, type Viewer } from "@/lib/authz/policy";
import { athleteActivity, workloadBoard, type ActivityItem } from "@/lib/anywhere/activity-record";
import { afterCheckTarget, saveAfterCheck } from "@/lib/anywhere/after-check";
import { DEVICE_CONSENT_VERSION, saveDeviceSettings } from "@/lib/anywhere/device-common";
import { ingestWorkouts } from "@/lib/anywhere/device-ingest";
import { MATCH_MIN_OVERLAP_SECONDS, MATCH_MIN_OVERLAP_SHARE, autoMatchStillHolds, decideMatch, isDuplicateRecording, overlapSeconds, overlapShare, overlapsSubstantially, type MatchCandidate } from "@/lib/anywhere/device-match";
import { athleteWatchWorkouts, attachWorkout, detachWorkout, rateWorkout, resetWorkoutMatch, watchWorkoutDetail } from "@/lib/anywhere/device-workouts";
import { authenticateDevice, createPairingCode, disconnectAndDeleteDeviceData, disconnectDevice, pairDevice, type DeviceConnection } from "@/lib/anywhere/devices";
import { trainingRecommendations } from "@/lib/anywhere/recommend";
import { addEvent, createSeason, logSport } from "@/lib/anywhere/season";
import { FORMULAS } from "@/lib/science/formulas";
import { loadEntries, loadOrigin } from "@/lib/science/load";
import { addDaysYmd, localToUtc, startOfWeekYmd, todayLocal } from "@/lib/time";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";

/**
 * device_workout_match_v1 and the rule behind it: one activity is counted once.
 * "Now" is fixed at noon today (facility time); every scenario has its own past day, so the file
 * passes on any weekday and at any time of day. Every workout here is made up.
 */
type Ctx = Awaited<ReturnType<typeof seedOrg>>;
const TODAY = todayLocal();
const NOW = localToUtc(TODAY, "12:00");
const D = (n: number) => addDaysYmd(TODAY, n);
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const LAST_WEEK = addDaysYmd(startOfWeekYmd(TODAY), -7);
const LW = (n: number) => addDaysYmd(LAST_WEEK, n);
const db = testDb();
let ctx: Ctx;
let other: Ctx;
const V: Record<string, Viewer> = {};
const E: Record<string, string> = {};
const P: Record<string, DeviceConnection> = {};
const TOKEN: Record<string, string> = {};

async function connect(key: string, who: string, athleteKey: string, now = NOW) {
  const made = await db.transaction((tx) => createPairingCode(tx, V[who], { athleteId: ctx.athletes[athleteKey], consent: true, consentVersion: DEVICE_CONSENT_VERSION }, now));
  const paired = await db.transaction((tx) => pairDevice(tx, { code: made.code, deviceLabel: `Test phone ${key}` }, now));
  if (!paired.ok) throw new Error(`pairing failed: ${paired.error}`);
  TOKEN[key] = paired.token;
  P[key] = (await authenticateDevice(db, paired.token, now))!;
}
async function send(phone: string, body: unknown, now = NOW) {
  const out = await db.transaction((tx) => ingestWorkouts(tx, P[phone], body, now));
  if (!out.ok) throw new Error(out.error);
  return out;
}
const w = (externalId: string, date: string, start: string, minutes: number, extra: Record<string, unknown> = {}) => {
  const startedAt = localToUtc(date, start);
  return { externalId, activityType: "running", startedAt: startedAt.toISOString(), endedAt: new Date(startedAt.getTime() + minutes * 60_000).toISOString(), durationSeconds: minutes * 60, ...extra };
};
const row = async (externalId: string) => (await db.select().from(deviceWorkouts).where(and(eq(deviceWorkouts.orgId, ctx.orgId), eq(deviceWorkouts.externalId, externalId))))[0];
/** Every load row on one athlete's day, whatever wrote it. This is what "counted once" is checked against. */
const loadRows = (athleteKey: string, date: string) => db.select().from(activitySessions).where(and(eq(activitySessions.orgId, ctx.orgId), eq(activitySessions.athleteId, ctx.athletes[athleteKey]), eq(activitySessions.activityDate, date)));
const dayLoad = async (athleteKey: string, date: string) => (await loadEntries(db, ctx.orgId, ctx.athletes[athleteKey], date, date)).map((r) => r.load);
const record = (who: string, athleteKey: string, from = D(-20), to = TODAY) => athleteActivity(db, V[who], ctx.athletes[athleteKey], { from, to }, NOW);
const linesOn = async (athleteKey: string, date: string, who = "rod"): Promise<ActivityItem[]> => (await record(who, athleteKey)).items.filter((i) => i.date === date);
const detail = (who: string, externalId: string) => row(externalId).then((r) => watchWorkoutDetail(db, V[who], r.id, NOW));
const rate = (who: string, externalId: string, rpe: number, now = at(1)) => row(externalId).then((r) => db.transaction((tx) => rateWorkout(tx, V[who], { workoutId: r.id, rpe }, now)));
const attach = (who: string, externalId: string, kind: string, targetId: string, now = at(1)) => row(externalId).then((r) => db.transaction((tx) => attachWorkout(tx, V[who], { workoutId: r.id, kind, targetId }, now)));
const detach = (who: string, externalId: string, now = at(1)) => row(externalId).then((r) => db.transaction((tx) => detachWorkout(tx, V[who], r.id, now)));
const reset = (who: string, externalId: string, now = at(1)) => row(externalId).then((r) => db.transaction((tx) => resetWorkoutMatch(tx, V[who], r.id, now)));
const answer = (who: string, eventKey: string, date: string, answers: Record<string, unknown>) => db.transaction((tx) => saveAfterCheck(tx, V[who], { eventId: E[eventKey], occurrenceDate: date, ...answers }, NOW));
const seasons: Record<string, string> = {};
async function event(key: string, who: string, athleteKey: string, kind: string, date: string, startTime: string | null, durationMinutes: number | null) {
  if (!seasons[athleteKey]) seasons[athleteKey] = (await db.transaction((tx) => createSeason(tx, V[who], { athleteId: ctx.athletes[athleteKey], sport: "Volleyball", teamName: "Sample Club", startsOn: D(-45), endsOn: D(30) }))).id;
  E[key] = (await db.transaction((tx) => addEvent(tx, V[who], { seasonId: seasons[athleteKey], kind, repeat: "once", date, ...(startTime ? { startTime } : {}), durationMinutes }))).id;
}

beforeAll(async () => {
  // No module seeds: nothing is on these athletes' records except what each test puts there.
  ctx = await seedOrg(TODAY, { modules: [] });
  other = await seedOrg(TODAY, { modules: [] });
  for (const k of ["rod", "erin", "marcus", "tess", "alex", "jordan", "chris", "sam", "casey", "maya", "dana"]) V[k] = await viewerFor(ctx, k);
  V.otherOwner = await viewerFor(other, "rod");
  await db.transaction((tx) => saveDeviceSettings(tx, V.rod, { familiesMayConnect: true }));
  await connect("maya", "alex", "maya");
  await connect("dana", "dana", "dana");
});
afterAll(closeTestDb);

describe("the rule (pure)", () => {
  const t = (hhmm: string) => localToUtc("2026-03-02", hhmm);
  const win = (from: string, to: string) => ({ startedAt: t(from), endedAt: t(to), localDate: "2026-03-02" });
  const cand = (id: string, from: string | null, to: string | null, extra: Partial<MatchCandidate> = {}): MatchCandidate => ({ kind: "event", id, date: "2026-03-02", type: "Practice", title: "Practice", from: "Sample Club", startsAt: from ? t(from) : null, endsAt: to ? t(to) : null, ...extra });

  it("is in the formula registry with its threshold spelled out", () => {
    const f = FORMULAS.device_workout_match_v1;
    expect(f).toBeTruthy();
    expect(f.definition).toMatch(/at least 50% of the shorter of the two and at least 5 minutes/);
    expect(f.definition).toMatch(/exactly one timed item/);
    expect(f.definition).toMatch(/Something with no time does not stop an automatic match/);
    expect(f.definition).toMatch(/never heart rate, calories or any health answer/);
    expect(MATCH_MIN_OVERLAP_SHARE).toBe(0.5);
    expect(MATCH_MIN_OVERLAP_SECONDS).toBe(300);
  });

  it("substantial overlap = at least half of the shorter of the two, and at least five minutes", () => {
    const practice = { startedAt: t("16:00"), endedAt: t("17:30") };
    expect(overlapSeconds(win("16:05", "17:25"), practice)).toBe(80 * 60);
    expect(overlapShare(win("16:05", "17:25"), practice)).toBe(1);
    expect(overlapsSubstantially(win("16:05", "17:25"), practice)).toBe(true);
    expect(overlapsSubstantially(win("16:20", "18:10"), practice)).toBe(true); // started late, ran long: 70 of 90
    expect(overlapsSubstantially(win("15:00", "16:45"), practice)).toBe(true); // exactly half of the practice
    expect(overlapsSubstantially(win("15:00", "16:44"), practice)).toBe(false);
    expect(overlapsSubstantially(win("17:20", "18:20"), practice)).toBe(false); // ten minutes of an hour
    expect(overlapsSubstantially(win("17:30", "18:00"), practice)).toBe(false); // touching is not overlapping
    expect(overlapsSubstantially(win("09:00", "09:40"), practice)).toBe(false);
    // A short walk inside a long practice is all inside it, so it counts; four minutes never does.
    expect(overlapsSubstantially(win("16:30", "16:40"), practice)).toBe(true);
    expect(overlapsSubstantially(win("16:30", "16:34"), practice)).toBe(false);
    expect(overlapsSubstantially(win("16:30", "16:35"), practice)).toBe(true);
    expect(overlapShare(win("16:00", "16:00"), practice)).toBe(0);
  });

  it("attaches on its own only when exactly one timed item overlaps", () => {
    const practice = cand("p", "16:00", "17:30");
    expect(decideMatch(win("16:05", "17:25"), [practice])).toEqual({ auto: practice, offers: [] });
    // Other timed things on the day that do not overlap do not get in the way.
    const morning = cand("m", "06:45", "07:30", { type: "School workout" });
    const booking = cand("b", "18:00", "19:00", { kind: "booking", type: "Teamwork session" });
    expect(decideMatch(win("16:05", "17:25"), [morning, practice, booking]).auto).toBe(practice);
    expect(decideMatch(win("18:02", "18:58"), [morning, practice, booking]).auto).toBe(booking);
    // Nothing overlaps: it stands alone and there is nothing to ask.
    expect(decideMatch(win("12:00", "12:30"), [morning, practice, booking])).toEqual({ auto: null, offers: [] });
    expect(decideMatch(win("12:00", "12:30"), [])).toEqual({ auto: null, offers: [] });
    // The same practice on another day is not this workout's practice.
    expect(decideMatch(win("16:05", "17:25"), [{ ...practice, date: "2026-03-03" }])).toEqual({ auto: null, offers: [] });
  });

  it("asks instead of guessing: two overlapping items, an item with no time, a start with no end, a line somebody typed", () => {
    const practice = cand("p", "16:00", "17:30");
    const sameOnSecondCalendar = cand("q", "16:00", "17:30", { from: "School calendar" });
    const two = decideMatch(win("16:05", "17:25"), [sameOnSecondCalendar, practice]);
    expect(two.auto).toBeNull();
    expect(two.offers.map((o) => o.id)).toEqual(["p", "q"]);

    const untimed = cand("t", null, null, { type: "Tournament" });
    expect(decideMatch(win("09:00", "11:00"), [untimed])).toEqual({ auto: null, offers: [untimed] });
    // Something with no time does not stop a clean match with the one practice on the calendar...
    expect(decideMatch(win("16:05", "17:25"), [practice, untimed])).toEqual({ auto: practice, offers: [] });
    // ...and is offered together with the timed ones when the Hub has to ask anyway.
    expect(decideMatch(win("16:05", "17:25"), [practice, sameOnSecondCalendar, untimed]).offers.map((o) => o.id)).toEqual(["p", "q", "t"]);

    const startOnly = cand("s", "16:00", null, { assumedEndsAt: t("18:00") });
    expect(decideMatch(win("16:10", "17:10"), [startOnly])).toEqual({ auto: null, offers: [startOnly] });
    expect(decideMatch(win("07:00", "07:30"), [startOnly])).toEqual({ auto: null, offers: [] }); // nowhere near its assumed two hours
    expect(decideMatch(win("07:00", "07:30"), [startOnly, cand("m", "06:45", "07:30")]).auto?.id).toBe("m");
    // A start with no end at the same time of day as a timed session is a second candidate: ask.
    const session = cand("b", "16:30", "17:30", { kind: "booking", type: "Teamwork session" });
    const clash = decideMatch(win("16:35", "17:25"), [startOnly, session]);
    expect(clash.auto).toBeNull();
    expect(clash.offers.map((o) => o.id)).toEqual(["s", "b"]);

    const typed = cand("a", null, null, { kind: "activity", type: "Practice", note: "Entered by hand, 60 min" });
    expect(decideMatch(win("15:00", "16:00"), [typed])).toEqual({ auto: null, offers: [typed] });
    expect(decideMatch(win("16:05", "17:25"), [typed, practice]).auto).toBe(practice);
  });

  it("a match the rule made stays while its target is still there and still overlaps; two recordings of one stretch are one", () => {
    const practice = cand("p", "16:00", "17:30");
    const target = { kind: "event" as const, id: "p", date: "2026-03-02" };
    expect(autoMatchStillHolds(win("16:05", "17:25"), target, [practice])).toBe(true);
    expect(autoMatchStillHolds(win("16:05", "17:25"), target, [practice, cand("q", "16:00", "17:30"), cand("t", null, null)])).toBe(true); // new ambiguity alone does not undo it
    expect(autoMatchStillHolds(win("16:05", "17:25"), target, [])).toBe(false); // the practice was removed
    expect(autoMatchStillHolds(win("16:05", "17:25"), target, [cand("p", "19:00", "20:30")])).toBe(false); // moved to the evening
    expect(autoMatchStillHolds(win("16:05", "17:25"), target, [cand("p", "16:00", null)])).toBe(false); // lost its end time
    expect(isDuplicateRecording(win("07:00", "07:40"), win("07:01", "07:39"))).toBe(true);
    expect(isDuplicateRecording(win("07:00", "07:40"), win("08:00", "08:40"))).toBe(false);
  });
});

describe("matched: a workout during a practice sits beside the practice and adds no second entry", () => {
  it("is attached on arrival, shows beside the practice, fills in the check, and the typed answer is what counts", async () => {
    await event("practice", "maya", "maya", "practice", D(-2), "16:00", 90);
    const out = await send("maya", { workouts: [w("M-PRACTICE", D(-2), "16:05", 80, { activityType: "volleyball", avgHeartRate: 143, maxHeartRate: 187, activeEnergyKcal: 431 })] });
    expect(out.match).toEqual({ attached: 1, released: 0, duplicates: 0 });
    expect(await row("M-PRACTICE")).toMatchObject({ matchState: "auto", matchedEventId: E.practice, matchedEventDate: D(-2), matchedBookingId: null, matchDecidedBy: null, activitySessionId: null });
    // The sync wrote no load row: the practice is not answered yet, so its load is not known.
    expect(await loadRows("maya", D(-2))).toHaveLength(0);
    let lines = await linesOn("maya", D(-2));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ key: `e:${E.practice}:${D(-2)}`, status: "not_answered", minutes: null, effort: null, load: null, watch: { minutes: 80, count: 1, label: "Apple Watch", own: false, asking: false } });

    // The check is prefilled from the watch (the page marks it and lets the person change it).
    expect((await afterCheckTarget(db, V.maya, E.practice, D(-2), NOW)).watchMinutes).toBe(80);
    await expect(rate("maya", "M-PRACTICE", 6)).rejects.toThrow(/attached to something already on the record/);

    // The person types 85 minutes, not the watch's 80: 85 is what counts.
    await answer("maya", "practice", D(-2), { participated: "yes", durationMinutes: 85, rpe: 6 });
    const rows = await loadRows("maya", D(-2));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "sport", durationMinutes: 85, sessionRpe: 6 });
    expect(await dayLoad("maya", D(-2))).toEqual([510]);
    lines = await linesOn("maya", D(-2));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ minutes: 85, effort: 6, load: 510, status: "logged", recordedBy: "after_check", watch: { minutes: 80, own: false } });
    expect(await row("M-PRACTICE")).toMatchObject({ matchState: "auto", matchedEventId: E.practice, activitySessionId: null });
  });

  it("syncing again, with or without changes, never adds a row or moves the typed numbers", async () => {
    const again = await send("maya", { workouts: [w("M-PRACTICE", D(-2), "16:05", 80, { activityType: "volleyball", avgHeartRate: 143, maxHeartRate: 187, activeEnergyKcal: 431 })] }, at(2));
    expect(again.counts.unchanged).toBe(1);
    const changed = await send("maya", { workouts: [w("M-PRACTICE", D(-2), "16:05", 78, { activityType: "volleyball", avgHeartRate: 143, maxHeartRate: 187, activeEnergyKcal: 431 })] }, at(3));
    expect(changed.counts.updated).toBe(1);
    expect(changed.match).toEqual({ attached: 0, released: 0, duplicates: 0 });
    const rows = await loadRows("maya", D(-2));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "sport", durationMinutes: 85, sessionRpe: 6 });
    const [line] = await linesOn("maya", D(-2));
    expect(line).toMatchObject({ minutes: 85, load: 510, watch: { minutes: 78, count: 1 } });
    expect((await afterCheckTarget(db, V.maya, E.practice, D(-2), NOW)).watchMinutes).toBe(78);
  });

  it("a Teamwork session the athlete is booked into works the same way, and lets go when the booking is cancelled", async () => {
    const [service] = await db.insert(serviceTypes).values({ orgId: ctx.orgId, name: "Sample class", kind: "class" }).returning();
    const [session] = await db.insert(scheduleSessions).values({ orgId: ctx.orgId, serviceTypeId: service.id, title: "Sample performance class", startsAt: localToUtc(D(-6), "17:00"), endsAt: localToUtc(D(-6), "18:00"), timezone: "America/Indiana/Indianapolis", capacity: 10 }).returning();
    const [booking] = await db.insert(bookings).values({ orgId: ctx.orgId, sessionId: session.id, athleteId: ctx.athletes.maya, status: "booked" }).returning();
    const out = await send("maya", { workouts: [w("M-GYM", D(-6), "17:02", 56, { activityType: "strength_training" })] });
    expect(out.match.attached).toBe(1);
    expect(await row("M-GYM")).toMatchObject({ matchState: "auto", matchedBookingId: booking.id, matchedEventId: null });
    expect(await loadRows("maya", D(-6))).toHaveLength(0);
    let lines = await linesOn("maya", D(-6));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ key: `b:${booking.id}`, source: "teamwork", type: "Teamwork session", minutes: null, load: null, watch: { minutes: 56, own: false } });
    expect((await detail("maya", "M-GYM")).workout).toMatchObject({ standing: "attached", attachedTo: { kind: "booking", id: booking.id, byPerson: false } });

    await db.update(bookings).set({ status: "cancelled" }).where(eq(bookings.id, booking.id));
    const after = await send("maya", { workouts: [] }, at(4));
    expect(after.match.released).toBe(1);
    expect(await row("M-GYM")).toMatchObject({ matchState: "unmatched", matchedBookingId: null });
    lines = await linesOn("maya", D(-6));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ key: `d:${(await row("M-GYM")).id}`, minutes: 56, watch: { own: true, asking: false } });
  });
});

describe("unmatched: a workout nothing else explains is its own entry, counted once", () => {
  it("shows with its minutes, effort Not answered and load not known; nobody but the people who answer effort may rate it", async () => {
    const out = await send("maya", { workouts: [w("M-RUN", D(-7), "07:10", 32, { distanceMeters: 5012, sourceName: "Sample Watch" })] });
    expect(out.match).toEqual({ attached: 0, released: 0, duplicates: 0 });
    const id = (await row("M-RUN")).id;
    expect(await row("M-RUN")).toMatchObject({ matchState: "unmatched", activitySessionId: null, ratedBy: null });
    expect(await loadRows("maya", D(-7))).toHaveLength(0);
    expect(await dayLoad("maya", D(-7))).toEqual([]);
    const lines = await linesOn("maya", D(-7));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ key: `d:${id}`, source: "outside", type: "Running", from: "Apple Watch", minutes: 32, effort: null, load: null, status: "logged", recordedBy: "device", watch: { minutes: 32, own: true, asking: false, href: `/anywhere/devices/workout/${id}` } });
    expect((await detail("maya", "M-RUN")).workout).toMatchObject({ standing: "own", offers: [], effort: null, load: null, minutes: 32, distanceMeters: 5012, sourceName: "Sample Watch" });

    // Maya is 15: a parent reads, the athlete answers. Another family and another gym get nothing.
    for (const who of ["alex", "jordan", "chris", "otherOwner"]) await expect(rate(who, "M-RUN", 5), who).rejects.toBeInstanceOf(AuthzError);
    expect((await detail("alex", "M-RUN")).canDecide).toBe(false);
    expect((await detail("maya", "M-RUN")).canDecide).toBe(true);
    await expect(rate("maya", "M-RUN", 11)).rejects.toThrow();
    await expect(rate("maya", "M-RUN", -1)).rejects.toThrow();
    expect(await loadRows("maya", D(-7))).toHaveLength(0);
  });

  it("one question gives it a load: one row, minutes from the watch, effort from the person; answering again changes that row", async () => {
    expect(await rate("maya", "M-RUN", 5)).toMatchObject({ status: "created", load: 160 });
    let rows = await loadRows("maya", D(-7));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "device", kind: "other", durationMinutes: 32, sessionRpe: 5, enteredBy: V.maya.userId });
    expect(loadOrigin({ source: "activity", kind: "other", activitySource: "device" })).toBe("sport"); // Outside Teamwork in every split
    expect(await row("M-RUN")).toMatchObject({ matchState: "unmatched", activitySessionId: rows[0].id, ratedBy: V.maya.userId, ratedAs: "athlete" });
    let lines = await linesOn("maya", D(-7));
    expect(lines).toHaveLength(1); // the load row is shown on the watch entry's own line, not as a second line
    expect(lines[0]).toMatchObject({ minutes: 32, effort: 5, load: 160, recordedBy: "device", source: "outside" });

    expect(await rate("maya", "M-RUN", 7, at(2))).toMatchObject({ status: "updated", load: 224, activitySessionId: rows[0].id });
    rows = await loadRows("maya", D(-7));
    expect(rows).toHaveLength(1);
    expect(await dayLoad("maya", D(-7))).toEqual([224]);
    expect((await detail("maya", "M-RUN")).workout).toMatchObject({ standing: "own", effort: 7, load: 224 });

    // A later sync leaves a rated entry exactly as it is.
    await send("maya", { workouts: [w("M-RUN", D(-7), "07:10", 32, { distanceMeters: 5012, sourceName: "Sample Watch" })] }, at(3));
    expect(await loadRows("maya", D(-7))).toHaveLength(1);
    lines = await linesOn("maya", D(-7));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ effort: 7, load: 224 });
    // Effort of 0 is an answer (a load of 0), not "not answered".
    await rate("maya", "M-RUN", 0, at(4));
    expect(await dayLoad("maya", D(-7))).toEqual([0]);
    await rate("maya", "M-RUN", 7, at(5));
  });

  it("two recordings of the same stretch (two apps on one phone) are one entry", async () => {
    const out = await send("maya", { workouts: [w("M-DUP-1", D(-14), "07:00", 40), w("M-DUP-2", D(-14), "07:01", 38, { sourceName: "Another app" })] });
    expect(out.match.duplicates).toBe(1);
    const first = await row("M-DUP-1");
    expect(await row("M-DUP-2")).toMatchObject({ duplicateOfId: first.id, matchState: "unmatched" });
    const lines = await linesOn("maya", D(-14));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ key: `d:${first.id}`, minutes: 40, watch: { count: 1 } });
    await expect(rate("maya", "M-DUP-2", 5)).rejects.toThrow(/second recording/);
    expect((await athleteWatchWorkouts(db, V.maya, ctx.athletes.maya, { from: D(-14), to: D(-14) }, NOW)).workouts.map((x) => x.id)).toEqual([first.id]);
    // Sending both again changes nothing; when the first is removed on the phone, the other one is the entry.
    expect((await send("maya", { workouts: [w("M-DUP-1", D(-14), "07:00", 40), w("M-DUP-2", D(-14), "07:01", 38, { sourceName: "Another app" })] }, at(2))).match.duplicates).toBe(0);
    await send("maya", { deleted: ["M-DUP-1"] }, at(3));
    expect(await row("M-DUP-2")).toMatchObject({ duplicateOfId: null, matchState: "unmatched" });
    expect((await linesOn("maya", D(-14))).map((l) => l.minutes)).toEqual([38]);
  });
});

describe("unmatched, then matched later", () => {
  it("a practice that reaches the calendar after the workout picks the workout up on the next sync", async () => {
    await send("maya", { workouts: [w("M-LATER", D(-9), "18:00", 60)] });
    expect(await row("M-LATER")).toMatchObject({ matchState: "unmatched" });
    expect((await linesOn("maya", D(-9))).map((l) => l.key)).toEqual([`d:${(await row("M-LATER")).id}`]);
    await event("later", "maya", "maya", "practice", D(-9), "18:00", 60);
    const out = await send("maya", { workouts: [] }, at(2)); // nothing new from the phone: the rule still runs
    expect(out.match.attached).toBe(1);
    expect(await row("M-LATER")).toMatchObject({ matchState: "auto", matchedEventId: E.later });
    const lines = await linesOn("maya", D(-9));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ key: `e:${E.later}:${D(-9)}`, status: "not_answered", watch: { minutes: 60, own: false } });
    expect(await loadRows("maya", D(-9))).toHaveLength(0);
  });

  it("if it was already rated, a sync does not move it: the person is asked, and answering the practice folds the two into one", async () => {
    await send("maya", { workouts: [w("M-RATED", D(-12), "18:00", 60)] });
    await rate("maya", "M-RATED", 4);
    expect(await dayLoad("maya", D(-12))).toEqual([240]);
    await event("rated", "maya", "maya", "practice", D(-12), "18:00", 60);
    const out = await send("maya", { workouts: [] }, at(2));
    expect(out.match.attached).toBe(0);
    expect(await row("M-RATED")).toMatchObject({ matchState: "unmatched", matchedEventId: null });
    expect((await detail("maya", "M-RATED")).workout).toMatchObject({ standing: "asking", effort: 4, load: 240 });
    expect((await detail("maya", "M-RATED")).workout.offers.map((o) => o.id)).toEqual([E.rated]);
    // Two lines for now (the practice is waiting for its answer), one load.
    expect((await linesOn("maya", D(-12))).map((l) => [l.status, l.load, l.watch?.asking ?? null])).toEqual(expect.arrayContaining([["not_answered", null, null], ["logged", 240, true]]));
    expect(await dayLoad("maya", D(-12))).toEqual([240]);

    await answer("maya", "rated", D(-12), { participated: "yes", durationMinutes: 60, rpe: 8 });
    expect(await row("M-RATED")).toMatchObject({ matchState: "auto", matchedEventId: E.rated, matchedEventDate: D(-12), activitySessionId: null });
    const rows = await loadRows("maya", D(-12));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "sport", durationMinutes: 60, sessionRpe: 8 });
    expect(await dayLoad("maya", D(-12))).toEqual([480]);
    const lines = await linesOn("maya", D(-12));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ load: 480, watch: { minutes: 60, own: false } });
    expect(await db.select().from(auditEvents).where(and(eq(auditEvents.action, "anywhere.device.workout_absorbed"), eq(auditEvents.entityId, (await row("M-RATED")).id)))).toHaveLength(1);
  });

  it("if the person says yes themself, the rating they gave becomes the practice's own row", async () => {
    await send("maya", { workouts: [w("M-MOVE", D(-13), "10:00", 50)] });
    await rate("maya", "M-MOVE", 3);
    const [own] = await loadRows("maya", D(-13));
    await event("move", "maya", "maya", "private_training", D(-13), "10:00", 60);
    expect(await attach("maya", "M-MOVE", "event", E.move, at(2))).toMatchObject({ ownLoad: "moved_to_event" });
    expect(await row("M-MOVE")).toMatchObject({ matchState: "person", matchedEventId: E.move, matchDecidedBy: V.maya.userId, activitySessionId: null });
    let rows = await loadRows("maya", D(-13));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: own.id, source: "sport", durationMinutes: 50, sessionRpe: 3 });
    expect(await db.select().from(anywhereSportLogs).where(and(eq(anywhereSportLogs.eventId, E.move), eq(anywhereSportLogs.occurrenceDate, D(-13))))).toHaveLength(1);
    let lines = await linesOn("maya", D(-13));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ eventId: E.move, minutes: 50, effort: 3, load: 150, watch: { minutes: 50, own: false } });
    // Answering the check afterwards changes that same row.
    await answer("maya", "move", D(-13), { participated: "yes", durationMinutes: 55, rpe: 4 });
    rows = await loadRows("maya", D(-13));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: own.id, durationMinutes: 55, sessionRpe: 4 });
    lines = await linesOn("maya", D(-13));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ load: 220, watch: { minutes: 50 } });
  });
});

describe("what a person decides is never overridden by a sync", () => {
  it("'Was this your tournament?' Yes: attached by the person, and it stays through later syncs and calendar changes", async () => {
    await event("tournament", "maya", "maya", "tournament", D(-5), null, null);
    const out = await send("maya", { workouts: [w("M-TOURN", D(-5), "09:00", 118)] });
    expect(out.match.attached).toBe(0); // no time on the calendar: the Hub asks
    expect((await detail("maya", "M-TOURN")).workout).toMatchObject({ standing: "asking" });
    expect((await detail("maya", "M-TOURN")).workout.offers.map((o) => [o.kind, o.id])).toEqual([["event", E.tournament]]);
    const asking = (await linesOn("maya", D(-5))).find((l) => l.key.startsWith("d:"))!;
    expect(asking.watch).toMatchObject({ own: true, asking: true });
    // Not ratable while the question is open, so a tournament is never rated here and again in its check.
    await expect(rate("maya", "M-TOURN", 6)).rejects.toThrow(/First say whether/);
    // Only something on the same day can be chosen.
    await expect(attach("maya", "M-TOURN", "event", E.practice)).rejects.toThrow(/not on the record for the same day/);
    for (const who of ["alex", "jordan", "chris"]) await expect(attach(who, "M-TOURN", "event", E.tournament), who).rejects.toBeInstanceOf(AuthzError);

    expect(await attach("maya", "M-TOURN", "event", E.tournament)).toMatchObject({ ownLoad: "none" });
    expect(await row("M-TOURN")).toMatchObject({ matchState: "person", matchedEventId: E.tournament, matchDecidedBy: V.maya.userId });
    let lines = await linesOn("maya", D(-5));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ eventId: E.tournament, watch: { minutes: 118, own: false, asking: false } });

    // The calendar gains a timed practice over the same hours and the phone resends the workout, changed.
    await event("extra", "maya", "maya", "practice", D(-5), "09:00", 120);
    const again = await send("maya", { workouts: [w("M-TOURN", D(-5), "09:00", 110)] }, at(5));
    expect(again.counts.updated).toBe(1);
    expect(again.match).toEqual({ attached: 0, released: 0, duplicates: 0 });
    expect(await row("M-TOURN")).toMatchObject({ matchState: "person", matchedEventId: E.tournament, matchDecidedBy: V.maya.userId, durationSeconds: 110 * 60 });
    lines = await linesOn("maya", D(-5));
    expect(lines.find((l) => l.eventId === E.tournament)!.watch).toMatchObject({ minutes: 110, own: false });
    expect(lines.find((l) => l.eventId === E.extra)!.watch).toBeUndefined();
    expect(await loadRows("maya", D(-5))).toHaveLength(0);
  });

  it("'No, it was something else': it stands alone for good, can be rated, and the practice keeps its own answer", async () => {
    await event("detach", "maya", "maya", "practice", D(-10), "16:00", 90);
    await send("maya", { workouts: [w("M-OTHER", D(-10), "16:10", 70)] });
    expect(await row("M-OTHER")).toMatchObject({ matchState: "auto", matchedEventId: E.detach });
    await detach("maya", "M-OTHER");
    expect(await row("M-OTHER")).toMatchObject({ matchState: "detached", matchedEventId: null, matchDecidedBy: V.maya.userId });
    for (const [minute, length] of [[2, 70], [3, 72]]) {
      const out = await send("maya", { workouts: [w("M-OTHER", D(-10), "16:10", length)] }, at(minute));
      expect(out.match).toEqual({ attached: 0, released: 0, duplicates: 0 });
      expect(await row("M-OTHER")).toMatchObject({ matchState: "detached", matchedEventId: null });
    }
    // Clearing the answer hands it back to the rule, which attaches it again.
    await reset("maya", "M-OTHER", at(4));
    expect(await row("M-OTHER")).toMatchObject({ matchState: "auto", matchedEventId: E.detach, matchDecidedBy: null });
    await detach("maya", "M-OTHER", at(5));

    await rate("maya", "M-OTHER", 5, at(6));
    await answer("maya", "detach", D(-10), { participated: "yes", durationMinutes: 90, rpe: 7 });
    // The person said these were two different things, so they are two entries. Neither is counted twice.
    expect(await row("M-OTHER")).toMatchObject({ matchState: "detached", matchedEventId: null });
    expect((await loadRows("maya", D(-10))).map((r) => [r.source, r.durationMinutes, r.sessionRpe]).sort()).toEqual([["device", 72, 5], ["sport", 90, 7]]);
    expect((await dayLoad("maya", D(-10))).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([360, 630]);
    expect((await linesOn("maya", D(-10))).map((l) => l.load).sort()).toEqual([360, 630]);
    await send("maya", { workouts: [] }, at(7));
    expect((await loadRows("maya", D(-10)))).toHaveLength(2);
  });

  it("two calendars listing the same game: asked once, and the answer holds", async () => {
    await event("gameA", "maya", "maya", "game", D(-3), "13:00", 90);
    await event("gameB", "maya", "maya", "practice", D(-3), "13:00", 90);
    const out = await send("maya", { workouts: [w("M-TWO", D(-3), "13:05", 75)] });
    expect(out.match.attached).toBe(0);
    expect((await detail("maya", "M-TWO")).workout.offers.map((o) => o.id).sort()).toEqual([E.gameA, E.gameB].sort());
    await attach("maya", "M-TWO", "event", E.gameA);
    await send("maya", { workouts: [w("M-TWO", D(-3), "13:05", 75)] }, at(2));
    expect(await row("M-TWO")).toMatchObject({ matchState: "person", matchedEventId: E.gameA });
    const lines = await linesOn("maya", D(-3));
    expect(lines).toHaveLength(2);
    expect(lines.filter((l) => l.watch).map((l) => l.eventId)).toEqual([E.gameA]);
  });

  it("a start with no end is asked about; a line somebody typed is asked about; answering 'yes' adds no row", async () => {
    await event("startOnly", "maya", "maya", "practice", D(-4), "16:00", null);
    const out = await send("maya", { workouts: [w("M-START", D(-4), "16:10", 60), w("M-FAR", D(-4), "07:00", 30)] });
    expect(out.match.attached).toBe(0);
    expect((await detail("maya", "M-START")).workout).toMatchObject({ standing: "asking" });
    expect((await detail("maya", "M-FAR")).workout).toMatchObject({ standing: "own", offers: [] });
    expect((await detail("maya", "M-FAR")).workout.sameDay.map((c) => c.id)).toEqual([E.startOnly]); // still attachable by hand

    const typed = await db.transaction((tx) => logSport(tx, V.maya, { athleteId: ctx.athletes.maya, occurrenceDate: D(-8), kind: "practice", durationMinutes: 60, rpe: 5, clientKey: "test-typed-line-1" }, NOW));
    await send("maya", { workouts: [w("M-TYPED", D(-8), "15:00", 58)] }, at(2));
    expect(await row("M-TYPED")).toMatchObject({ matchState: "unmatched" });
    expect((await detail("maya", "M-TYPED")).workout.offers.map((o) => [o.kind, o.id])).toEqual([["activity", typed.activitySessionId]]);
    await attach("maya", "M-TYPED", "activity", typed.activitySessionId, at(3));
    expect(await row("M-TYPED")).toMatchObject({ matchState: "person", matchedActivitySessionId: typed.activitySessionId });
    const rows = await loadRows("maya", D(-8));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: typed.activitySessionId, durationMinutes: 60, sessionRpe: 5 });
    const lines = await linesOn("maya", D(-8));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ minutes: 60, load: 300, watch: { minutes: 58, own: false } });
  });

  it("answering 'cancelled' for a practice lets go of what the watch recorded then", async () => {
    await event("cancel", "maya", "maya", "practice", D(-11), "16:00", 60);
    await send("maya", { workouts: [w("M-CANCEL", D(-11), "16:00", 50)] });
    expect(await row("M-CANCEL")).toMatchObject({ matchState: "auto", matchedEventId: E.cancel });
    await answer("maya", "cancel", D(-11), { participated: "cancelled" });
    expect(await row("M-CANCEL")).toMatchObject({ matchState: "unmatched", matchedEventId: null });
    await send("maya", { workouts: [] }, at(2));
    expect(await row("M-CANCEL")).toMatchObject({ matchState: "unmatched", matchedEventId: null }); // a cancelled practice is not offered again
    expect((await detail("maya", "M-CANCEL")).workout).toMatchObject({ standing: "own", offers: [] });
    expect((await linesOn("maya", D(-11))).map((l) => [l.status, l.minutes]).sort()).toEqual([["cancelled", null], ["logged", 50]]);
    expect(await rate("maya", "M-CANCEL", 6, at(3))).toMatchObject({ load: 300 });
  });
});

describe("the week, the coach's board and the family's view count each workout once", () => {
  it("adds the watch's minutes only where nothing typed stands for them, and reports watch minutes separately", async () => {
    await event("dPractice", "dana", "dana", "practice", LW(1), "16:00", 90);
    await event("dTournament", "dana", "dana", "tournament", LW(5), null, null);
    await send("dana", {
      workouts: [w("D-PRACTICE", LW(1), "16:00", 80, { avgHeartRate: 150 }), w("D-RUN", LW(3), "07:00", 30), w("D-WALK", LW(4), "12:00", 30, { activityType: "walking" }), w("D-TOURN", LW(5), "09:00", 40), w("D-RUN-COPY", LW(3), "07:01", 29)],
    });
    await db.transaction(async (tx) => rateWorkout(tx, V.dana, { workoutId: (await row("D-RUN")).id, rpe: 6 }, at(1)));
    await answer("dana", "dPractice", LW(1), { participated: "yes", durationMinutes: 90, rpe: 5 });

    for (const who of ["dana", "rod"]) {
      const week = (await athleteActivity(db, V[who], ctx.athletes.dana, { from: LAST_WEEK, to: TODAY }, NOW)).weeks.find((x) => x.weekStart === LAST_WEEK)!;
      // 90 typed for the practice (not 90 + 80), plus the three workouts that stand alone.
      expect(week.totalMinutes, who).toBe(90 + 30 + 30 + 40);
      expect(week.totalLoad, who).toBe(90 * 5 + 30 * 6);
      expect(week.outside, who).toMatchObject({ count: 4, minutes: 190, load: 630 });
      expect(week.activities, who).toBe(4);
      expect(week, who).toMatchObject({ watchMinutes: 80 + 30 + 30 + 40, watchCount: 4, watchAsking: 1 });
    }
    // Every load row of the week, straight from the table: one per counted activity.
    const all = await loadEntries(db, ctx.orgId, ctx.athletes.dana, LAST_WEEK, LW(6));
    expect(all.map((r) => r.load).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([180, 450]);

    const board = await workloadBoard(db, V.rod, NOW);
    const dana = board.rows.find((r) => r.athleteId === ctx.athletes.dana)!;
    expect(dana.lastWeek).toMatchObject({ watchMinutes: 180, watchCount: 4, watchAsking: 1, totalMinutes: 190, totalLoad: 630 });
    expect(dana.thisWeek.watchMinutes).toBeNull(); // nothing recorded this week: not known, not zero
    expect(dana.thisWeek.watchCount).toBe(0);
    await expect(workloadBoard(db, V.alex, NOW)).rejects.toBeInstanceOf(AuthzError);
    await expect(workloadBoard(db, V.dana, NOW)).rejects.toBeInstanceOf(AuthzError);
    // The board carries minutes and counts only.
    expect(JSON.stringify(board)).not.toMatch(/heartRate|activeEnergy|Kcal/i);
  });

  it("a parent's weekly view has the same numbers as the athlete's, with or without health access", async () => {
    const views = await Promise.all(["maya", "alex", "jordan", "rod"].map((who) => record(who, "maya")));
    const weeksOf = (v: (typeof views)[number]) => v.weeks.map((x) => [x.weekStart, x.totalMinutes, x.totalLoad, x.watchMinutes, x.watchCount, x.watchAsking]);
    for (const v of views.slice(1)) expect(weeksOf(v)).toEqual(weeksOf(views[0]));
    expect(views[0].weeks.reduce((n, x) => n + x.watchCount, 0)).toBeGreaterThan(8);
    for (const v of views) expect(JSON.stringify(v)).not.toMatch(/heartRate|activeEnergy|Kcal/i);
    await expect(record("chris", "maya")).rejects.toBeInstanceOf(AuthzError);
    await expect(athleteActivity(db, V.otherOwner, ctx.athletes.maya, { from: D(-20), to: TODAY }, NOW)).rejects.toBeInstanceOf(AuthzError);
  });
});

describe("who may read what", () => {
  it("type, times, minutes and distance follow training access; heart rate and calories follow health access", async () => {
    // Alex may see Maya's health information; Jordan may not. Both may see her training.
    const alex = await detail("alex", "M-PRACTICE");
    expect(alex.canSeeHealth).toBe(true);
    expect(alex.workout).toMatchObject({ typeLabel: "Volleyball", minutes: 78, distanceMeters: null, health: { avgHeartRate: 143, maxHeartRate: 187, activeEnergyKcal: 431 } });
    const jordan = await detail("jordan", "M-PRACTICE");
    expect(jordan.canSeeHealth).toBe(false);
    expect(jordan.workout.health).toBeUndefined();
    expect(jordan.workout).toMatchObject({ typeLabel: "Volleyball", minutes: 78, timeText: alex.workout.timeText, standing: "attached" });
    expect(JSON.stringify(jordan)).not.toMatch(/heartRate|activeEnergy|Kcal/i);
    // What the watch did not send is "not sent" (null), never 0.
    expect((await detail("alex", "M-RUN")).workout).toMatchObject({ distanceMeters: 5012, health: { avgHeartRate: null, maxHeartRate: null, activeEnergyKcal: null } });

    const listAlex = await athleteWatchWorkouts(db, V.alex, ctx.athletes.maya, { from: D(-20), to: TODAY }, NOW);
    const listJordan = await athleteWatchWorkouts(db, V.jordan, ctx.athletes.maya, { from: D(-20), to: TODAY }, NOW);
    expect(listAlex.canSeeHealth).toBe(true);
    expect(listJordan.canSeeHealth).toBe(false);
    expect(listJordan.workouts.map((x) => x.id)).toEqual(listAlex.workouts.map((x) => x.id));
    expect(listJordan.workouts.every((x) => x.health === undefined)).toBe(true);
    expect(listAlex.workouts.every((x) => x.health !== undefined)).toBe(true);
    expect(JSON.stringify(listJordan)).not.toMatch(/heartRate|activeEnergy|Kcal/i);

    // The athlete sees her own; staff by their role's capabilities on this athlete; nobody else at all.
    expect((await detail("maya", "M-PRACTICE")).workout.health).toEqual({ avgHeartRate: 143, maxHeartRate: 187, activeEnergyKcal: 431 });
    for (const who of ["rod", "erin", "marcus", "tess"]) {
      const caps = await athleteCapabilities(db, V[who], ctx.athletes.maya, { today: TODAY });
      if (!caps.has("training.read")) {
        await expect(detail(who, "M-PRACTICE"), who).rejects.toBeInstanceOf(AuthzError);
        continue;
      }
      const seen = await detail(who, "M-PRACTICE");
      expect(seen.workout.health !== undefined, who).toBe(caps.has("health.read"));
      expect(seen.canSeeHealth, who).toBe(caps.has("health.read"));
    }
    for (const who of ["chris", "otherOwner", "dana"]) {
      await expect(detail(who, "M-PRACTICE"), who).rejects.toBeInstanceOf(AuthzError);
      await expect(athleteWatchWorkouts(db, V[who], ctx.athletes.maya, { from: D(-20), to: TODAY }, NOW), who).rejects.toBeInstanceOf(AuthzError);
    }
    await expect(watchWorkoutDetail(db, V.alex, "not-a-uuid", NOW)).rejects.toBeInstanceOf(AuthzError);
  });

  it("a guardian link with training switched off sees no watch data at all", async () => {
    const casey = await athleteCapabilities(db, V.casey, ctx.athletes.leo, { today: TODAY });
    const sam = await athleteCapabilities(db, V.sam, ctx.athletes.leo, { today: TODAY });
    expect(sam.has("training.read")).toBe(true);
    // Whatever the seed gives Casey, the watch list follows that same capability.
    const attempt = athleteWatchWorkouts(db, V.casey, ctx.athletes.leo, { from: D(-20), to: TODAY }, NOW);
    if (casey.has("training.read")) expect((await attempt).canSeeHealth).toBe(casey.has("health.read"));
    else await expect(attempt).rejects.toBeInstanceOf(AuthzError);
  });
});

describe("recommended training times do not read watch data", () => {
  it("the engine's own file names no device table or module", () => {
    const src = readFileSync(new URL("../src/lib/anywhere/recommend.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/device/i);
    expect(src).not.toMatch(/watch|wearable|heart/i);
  });

  it("the same recommendations come back before and after a pile of workouts arrives, matched, rated or neither", async () => {
    const rec = await seedOrg(TODAY, { modules: ["scheduling"] });
    const R: Record<string, Viewer> = {};
    for (const k of ["rod", "alex", "maya"]) R[k] = await viewerFor(rec, k);
    const seasonRow = await db.transaction((tx) => createSeason(tx, R.maya, { athleteId: rec.athletes.maya, sport: "Volleyball", teamName: "Sample Club", startsOn: D(-45), endsOn: D(30) }));
    // 1 PM: the scheduling seed books her at 6 AM, 10 AM, 4:30 PM and 6 PM depending on the weekday, and a second
    // activity at the practice's hour would (rightly) leave the workout unmatched.
    const practice = await db.transaction((tx) => addEvent(tx, R.maya, { seasonId: seasonRow.id, kind: "practice", repeat: "once", date: D(-1), startTime: "13:00", durationMinutes: 90 }));
    await db.transaction((tx) => addEvent(tx, R.maya, { seasonId: seasonRow.id, kind: "game", repeat: "once", date: D(3), startTime: "10:00", durationMinutes: 90 }));
    const before = await Promise.all(["alex", "maya", "rod"].map((who) => trainingRecommendations(db, R[who], rec.athletes.maya, NOW)));
    expect(before[0].recommendations.length + before[0].ruledOut.length).toBeGreaterThan(0);

    await db.transaction((tx) => saveDeviceSettings(tx, R.rod, { familiesMayConnect: true }));
    const made = await db.transaction((tx) => createPairingCode(tx, R.maya, { athleteId: rec.athletes.maya, consent: true, consentVersion: DEVICE_CONSENT_VERSION }, NOW));
    const paired = await db.transaction((tx) => pairDevice(tx, { code: made.code, deviceLabel: "Test phone" }, NOW));
    if (!paired.ok) throw new Error(paired.error);
    const conn = (await authenticateDevice(db, paired.token, NOW))!;
    const out = await db.transaction((tx) =>
      ingestWorkouts(tx, conn, { workouts: [w("R-1", D(-1), "13:05", 80, { avgHeartRate: 171, maxHeartRate: 199 }), w("R-2", TODAY, "06:30", 180, { avgHeartRate: 185 }), w("R-3", D(-2), "07:00", 240), w("R-4", D(-3), "07:00", 240), w("R-5", D(-4), "07:00", 240), w("R-6", D(-5), "07:00", 240), w("R-7", D(-6), "07:00", 240)] }, NOW),
    );
    if (!out.ok) throw new Error(out.error);
    expect(out.counts.created).toBe(7);
    const mine = await db.select().from(deviceWorkouts).where(eq(deviceWorkouts.orgId, rec.orgId));
    expect(mine.find((x) => x.externalId === "R-1")).toMatchObject({ matchState: "auto", matchedEventId: practice.id });
    // Rate whichever of the long ones stand alone, so real load rows with source "device" exist too.
    let rated = 0;
    for (const x of mine.filter((m) => m.externalId !== "R-1")) {
      try {
        await db.transaction((tx) => rateWorkout(tx, R.maya, { workoutId: x.id, rpe: 10 }, at(1)));
        rated++;
      } catch {
        // Something on that seeded day could be the same activity: left unrated.
      }
    }
    expect(rated).toBeGreaterThan(0);
    expect((await db.select().from(activitySessions).where(and(eq(activitySessions.orgId, rec.orgId), eq(activitySessions.source, "device")))).length).toBe(rated);

    const after = await Promise.all(["alex", "maya", "rod"].map((who) => trainingRecommendations(db, R[who], rec.athletes.maya, NOW)));
    // Compared as data (the result also carries a link-building function).
    const data = (x: unknown) => JSON.parse(JSON.stringify(x));
    expect(data(after)).toEqual(data(before));
    expect(after[0].bookingPath("x")).toBe(before[0].bookingPath("x"));
  });
});

describe("disconnect, and disconnect and delete", () => {
  let spareCode = "";
  it("'Disconnect' stops the phone and keeps every workout", async () => {
    await connect("leo1", "sam", "leo", at(0));
    await connect("leo2", "sam", "leo", at(1));
    spareCode = (await db.transaction((tx) => createPairingCode(tx, V.sam, { athleteId: ctx.athletes.leo, consent: true, consentVersion: DEVICE_CONSENT_VERSION }, at(2)))).code;
    await event("leoPractice", "sam", "leo", "practice", D(-2), "16:00", 90);
    await send("leo1", { workouts: [w("L-PRACTICE", D(-2), "16:05", 80, { avgHeartRate: 150 }), w("L-RUN", D(-3), "07:00", 40), w("L-WALK", D(-4), "12:00", 25), w("L-DUP-1", D(-5), "08:00", 30)] }, at(3));
    await send("leo2", { workouts: [w("L-DUP-2", D(-5), "08:01", 29)] }, at(3));
    // Leo has no login of his own here: staff who may log his training answer for him.
    await answer("rod", "leoPractice", D(-2), { participated: "yes", durationMinutes: 85, rpe: 6 });
    await rate("rod", "L-RUN", 7, at(4));
    const count = async (athleteKey: string) => (await db.select().from(deviceWorkouts).where(and(eq(deviceWorkouts.orgId, ctx.orgId), eq(deviceWorkouts.athleteId, ctx.athletes[athleteKey])))).length;
    expect(await count("leo")).toBe(5);

    await db.transaction((tx) => disconnectDevice(tx, V.sam, P.leo1.id, at(5)));
    expect(await authenticateDevice(db, TOKEN.leo1, at(5))).toBeNull();
    expect((await authenticateDevice(db, TOKEN.leo2, at(5)))?.id).toBe(P.leo2.id);
    expect(await count("leo")).toBe(5);
    expect((await linesOn("leo", D(-3)))[0]).toMatchObject({ minutes: 40, effort: 7, load: 280 });
  });

  it("'Disconnect and delete watch data' is refused for people who may not, and changes nothing when refused", async () => {
    const before = await db.select().from(deviceWorkouts).where(eq(deviceWorkouts.orgId, ctx.orgId));
    for (const who of ["casey", "tess", "marcus", "chris", "alex", "dana", "otherOwner"]) await expect(db.transaction((tx) => disconnectAndDeleteDeviceData(tx, V[who], ctx.athletes.leo, at(6))), who).rejects.toBeInstanceOf(AuthzError);
    await expect(db.transaction((tx) => disconnectAndDeleteDeviceData(tx, V.sam, "not-a-uuid", at(6)))).rejects.toBeInstanceOf(AuthzError);
    expect((await db.select().from(deviceWorkouts).where(eq(deviceWorkouts.orgId, ctx.orgId))).length).toBe(before.length);
    expect((await authenticateDevice(db, TOKEN.leo2, at(6)))?.id).toBe(P.leo2.id);
  });

  it("stops every phone, hard-deletes that athlete's watch workouts and keeps everything a person typed", async () => {
    const others = (await db.select().from(deviceWorkouts).where(eq(deviceWorkouts.orgId, ctx.orgId))).filter((x) => x.athleteId !== ctx.athletes.leo).length;
    const [typedBefore] = await loadRows("leo", D(-2));
    const checkRow = async () => (await db.select().from(anywhereAfterChecks).where(and(eq(anywhereAfterChecks.eventId, E.leoPractice), eq(anywhereAfterChecks.occurrenceDate, D(-2)))))[0];
    const checkBefore = await checkRow();
    const out = await db.transaction((tx) => disconnectAndDeleteDeviceData(tx, V.sam, ctx.athletes.leo, at(7)));
    expect(out).toEqual({ athleteId: ctx.athletes.leo, disconnected: 1, workoutsDeleted: 5, ratingsKept: 1 });

    // Gone, not hidden.
    expect(await db.select().from(deviceWorkouts).where(and(eq(deviceWorkouts.orgId, ctx.orgId), eq(deviceWorkouts.athleteId, ctx.athletes.leo)))).toHaveLength(0);
    expect((await db.select().from(deviceWorkouts).where(eq(deviceWorkouts.orgId, ctx.orgId))).length).toBe(others); // other athletes' workouts untouched
    // Every phone is stopped and the unused code is dead; the record of who consented stays.
    for (const k of ["leo1", "leo2"]) expect(await authenticateDevice(db, TOKEN[k], at(8)), k).toBeNull();
    expect(await db.transaction((tx) => pairDevice(tx, { code: spareCode, deviceLabel: "Late phone" }, at(8)))).toEqual({ ok: false, error: "invalid_code" });
    const conns = await db.select().from(deviceConnections).where(eq(deviceConnections.athleteId, ctx.athletes.leo));
    expect(conns).toHaveLength(2);
    for (const c of conns) expect(c).toMatchObject({ tokenHash: null, consentBy: V.sam.userId, consentAs: "guardian", consentVersion: DEVICE_CONSENT_VERSION, revokedVia: "family" });

    // The practice answer a person typed: untouched, row and check alike.
    const [typedAfter] = await loadRows("leo", D(-2));
    expect(typedAfter).toEqual(typedBefore);
    expect(typedAfter).toMatchObject({ source: "sport", durationMinutes: 85, sessionRpe: 6 });
    expect(checkBefore).toMatchObject({ participated: "yes", loggedBy: V.rod.userId });
    expect(await checkRow()).toEqual(checkBefore);
    const practiceLines = await linesOn("leo", D(-2));
    expect(practiceLines).toHaveLength(1);
    expect(practiceLines[0]).toMatchObject({ minutes: 85, load: 510 });
    expect(practiceLines[0].watch).toBeUndefined();

    // The effort a person gave the run is kept; the minutes were the watch's, so they are gone and the load is not known.
    const kept = await loadRows("leo", D(-3));
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ source: "device", sessionRpe: 7, durationMinutes: null });
    expect(await dayLoad("leo", D(-3))).toEqual([null]);
    const [keptLine] = await linesOn("leo", D(-3));
    expect(keptLine).toMatchObject({ minutes: null, effort: 7, load: null });
    expect(keptLine.watch).toBeUndefined();
    expect(await linesOn("leo", D(-4))).toHaveLength(0);
    expect(await linesOn("leo", D(-5))).toHaveLength(0);

    const audits = await db.select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.action, "anywhere.device.delete_data"), eq(auditEvents.entityId, ctx.athletes.leo)));
    expect(audits).toHaveLength(1);
    expect(audits[0].summary).toMatch(/1 connection stopped, 5 workouts deleted, 1 typed effort rating kept without watch minutes/);
    expect(audits[0].actorUserId).toBe(V.sam.userId);
    // Doing it again is harmless.
    expect(await db.transaction((tx) => disconnectAndDeleteDeviceData(tx, V.sam, ctx.athletes.leo, at(9)))).toMatchObject({ disconnected: 0, workoutsDeleted: 0, ratingsKept: 0 });
  });

  it("the owner can do it for a family, and it is recorded as done by staff", async () => {
    await connect("leo3", "sam", "leo", at(10));
    await send("leo3", { workouts: [w("L-AGAIN", D(-6), "07:00", 20)] }, at(11));
    const out = await db.transaction((tx) => disconnectAndDeleteDeviceData(tx, V.rod, ctx.athletes.leo, at(12)));
    expect(out).toMatchObject({ disconnected: 1, workoutsDeleted: 1, ratingsKept: 0 });
    const [conn] = await db.select().from(deviceConnections).where(eq(deviceConnections.id, P.leo3.id));
    expect(conn).toMatchObject({ tokenHash: null, revokedBy: V.rod.userId, revokedVia: "staff" });
    const audits = await db.select().from(auditEvents).where(and(eq(auditEvents.action, "anywhere.device.delete_data"), eq(auditEvents.entityId, ctx.athletes.leo)));
    expect(audits.some((a) => /\(by staff\)/.test(a.summary ?? ""))).toBe(true);
  });
});
