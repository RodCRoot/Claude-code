import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { activitySessions, anywhereAfterChecks, auditEvents, bookings, jobs, scheduleSessions, serviceTypes, threads } from "@/db/schema";
import { AuthzError, type Viewer } from "@/lib/authz/policy";
import { athleteActivity, rollUpWeeks, sortBoard, workloadBoard, type ActivityItem, type WorkloadRow } from "@/lib/anywhere/activity-record";
import { afterCheckHistory, afterCheckReviewQueue, afterCheckTarget, markAfterCheckReviewed, markWeekReviewed, saveAfterCheck } from "@/lib/anywhere/after-check";
import { calendarSettingsOf, DEFAULT_CALENDAR_SETTINGS, saveCalendarSettings, SAMPLE_REMINDER_BODY, SAMPLE_REMINDER_SUBJECT } from "@/lib/anywhere/calendar-settings";
import { weeklyLoadByOrigin } from "@/lib/anywhere/load-split";
import { addEvent, createSeason, logSport } from "@/lib/anywhere/season";
import { athleteLoad, CHECKIN_LOAD_SOURCE } from "@/lib/science/load";
import { addDaysYmd, DEFAULT_TZ, localToUtc, startOfWeekYmd, todayLocal } from "@/lib/time";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";

/**
 * The "All activity" record, the coach workload board and the review state of after-activity
 * checks. Everything a test adds sits in LAST week (Monday to Sunday, all in the past), so the
 * numbers do not depend on the weekday the suite runs on. "Now" is noon today, facility time.
 * All names are invented. Nothing is sent: the tests count message thread and job rows to prove it.
 */
type Ctx = Awaited<ReturnType<typeof seedOrg>>;
const TODAY = todayLocal();
const NOW = localToUtc(TODAY, "12:00");
const THIS_WEEK = startOfWeekYmd(TODAY);
const LAST_WEEK = addDaysYmd(THIS_WEEK, -7);
const LW = (n: number) => addDaysYmd(LAST_WEEK, n);
const db = testDb();
let ctx: Ctx;
let other: Ctx;
const V: Record<string, Viewer> = {};
const E: Record<string, string> = {};

const save = (who: string, eventKey: string, date: string, answers: Record<string, unknown>, now = NOW) => db.transaction((tx) => saveAfterCheck(tx, V[who], { eventId: E[eventKey], occurrenceDate: date, ...answers }, now));
const checkRow = async (eventKey: string, date: string) => (await db.select().from(anywhereAfterChecks).where(and(eq(anywhereAfterChecks.eventId, E[eventKey]), eq(anywhereAfterChecks.occurrenceDate, date))))[0];
const add = (who: Viewer, seasonId: string, kind: string, date: string, startTime: string | null, durationMinutes: number | null, extra: Record<string, unknown> = {}) =>
  db.transaction((tx) => addEvent(tx, who, { seasonId, kind, repeat: "once", date, ...(startTime ? { startTime } : {}), durationMinutes, ...extra }));
const record = (who: string, athleteKey = "maya", from = LAST_WEEK, to = LW(6)) => athleteActivity(db, V[who], ctx.athletes[athleteKey], { from, to }, NOW);
const lastWeek = async (who: string, athleteKey = "maya") => (await record(who, athleteKey)).weeks.find((w) => w.weekStart === LAST_WEEK)!;
const count = async (table: typeof jobs | typeof threads) => (await db.select({ n: sql<number>`count(*)::int` }).from(table).where(eq(table.orgId, ctx.orgId)))[0].n;
const reviewedCount = async () => (await db.select({ n: sql<number>`count(*)::int` }).from(anywhereAfterChecks).where(and(eq(anywhereAfterChecks.orgId, ctx.orgId), sql`${anywhereAfterChecks.reviewedAt} IS NOT NULL`)))[0].n;

beforeAll(async () => {
  // Scheduling only: no training or science seed, so the athletes start with nothing on record.
  ctx = await seedOrg(TODAY, { modules: ["scheduling"] });
  other = await seedOrg(TODAY, { modules: ["scheduling"] });
  for (const k of ["rod", "erin", "marcus", "tess", "alex", "jordan", "chris", "maya", "dana", "kiosk"]) V[k] = await viewerFor(ctx, k);
  V.otherOwner = await viewerFor(other, "rod");
  // Whatever the scheduling seed booked is cancelled, so the record is only what the tests add.
  await db.update(bookings).set({ status: "cancelled" }).where(eq(bookings.orgId, ctx.orgId));

  const m = await db.transaction((tx) => createSeason(tx, V.maya, { athleteId: ctx.athletes.maya, sport: "Volleyball", teamName: "Sample Club", startsOn: addDaysYmd(TODAY, -45), endsOn: addDaysYmd(TODAY, 30) }));
  E.practiceMon = (await add(V.maya, m.id, "practice", LW(0), "16:00", 90)).id;
  E.gameTue = (await add(V.maya, m.id, "game", LW(1), "13:00", 90, { opponent: "Sample Opponent" })).id;
  E.lessonWed = (await add(V.maya, m.id, "private_training", LW(2), "14:00", 45, { title: "Skills lesson" })).id;
  E.weightsThu = (await add(V.maya, m.id, "school_workout", LW(3), "06:45", 45)).id;
  E.practiceFri = (await add(V.maya, m.id, "practice", LW(4), "16:00", 60)).id;
  E.restSun = (await add(V.maya, m.id, "rest", LW(6), null, null)).id;
  E.tonight = (await add(V.maya, m.id, "practice", TODAY, "18:00", 60)).id;

  // Outside: Monday answered in full, Tuesday cancelled, Wednesday nobody answered, Thursday did not go,
  // Friday logged with the old "How was practice?" form (a load row and no check).
  await save("maya", "practiceMon", LW(0), { participated: "yes", durationMinutes: 80, rpe: 6, wentWell: "Passing was sharp", hurt: "yes", spotView: "front", spotRegion: "knee", spotSide: "left", spotType: "ache", spotLevel: "3", soreness: 4, fatigue: 2 });
  await save("maya", "gameTue", LW(1), { participated: "cancelled" });
  await save("maya", "weightsThu", LW(3), { participated: "did_not_go" });
  await db.transaction((tx) => logSport(tx, V.maya, { athleteId: ctx.athletes.maya, eventId: E.practiceFri, occurrenceDate: LW(4), durationMinutes: 60, rpe: 5 }));

  // Teamwork: a session check-in load row on Tuesday, and an attended booking with no load row on Saturday.
  await db.insert(activitySessions).values({ orgId: ctx.orgId, athleteId: ctx.athletes.maya, activityDate: LW(1), kind: "training", durationMinutes: 60, sessionRpe: 7, source: CHECKIN_LOAD_SOURCE, enteredBy: V.maya.userId });
  const [svc] = await db.select({ id: serviceTypes.id }).from(serviceTypes).where(eq(serviceTypes.orgId, ctx.orgId)).limit(1);
  const [sat] = await db
    .insert(scheduleSessions)
    .values({ orgId: ctx.orgId, serviceTypeId: svc.id, title: "Sample Strength Class", startsAt: localToUtc(LW(5), "10:00"), endsAt: localToUtc(LW(5), "11:00"), timezone: DEFAULT_TZ, capacity: 10 })
    .returning({ id: scheduleSessions.id });
  await db.insert(bookings).values({ orgId: ctx.orgId, sessionId: sat.id, athleteId: ctx.athletes.maya, status: "attended" });
  // On Your Own: Sunday.
  await db.insert(activitySessions).values({ orgId: ctx.orgId, athleteId: ctx.athletes.maya, activityDate: LW(6), kind: "training", durationMinutes: 20, sessionRpe: 4, source: "on_your_own", enteredBy: V.maya.userId });
});
afterAll(closeTestDb);

describe("all activity: one record of everything", () => {
  it("lists Teamwork sessions, On Your Own sessions and outside events once each, newest first", async () => {
    const rec = await record("maya");
    const rows = rec.items.map((i) => [i.date, i.source, i.type, i.status, i.minutes, i.effort, i.load, i.recordedBy]);
    expect(rows).toEqual([
      [LW(6), "on_your_own", "On Your Own session", "logged", 20, 4, 80, "on_your_own"],
      [LW(5), "teamwork", "Teamwork session", "logged", null, null, null, "attendance"],
      [LW(4), "outside", "Practice", "logged", 60, 5, 300, "sport_log"],
      [LW(3), "outside", "School workout", "did_not_go", null, null, null, "after_check"],
      [LW(2), "outside", "Private training", "not_answered", null, null, null, null],
      [LW(1), "teamwork", "Teamwork session", "logged", 60, 7, 420, "session_check_in"],
      [LW(1), "outside", "Game", "cancelled", null, null, null, "after_check"],
      [LW(0), "outside", "Practice", "logged", 80, 6, 480, "after_check"],
    ]);
    expect(rec.items.find((i) => i.date === LW(2))).toMatchObject({ title: "Skills lesson", from: "Sample Club", eventId: E.lessonWed, checkHref: `/anywhere/check/${E.lessonWed}/${LW(2)}` });
    expect(rec.items.find((i) => i.date === LW(5))!.title).toBe("Sample Strength Class");
    // The rest day and the practice later today are not activity on record.
    expect(rec.items.some((i) => i.eventId === E.restSun || i.eventId === E.tonight)).toBe(false);
    expect(new Set(rec.items.map((i) => i.key)).size).toBe(rec.items.length);
  });

  it("an event that is not over yet is not listed, and nothing is listed past today", async () => {
    const rec = await athleteActivity(db, V.maya, ctx.athletes.maya, { from: THIS_WEEK, to: addDaysYmd(TODAY, 20) }, NOW);
    expect(rec.to).toBe(TODAY);
    expect(rec.items.some((i) => i.eventId === E.tonight)).toBe(false);
    // Once it is over it appears as not answered.
    const later = await athleteActivity(db, V.maya, ctx.athletes.maya, { from: THIS_WEEK, to: TODAY }, localToUtc(TODAY, "21:00"));
    expect(later.items.find((i) => i.eventId === E.tonight)).toMatchObject({ status: "not_answered", minutes: null, effort: null, load: null });
  });

  it("weekly totals are split by source, with counts, and an unanswered event is unknown, never zero", async () => {
    const w = await lastWeek("maya");
    expect(w.teamwork).toEqual({ count: 2, minutes: 60, load: 420, unknown: 1 });
    expect(w.outside).toEqual({ count: 2, minutes: 140, load: 780, unknown: 1 });
    expect(w.onYourOwn).toEqual({ count: 1, minutes: 20, load: 80, unknown: 0 });
    expect(w.other).toEqual({ count: 0, minutes: null, load: null, unknown: 0 });
    expect(w).toMatchObject({ activities: 5, totalMinutes: 220, totalLoad: 1280, unknown: 2 });
    expect(w.outsideShare).toBeCloseTo(780 / 1280, 6);
    // Five outside event days were due; four have an answer (two took part, one cancelled, one did not go).
    expect([w.checksAnswered, w.checksDue]).toEqual([4, 5]);
    // Three are after-activity checks a coach can review; the old-form log has no check to review.
    expect([w.checksReviewed, w.checksUnreviewed]).toEqual([0, 3]);
  });

  it("uses the existing load numbers: the week's load equals what the load screen counts", async () => {
    const rec = await record("maya");
    const L = await athleteLoad(db, V.marcus, ctx.athletes.maya, LW(6), 7);
    const [existing] = weeklyLoadByOrigin(L.entries, LAST_WEEK, LW(6));
    const w = rec.weeks.find((x) => x.weekStart === LAST_WEEK)!;
    expect(w.totalLoad).toBe(existing.total);
    expect([w.teamwork.load, w.outside.load, w.onYourOwn.load]).toEqual([existing.gym, existing.sport, existing.onYourOwn]);
    // One load row per event day: the answered practice is in the load table once.
    const sport = await db.select().from(activitySessions).where(and(eq(activitySessions.athleteId, ctx.athletes.maya), eq(activitySessions.source, "sport"), eq(activitySessions.activityDate, LW(0))));
    expect(sport).toHaveLength(1);
    // Every load on the record is minutes x effort where both exist, and null otherwise.
    for (const i of rec.items) expect(i.load).toBe(i.minutes != null && i.effort != null ? i.minutes * i.effort : null);
  });

  it("answering the open one moves it from not answered to on record, without a second line", async () => {
    await save("maya", "lessonWed", LW(2), { participated: "yes", durationMinutes: 45, rpe: 4 });
    const rec = await record("maya");
    expect(rec.items.filter((i) => i.eventId === E.lessonWed)).toHaveLength(1);
    expect(rec.items.find((i) => i.eventId === E.lessonWed)).toMatchObject({ status: "logged", minutes: 45, effort: 4, load: 180, recordedBy: "after_check", review: null });
    const w = await lastWeek("maya");
    expect([w.checksAnswered, w.checksDue, w.outside.count, w.outside.load, w.outside.unknown]).toEqual([5, 5, 3, 960, 0]);
    // Put it back to unanswered for the tests below.
    const row = await checkRow("lessonWed", LW(2));
    await db.delete(anywhereAfterChecks).where(eq(anywhereAfterChecks.id, row.id));
    await db.delete(activitySessions).where(and(eq(activitySessions.athleteId, ctx.athletes.maya), eq(activitySessions.source, "sport"), eq(activitySessions.activityDate, LW(2))));
    expect((await lastWeek("maya")).checksAnswered).toBe(4);
  });

  it("pure roll-up: an empty week has null totals, not zeros, and unknown lines never add a zero", () => {
    const item = (over: Partial<ActivityItem>): ActivityItem => ({ key: Math.random().toString(36), date: "2026-03-03", source: "outside", type: "Practice", title: "Practice", from: "", minutes: null, effort: null, load: null, status: "logged", recordedBy: "after_check", eventId: "e", checkId: "c", checkHref: null, review: null, ...over });
    const [empty] = rollUpWeeks([], "2026-03-02", "2026-03-08");
    expect(empty).toMatchObject({ weekStart: "2026-03-02", weekEnd: "2026-03-08", activities: 0, totalMinutes: null, totalLoad: null, outsideShare: null, checksDue: 0, checksAnswered: 0 });
    expect(empty.teamwork).toEqual({ count: 0, minutes: null, load: null, unknown: 0 });
    const [onlyUnknown] = rollUpWeeks([item({ status: "not_answered", recordedBy: null, checkId: null, review: undefined })], "2026-03-02", "2026-03-08");
    expect(onlyUnknown).toMatchObject({ totalLoad: null, totalMinutes: null, unknown: 1, outsideShare: null, checksDue: 1, checksAnswered: 0, activities: 0 });
    expect(onlyUnknown.outside).toEqual({ count: 0, minutes: null, load: null, unknown: 1 });
    const [mixed] = rollUpWeeks(
      [item({ minutes: 60, effort: 5, load: 300 }), item({ source: "teamwork", minutes: 50, effort: 6, load: 300, eventId: null, checkId: null, review: undefined }), item({ status: "cancelled" }), item({ date: "2026-03-10", minutes: 30, effort: 2, load: 60 })],
      "2026-03-02",
      "2026-03-08",
    );
    expect(mixed).toMatchObject({ totalLoad: 600, totalMinutes: 110, outsideShare: 0.5, activities: 2, checksDue: 2, checksAnswered: 2, unknown: 0 });
  });

  it("is limited to who may read the athlete's training data, and never carries a health answer", async () => {
    for (const who of ["maya", "alex", "jordan", "marcus", "rod"]) expect((await record(who)).items.length).toBeGreaterThan(0);
    for (const who of ["chris", "tess", "dana", "kiosk", "otherOwner"]) await expect(record(who)).rejects.toThrow(AuthzError);
    // Maya answered "something hurt" with soreness and tiredness on Monday. None of it is on this record for anyone.
    for (const who of ["maya", "alex", "jordan", "marcus"]) {
      const text = JSON.stringify(await record(who));
      for (const word of ["hurt", "soreness", "fatigue", "knee", "spot", "bodyReport"]) expect(text).not.toContain(word);
    }
    // Jordan (no health access) still gets the same lines as Alex.
    expect((await record("jordan")).items.map((i) => i.key)).toEqual((await record("alex")).items.map((i) => i.key));
    expect((await record("alex")).canReview).toBe(false);
    expect((await record("marcus")).canReview).toBe(true);
  });

  it("reading the record sends nothing and marks nothing reviewed", async () => {
    const before = [await count(jobs), await count(threads), await reviewedCount()];
    for (const who of ["maya", "alex", "jordan", "marcus", "rod"]) await record(who);
    await workloadBoard(db, V.marcus, NOW);
    await afterCheckReviewQueue(db, V.marcus, { now: NOW });
    await afterCheckHistory(db, V.alex, ctx.athletes.maya, { now: NOW });
    await afterCheckTarget(db, V.marcus, E.practiceMon, LW(0), NOW);
    expect([await count(jobs), await count(threads), await reviewedCount()]).toEqual(before);
    expect(before[2]).toBe(0);
  });
});

describe("evidence of monitoring: review state", () => {
  it("only a staff member who may write training for the athlete can mark a check reviewed", async () => {
    const row = await checkRow("practiceMon", LW(0));
    for (const who of ["maya", "alex", "jordan", "chris", "tess", "erin", "kiosk", "otherOwner"]) await expect(db.transaction((tx) => markAfterCheckReviewed(tx, V[who], row.id, NOW, { note: "Nice" }))).rejects.toThrow(AuthzError);
    for (const who of ["maya", "alex", "tess", "erin", "otherOwner"]) await expect(db.transaction((tx) => markWeekReviewed(tx, V[who], { athleteId: ctx.athletes.maya, weekStart: LAST_WEEK }, NOW))).rejects.toThrow(AuthzError);
    expect(await reviewedCount()).toBe(0);
    expect((await record("alex")).items.find((i) => i.checkId === row.id)!.review).toBeNull();
  });

  it("a coach marks one reviewed with a note; the athlete and both guardians see who, when and the note", async () => {
    const row = await checkRow("practiceMon", LW(0));
    const at = localToUtc(TODAY, "09:30");
    expect(await db.transaction((tx) => markAfterCheckReviewed(tx, V.marcus, row.id, at, { note: "  Good work on the passing. Keep the knee moving.  " }))).toBe(true);
    const stored = await checkRow("practiceMon", LW(0));
    expect(stored).toMatchObject({ reviewedBy: V.marcus.userId, reviewNote: "Good work on the passing. Keep the knee moving." });
    expect(stored.reviewedAt!.toISOString()).toBe(at.toISOString());
    for (const who of ["maya", "alex", "jordan"]) {
      const item = (await record(who)).items.find((i) => i.checkId === row.id)!;
      expect(item.review).toEqual({ at, by: "Marcus", note: "Good work on the passing. Keep the knee moving." });
      const h = (await afterCheckHistory(db, V[who], ctx.athletes.maya, { now: NOW })).find((x) => x.id === row.id)!;
      expect(h.review).toEqual({ at, by: "Marcus", note: "Good work on the passing. Keep the knee moving." });
      expect((await afterCheckTarget(db, V[who], E.practiceMon, LW(0), NOW)).answers!.review).toMatchObject({ by: "Marcus" });
    }
    // Jordan has no health access: the review shows, the body answers do not.
    const jordan = (await afterCheckHistory(db, V.jordan, ctx.athletes.maya, { now: NOW })).find((x) => x.id === row.id)!;
    expect(jordan.health).toBeUndefined();
    expect((await afterCheckTarget(db, V.jordan, E.practiceMon, LW(0), NOW)).answers!.health).toBeUndefined();
    const alex = (await afterCheckHistory(db, V.alex, ctx.athletes.maya, { now: NOW })).find((x) => x.id === row.id)!;
    expect(alex.health).toMatchObject({ hurt: true, soreness: 4 });
    // Audited once, with no note text and no health answer in the summary.
    const audits = await db.select().from(auditEvents).where(and(eq(auditEvents.entityId, row.id), eq(auditEvents.action, "anywhere.after_check.review")));
    expect(audits).toHaveLength(1);
    expect(audits[0].actorUserId).toBe(V.marcus.userId);
    expect(audits[0].summary).toContain("left a note");
    expect(audits[0].summary).not.toContain("passing");
    // Pressing again with nothing new changes nothing and writes no second audit line.
    expect(await db.transaction((tx) => markAfterCheckReviewed(tx, V.marcus, row.id, NOW))).toBe(false);
    expect((await checkRow("practiceMon", LW(0))).reviewedAt!.toISOString()).toBe(at.toISOString());
    expect(await db.select().from(auditEvents).where(and(eq(auditEvents.entityId, row.id), eq(auditEvents.action, "anywhere.after_check.review")))).toHaveLength(1);
    const w = await lastWeek("alex");
    expect([w.checksReviewed, w.checksUnreviewed]).toEqual([1, 2]);
  });

  it("a note longer than 300 characters is refused, and the database refuses a review with no reviewer", async () => {
    const row = await checkRow("gameTue", LW(1));
    await expect(db.transaction((tx) => markAfterCheckReviewed(tx, V.marcus, row.id, NOW, { note: "x".repeat(301) }))).rejects.toThrow();
    expect((await checkRow("gameTue", LW(1))).reviewedAt).toBeNull();
    // No code path may store "reviewed" without the staff member who did it, or a note without a review.
    await expect(db.update(anywhereAfterChecks).set({ reviewedAt: NOW }).where(eq(anywhereAfterChecks.id, row.id))).rejects.toThrow();
    await expect(db.update(anywhereAfterChecks).set({ reviewNote: "Looks good" }).where(eq(anywhereAfterChecks.id, row.id))).rejects.toThrow();
    await expect(db.update(anywhereAfterChecks).set({ reviewedBy: V.marcus.userId }).where(eq(anywhereAfterChecks.id, row.id))).rejects.toThrow();
    expect((await checkRow("gameTue", LW(1))).reviewedAt).toBeNull();
  });

  it("changing the answers afterwards clears the review and the note, so it waits for a coach again", async () => {
    await save("maya", "practiceMon", LW(0), { participated: "yes", durationMinutes: 85, rpe: 6, wentWell: "Passing was sharp" });
    expect(await checkRow("practiceMon", LW(0))).toMatchObject({ reviewedAt: null, reviewedBy: null, reviewNote: null });
    expect((await record("maya")).items.find((i) => i.eventId === E.practiceMon)!.review).toBeNull();
    expect((await lastWeek("maya")).checksUnreviewed).toBe(3);
  });

  it("mark all for this athlete this week reviews that week's checks only; the note goes on the newest one", async () => {
    // A check in THIS week for the same athlete, and a check for another athlete last week, must not be touched.
    const m2 = await db.transaction((tx) => createSeason(tx, V.alex, { athleteId: ctx.athletes.eli, sport: "Soccer", teamName: "Sample Youth Club", startsOn: addDaysYmd(TODAY, -45), endsOn: addDaysYmd(TODAY, 30) }));
    E.eliPractice = (await add(V.alex, m2.id, "practice", LW(2), "17:00", 60)).id;
    await save("alex", "eliPractice", LW(2), { participated: "yes", durationMinutes: 60, rpe: 3 });
    const res = await db.transaction((tx) => markWeekReviewed(tx, V.marcus, { athleteId: ctx.athletes.maya, weekStart: LW(3), note: "Solid week. See you Thursday." }, NOW));
    expect(res).toEqual({ marked: 3 });
    const mon = await checkRow("practiceMon", LW(0));
    const tue = await checkRow("gameTue", LW(1));
    const thu = await checkRow("weightsThu", LW(3));
    expect([mon.reviewedBy, tue.reviewedBy, thu.reviewedBy]).toEqual([V.marcus.userId, V.marcus.userId, V.marcus.userId]);
    expect([mon.reviewNote, tue.reviewNote, thu.reviewNote]).toEqual([null, null, "Solid week. See you Thursday."]);
    expect((await checkRow("eliPractice", LW(2))).reviewedAt).toBeNull();
    const audits = await db.select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.action, "anywhere.after_check.review")));
    expect(audits.filter((a) => [mon.id, tue.id, thu.id].includes(a.entityId!))).toHaveLength(4); // one earlier single review + three now
    const w = await lastWeek("jordan");
    expect([w.checksReviewed, w.checksUnreviewed]).toEqual([3, 0]);
    // A second press finds nothing waiting.
    expect(await db.transaction((tx) => markWeekReviewed(tx, V.marcus, { athleteId: ctx.athletes.maya, weekStart: LAST_WEEK }, NOW))).toEqual({ marked: 0 });
    // Marcus does not coach Eli: he cannot review Eli's week. Tess can.
    await expect(db.transaction((tx) => markWeekReviewed(tx, V.marcus, { athleteId: ctx.athletes.eli, weekStart: LAST_WEEK }, NOW))).rejects.toThrow(AuthzError);
  });

  it("the stale-days setting is a sample until saved, and checks waiting longer come first in the coach queue", async () => {
    expect(DEFAULT_CALENDAR_SETTINGS.afterCheck.reviewStaleDays).toBe(3);
    expect(calendarSettingsOf(null)).toMatchObject({ saved: false, afterCheck: { reviewStaleDays: 3 } });
    expect(calendarSettingsOf({ anywhereCalendar: { afterCheck: { reviewStaleDays: 0 } } }).afterCheck.reviewStaleDays).toBe(3);
    // Eli's check from last week (answered "now") and one answered ten days ago.
    const m = await db.transaction((tx) => createSeason(tx, V.alex, { athleteId: ctx.athletes.eli, sport: "Soccer", teamName: "Sample Youth Club B", startsOn: addDaysYmd(TODAY, -45), endsOn: addDaysYmd(TODAY, 30) }));
    E.eliOld = (await add(V.alex, m.id, "practice", addDaysYmd(TODAY, -12), "17:00", 60)).id;
    await save("alex", "eliOld", addDaysYmd(TODAY, -12), { participated: "yes", durationMinutes: 60, rpe: 5 }, new Date(NOW.getTime() - 10 * 86_400_000));
    const queue = await afterCheckReviewQueue(db, V.tess, { now: NOW });
    expect(queue.map((r) => [r.eventId, r.stale])).toEqual([
      [E.eliOld, true],
      [E.eliPractice, false],
    ]);
    // The owner raises the limit to 14 days: nothing is stale, newest first.
    const base = { primerLift: true, minGapHours: 3, maxDaysInARow: 6, weeklyTarget: 2, windowHours: 48, reminderOn: false, reminderEmail: false, reminderSms: false, reminderSubject: SAMPLE_REMINDER_SUBJECT, reminderBody: SAMPLE_REMINDER_BODY };
    const saved = await db.transaction((tx) => saveCalendarSettings(tx, V.rod, { ...base, reviewStaleDays: 14 }));
    expect(saved).toMatchObject({ saved: true, afterCheck: { reviewStaleDays: 14 } });
    expect((await afterCheckReviewQueue(db, V.tess, { now: NOW })).map((r) => [r.eventId, r.stale])).toEqual([
      [E.eliPractice, false],
      [E.eliOld, false],
    ]);
    // A form that does not send the field keeps the value on file; out of range is refused.
    expect((await db.transaction((tx) => saveCalendarSettings(tx, V.rod, base))).afterCheck.reviewStaleDays).toBe(14);
    await expect(db.transaction((tx) => saveCalendarSettings(tx, V.rod, { ...base, reviewStaleDays: 0 }))).rejects.toThrow();
    await expect(db.transaction((tx) => saveCalendarSettings(tx, V.marcus, { ...base, reviewStaleDays: 5 }))).rejects.toThrow(AuthzError);
    await db.transaction((tx) => saveCalendarSettings(tx, V.rod, { ...base, reviewStaleDays: 3 }));
  });
});

describe("coach workload board", () => {
  it("is for staff only and lists only athletes in the coach's own scope", async () => {
    for (const who of ["maya", "alex", "jordan", "chris", "dana", "kiosk"]) await expect(workloadBoard(db, V[who], NOW)).rejects.toThrow(AuthzError);
    const marcus = await workloadBoard(db, V.marcus, NOW);
    const tess = await workloadBoard(db, V.tess, NOW);
    expect(marcus.rows.map((r) => r.athleteId)).toEqual([ctx.athletes.maya]);
    expect(tess.rows.map((r) => r.athleteId)).toEqual([ctx.athletes.eli]);
    expect(new Set((await workloadBoard(db, V.rod, NOW)).rows.map((r) => r.athleteId))).toEqual(new Set([ctx.athletes.maya, ctx.athletes.eli]));
    // Another organization's owner never gets a row for one of these athletes.
    const mine = new Set(Object.values(ctx.athletes));
    expect((await workloadBoard(db, V.otherOwner, NOW)).rows.some((r) => mine.has(r.athleteId))).toBe(false);
    expect(marcus).toMatchObject({ today: TODAY, weekStart: THIS_WEEK, lastWeekStart: LAST_WEEK });
    expect(marcus.quiet).toBeGreaterThan(0);
  });

  it("shows this week and last week by source, minutes, load, outside share and checks answered against due", async () => {
    const [row] = (await workloadBoard(db, V.marcus, NOW)).rows;
    expect(row.name).toContain("Maya");
    expect(row.lastWeek.teamwork.count).toBe(2);
    expect(row.lastWeek.outside.count).toBe(2);
    expect(row.lastWeek.onYourOwn.count).toBe(1);
    expect(row.lastWeek).toMatchObject({ totalMinutes: 225, totalLoad: 1310, unknown: 2, checksDue: 5, checksAnswered: 4, checksReviewed: 3, checksUnreviewed: 0 });
    expect(row.lastWeek.outsideShare).toBeCloseTo(810 / 1310, 6);
    // Nothing is on record yet this week (tonight's practice is not over): unknown, not zero.
    expect(row.thisWeek).toMatchObject({ weekStart: THIS_WEEK, totalLoad: null, totalMinutes: null, outsideShare: null });
    expect(row.unreviewed).toBe(0);
    // The board numbers are the same numbers the athlete's own record shows.
    expect(row.lastWeek).toEqual(await lastWeek("maya"));
  });

  it("counts unreviewed checks, and the flag is the existing load flag", async () => {
    await save("maya", "lessonWed", LW(2), { participated: "yes", durationMinutes: 45, rpe: 4 });
    const [row] = (await workloadBoard(db, V.marcus, NOW)).rows;
    expect(row.unreviewed).toBe(1);
    expect(row.lastWeek).toMatchObject({ checksAnswered: 5, checksDue: 5, checksUnreviewed: 1 });
    // Maya has one week of load on file: the existing ACWR rule reports that it cannot say yet.
    expect(row.flag).toBe("insufficient_data");
    const [eli] = (await workloadBoard(db, V.tess, NOW)).rows;
    // Eli's check from last week, plus the older one when its day still falls inside the two weeks shown.
    expect(eli.unreviewed).toBe(addDaysYmd(TODAY, -12) >= LAST_WEEK ? 2 : 1);
  });

  it("sorts with unknown values last and filters to athletes with unreviewed checks", () => {
    const week = (over: Record<string, unknown>) => ({ ...rollUpWeeks([], "2026-03-02", "2026-03-08")[0], ...over });
    const row = (name: string, load: number | null, unreviewed: number, share: number | null = null): WorkloadRow => ({ athleteId: name, name, thisWeek: week({ totalLoad: load, outsideShare: share }), lastWeek: week({}), unreviewed, flag: null });
    const rows = [row("Casey Sample", null, 0), row("Avery Sample", 300, 2, 0.25), row("Blake Sample", 900, 0, 0.75), row("Drew Sample", null, 1)];
    expect(sortBoard(rows, "name").map((r) => r.name)).toEqual(["Avery Sample", "Blake Sample", "Casey Sample", "Drew Sample"]);
    expect(sortBoard(rows, "load").map((r) => r.name)).toEqual(["Blake Sample", "Avery Sample", "Casey Sample", "Drew Sample"]);
    expect(sortBoard(rows, "outside").map((r) => r.name)).toEqual(["Blake Sample", "Avery Sample", "Casey Sample", "Drew Sample"]);
    expect(sortBoard(rows, "unreviewed").map((r) => r.name)).toEqual(["Avery Sample", "Drew Sample", "Blake Sample", "Casey Sample"]);
    expect(rows.filter((r) => r.unreviewed > 0).map((r) => r.name)).toEqual(["Avery Sample", "Drew Sample"]);
    // Sorting returns a new list and leaves the input alone.
    expect(rows.map((r) => r.name)).toEqual(["Casey Sample", "Avery Sample", "Blake Sample", "Drew Sample"]);
  });
});

describe("guardian weekly view", () => {
  it("a guardian sees that week's list, totals by source, answered count and which items a coach reviewed", async () => {
    const rec = await record("alex");
    expect(rec).toMatchObject({ firstName: "Maya", from: LAST_WEEK, to: LW(6), canReview: false });
    const w = rec.weeks.find((x) => x.weekStart === LAST_WEEK)!;
    expect([w.teamwork.count, w.outside.count, w.onYourOwn.count]).toEqual([2, 3, 1]);
    expect([w.checksAnswered, w.checksDue, w.checksReviewed, w.checksUnreviewed]).toEqual([5, 5, 3, 1]);
    const reviewed = rec.items.filter((i) => i.review).map((i) => [i.date, i.review!.by, i.review!.note]);
    expect(reviewed).toEqual([
      [LW(3), "Marcus", "Solid week. See you Thursday."],
      [LW(1), "Marcus", null],
      [LW(0), "Marcus", null],
    ]);
    expect(rec.items.find((i) => i.eventId === E.lessonWed)!.review).toBeNull();
    // The old-form log has no check, so it can never show as reviewed.
    expect(rec.items.find((i) => i.eventId === E.practiceFri)!.review).toBeUndefined();
  });

  it("a guardian of another family and a guardian's other child stay separate", async () => {
    await expect(record("chris")).rejects.toThrow(AuthzError);
    const eli = await record("alex", "eli");
    // (Eli's older practice from the test above is 12 days back, which is inside last week on a weekend.)
    expect(eli.items.map((i) => i.eventId).filter((id) => id !== E.eliOld)).toEqual([E.eliPractice]);
    const mayaEvents = new Set((await record("alex")).items.map((i) => i.eventId));
    expect(eli.items.some((i) => mayaEvents.has(i.eventId))).toBe(false);
    expect(eli.items.every((i) => i.title !== "Skills lesson")).toBe(true);
    await expect(record("maya", "eli")).rejects.toThrow(AuthzError);
  });

  it("the range is capped at 92 days and never runs past today", async () => {
    const rec = await athleteActivity(db, V.alex, ctx.athletes.maya, { from: addDaysYmd(TODAY, -400), to: addDaysYmd(TODAY, 30) }, NOW);
    expect(rec.to).toBe(TODAY);
    expect(rec.from).toBe(addDaysYmd(TODAY, -91));
  });
});
