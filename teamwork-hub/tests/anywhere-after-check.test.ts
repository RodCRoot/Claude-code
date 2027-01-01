import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, like, sql } from "drizzle-orm";
import { activitySessions, anywhereAfterChecks, anywhereSportLogs, auditEvents, bodyRegionReports, jobs, messageDeliveries, messages, people, tasks, threads } from "@/db/schema";
import { AuthzError, athleteCapabilities, type Viewer } from "@/lib/authz/policy";
import { UserError } from "@/lib/actions";
import {
  AFTER_CHECK_MAX_DAYS_BACK,
  afterCheckHistory,
  afterCheckReviewQueue,
  afterCheckSections,
  afterCheckTarget,
  afterCheckTrends,
  markAfterCheckReviewed,
  openAfterChecks,
  saveAfterCheck,
} from "@/lib/anywhere/after-check";
import { AFTER_CHECK, AFTER_CHECK_VERSION } from "@/lib/anywhere/after-check-questions";
import { AFTER_CHECK_REMIND_JOB, reminderDay, renderReminder, runAfterCheckReminders } from "@/lib/anywhere/after-check-reminder";
import { SAMPLE_REMINDER_BODY, SAMPLE_REMINDER_SUBJECT, saveCalendarSettings } from "@/lib/anywhere/calendar-settings";
import { anywhereHome } from "@/lib/anywhere/home";
import { weeklyLoadByOrigin } from "@/lib/anywhere/load-split";
import { addEvent, createSeason, logSport } from "@/lib/anywhere/season";
import { jobHandlers } from "@/lib/jobs-registry";
import { NIGHTLY_JOB_TYPES, SCHEDULED_JOBS, enqueueScheduledJobs, scheduledJobHandlers } from "@/lib/scheduled/jobs";
import { RPE } from "@/lib/checkins/questions";
import { athleteLoad } from "@/lib/science/load";
import { addDaysYmd, localToUtc, startOfWeekYmd, todayLocal } from "@/lib/time";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";

/**
 * After-activity check: storage, load behaviour, access by role and the reminder.
 * "Now" is fixed at noon today (facility time) so the open window does not depend on when the
 * suite runs. Nothing is sent: messages are rows in the test database and no provider exists.
 */
type Ctx = Awaited<ReturnType<typeof seedOrg>>;
const TODAY = todayLocal();
const NOW = localToUtc(TODAY, "12:00");
const D = (n: number) => addDaysYmd(TODAY, n);
const db = testDb();
let ctx: Ctx;
let other: Ctx;
const V: Record<string, Viewer> = {};
const E: Record<string, string> = {};

const save = (who: string, eventKey: string, date: string, answers: Record<string, unknown>, now = NOW) => db.transaction((tx) => saveAfterCheck(tx, V[who], { eventId: E[eventKey], occurrenceDate: date, ...answers }, now));
const checkRow = async (eventKey: string, date: string) => (await db.select().from(anywhereAfterChecks).where(and(eq(anywhereAfterChecks.eventId, E[eventKey]), eq(anywhereAfterChecks.occurrenceDate, date))))[0];
const loadRows = (athleteKey: string, date?: string) =>
  db
    .select()
    .from(activitySessions)
    .where(and(eq(activitySessions.orgId, ctx.orgId), eq(activitySessions.athleteId, ctx.athletes[athleteKey]), eq(activitySessions.source, "sport"), date ? eq(activitySessions.activityDate, date) : undefined));

/** Body map reports made since the seed (the science seed has its own), newest last. */
const seededReports = new Set<string>();
const seededActivity = new Set<string>();
const newReports = async (athleteKey: string) => (await db.select().from(bodyRegionReports).where(and(eq(bodyRegionReports.orgId, ctx.orgId), eq(bodyRegionReports.athleteId, ctx.athletes[athleteKey])))).filter((r) => !seededReports.has(r.id));

async function season(c: Ctx, who: Viewer, athleteKey: string) {
  return db.transaction((tx) => createSeason(tx, who, { athleteId: c.athletes[athleteKey], sport: "Volleyball", teamName: "Sample Club", startsOn: D(-45), endsOn: D(30) }));
}
const add = (who: Viewer, seasonId: string, kind: string, date: string, startTime: string | null, durationMinutes: number | null, extra: Record<string, unknown> = {}) =>
  db.transaction((tx) => addEvent(tx, who, { seasonId, kind, repeat: "once", date, ...(startTime ? { startTime } : {}), durationMinutes, ...extra }));

beforeAll(async () => {
  ctx = await seedOrg(TODAY, { modules: ["scheduling", "training", "science"] });
  other = await seedOrg(TODAY, { modules: ["training"] });
  for (const k of ["rod", "erin", "marcus", "tess", "alex", "jordan", "chris", "sam", "casey", "maya", "dana", "kiosk"]) V[k] = await viewerFor(ctx, k);
  V.otherOwner = await viewerFor(other, "rod");
  for (const r of await db.select({ id: bodyRegionReports.id }).from(bodyRegionReports).where(eq(bodyRegionReports.orgId, ctx.orgId))) seededReports.add(r.id);
  for (const r of await db.select({ id: activitySessions.id }).from(activitySessions).where(eq(activitySessions.orgId, ctx.orgId))) seededActivity.add(r.id);
  const m = await season(ctx, V.maya, "maya");
  E.practice = (await add(V.maya, m.id, "practice", D(-1), "16:00", 90)).id;
  E.game = (await add(V.maya, m.id, "game", D(-2), "13:00", 90, { opponent: "Sample Opponent" })).id;
  E.lesson = (await add(V.maya, m.id, "private_training", D(-3), "14:00", 45, { title: "Skills lesson" })).id;
  E.weights = (await add(V.maya, m.id, "school_workout", D(-4), "06:45", 45)).id;
  E.tournament = (await add(V.maya, m.id, "tournament", D(-6), null, null)).id;
  E.spare = (await add(V.maya, m.id, "practice", D(-7), "16:00", 60)).id;
  E.tonight = (await add(V.maya, m.id, "practice", TODAY, "18:00", 60)).id;
  E.old = (await add(V.maya, m.id, "practice", D(-(AFTER_CHECK_MAX_DAYS_BACK + 1)), "16:00", 60)).id;
  E.rest = (await add(V.maya, m.id, "rest", D(-5), null, null)).id;
  const e = await season(ctx, V.alex, "eli");
  E.eliPractice = (await add(V.alex, e.id, "practice", D(-1), "17:00", 60)).id;
  E.eliGame = (await add(V.alex, e.id, "game", D(-2), "10:00", 60)).id;
  E.eliOther = (await add(V.alex, e.id, "practice", D(-3), "17:00", 60)).id;
});
afterAll(closeTestDb);

describe("questions", () => {
  it("live in one file with a version, reuse the session effort scale, and use plain words", () => {
    expect(AFTER_CHECK_VERSION).toBe(1);
    expect(AFTER_CHECK.participated.options.map((o) => o.value)).toEqual(["yes", "cancelled", "did_not_go"]);
    expect(AFTER_CHECK.effort.options).toBe(RPE.options);
    expect(AFTER_CHECK.played.options.map((o) => o.value)).toEqual([1, 2, 3, 4, 5]);
    expect(AFTER_CHECK.coachNote.max).toBe(300);
    expect(JSON.stringify(AFTER_CHECK)).not.toContain("—");
  });
});

describe("storage: nothing stored twice", () => {
  it("a full answer writes one check row, one load row and one body report", async () => {
    const res = await save("maya", "practice", D(-1), {
      participated: "yes",
      durationMinutes: "75",
      rpe: "6",
      wentWell: "Passing was sharp",
      improve: "Serve receive",
      playedRating: "4",
      hurt: "yes",
      spotView: "front",
      spotRegion: "knee",
      spotSide: "left",
      spotType: "ache",
      spotLevel: "3",
      soreness: "3",
      fatigue: "2",
      coachNote: "Two-a-days start next week",
    });
    expect(res).toMatchObject({ status: "created", participated: "yes", load: 450, sharpPain: false, loggedAs: "athlete" });
    const row = await checkRow("practice", D(-1));
    expect(row).toMatchObject({
      id: res.checkId,
      orgId: ctx.orgId,
      athleteId: ctx.athletes.maya,
      kind: "practice",
      questionSetVersion: AFTER_CHECK_VERSION,
      participated: "yes",
      wentWell: "Passing was sharp",
      improve: "Serve receive",
      // "How do you feel you played?" is only asked after a game or tournament.
      playedRating: null,
      hurt: true,
      soreness: 3,
      fatigue: 2,
      coachNote: "Two-a-days start next week",
      loggedBy: V.maya.userId,
      loggedAs: "athlete",
      reviewedAt: null,
    });
    // Minutes and effort are NOT columns of the check: they live on the one load row.
    expect(Object.keys(row)).not.toEqual(expect.arrayContaining(["durationMinutes"]));
    expect(Object.keys(row)).not.toEqual(expect.arrayContaining(["rpe"]));
    const load = await loadRows("maya", D(-1));
    expect(load).toHaveLength(1);
    expect(load[0]).toMatchObject({ kind: "practice", durationMinutes: 75, sessionRpe: 6, source: "sport", enteredBy: V.maya.userId });
    const [log] = await db.select().from(anywhereSportLogs).where(eq(anywhereSportLogs.id, row.sportLogId!));
    expect(log).toMatchObject({ eventId: E.practice, occurrenceDate: D(-1), activitySessionId: load[0].id });
    // The body spot went to the existing body map, linked from the check, not copied into it.
    const [spot] = await db.select().from(bodyRegionReports).where(eq(bodyRegionReports.id, row.bodyReportId!));
    expect(spot).toMatchObject({ orgId: ctx.orgId, athleteId: ctx.athletes.maya, view: "front", region: "knee", side: "left", kind: "soreness", severity: 3, reportedBy: V.maya.userId });
    const audits = await db.select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.entityId, res.checkId)));
    expect(audits.map((a) => [a.action, a.summary])).toEqual([["anywhere.after_check.save", `After-activity check for practice on ${D(-1)}: took part`]]);
    // The audit line never carries a health answer or the free text.
    expect(JSON.stringify(audits)).not.toMatch(/soreness|knee|Passing|Two-a-days/i);
  });

  it("answering again updates the same check and the same load row in place", async () => {
    const before = await checkRow("practice", D(-1));
    const [loadBefore] = await loadRows("maya", D(-1));
    const res = await save("maya", "practice", D(-1), { participated: "yes", durationMinutes: 80, rpe: 7, wentWell: "Passing was sharp", hurt: "yes", spotView: "front", spotRegion: "knee", spotSide: "left", spotType: "ache", spotLevel: "3", soreness: 3, fatigue: 2 });
    expect(res).toMatchObject({ status: "updated", checkId: before.id, load: 560 });
    const load = await loadRows("maya", D(-1));
    expect(load).toHaveLength(1);
    expect(load[0]).toMatchObject({ id: loadBefore.id, durationMinutes: 80, sessionRpe: 7 });
    expect(await db.select().from(anywhereSportLogs).where(and(eq(anywhereSportLogs.eventId, E.practice), eq(anywhereSportLogs.occurrenceDate, D(-1))))).toHaveLength(1);
    expect(await db.select().from(anywhereAfterChecks).where(eq(anywhereAfterChecks.eventId, E.practice))).toHaveLength(1);
    const after = await checkRow("practice", D(-1));
    // The same spot again does not create a second body report; text that was cleared is cleared.
    expect(after.bodyReportId).toBe(before.bodyReportId);
    expect(after).toMatchObject({ improve: null, coachNote: null, wentWell: "Passing was sharp" });
    expect(await newReports("maya")).toHaveLength(1);
    // It lands in the existing load numbers, in the existing "sport" origin.
    const series = await athleteLoad(db, V.marcus, ctx.athletes.maya, TODAY);
    // (Found by its row id: the sample history also has a hand-entered practice on some weekdays.)
    expect(series.entries.filter((x) => x.id === loadBefore.id).map((x) => [x.date, x.origin, x.load])).toEqual([[D(-1), "sport", 560]]);
    const split = weeklyLoadByOrigin(series.entries, series.from, series.to);
    expect(split.find((w) => w.weekStart === startOfWeekYmd(D(-1)))!.sport).toBeGreaterThanOrEqual(560);
  });

  it("an unanswered question is NULL, never 0; an answered 0 is kept as 0", async () => {
    const res = await save("maya", "game", D(-2), { participated: "yes", durationMinutes: 90, rpe: 8 });
    expect(res).toMatchObject({ status: "created", load: 720 });
    expect(await checkRow("game", D(-2))).toMatchObject({ wentWell: null, improve: null, playedRating: null, hurt: null, bodyReportId: null, soreness: null, fatigue: null, coachNote: null });
    // Empty strings from an untouched form are unanswered too.
    await save("maya", "game", D(-2), { participated: "yes", durationMinutes: 90, rpe: 8, wentWell: "  ", improve: "", playedRating: "", soreness: "", fatigue: "", coachNote: "", hurt: "" });
    expect(await checkRow("game", D(-2))).toMatchObject({ wentWell: null, improve: null, playedRating: null, hurt: null, soreness: null, fatigue: null, coachNote: null });
    // "Not sore at all" and "nothing hurt" are answers. Effort 0 is an answer as well.
    await save("maya", "game", D(-2), { participated: "yes", durationMinutes: 90, rpe: 0, soreness: 0, fatigue: 1, hurt: "no", playedRating: 5 });
    expect(await checkRow("game", D(-2))).toMatchObject({ soreness: 0, fatigue: 1, hurt: false, bodyReportId: null, playedRating: 5 });
    expect((await loadRows("maya", D(-2)))[0]).toMatchObject({ durationMinutes: 90, sessionRpe: 0, kind: "game" });
  });

  it("taking part needs minutes and effort; every scale is checked", async () => {
    const err = await save("maya", "lesson", D(-3), { participated: "yes" }).catch((e) => e);
    expect(err).toBeInstanceOf(UserError);
    expect((err as UserError).fieldErrors).toEqual({ durationMinutes: "Enter the minutes", rpe: "Choose how hard it felt" });
    for (const bad of [{ rpe: 11 }, { rpe: -1 }, { durationMinutes: 0 }, { durationMinutes: 601 }, { soreness: 11 }, { fatigue: 0 }, { fatigue: 6 }, { playedRating: 0 }, { playedRating: 6 }, { coachNote: "x".repeat(301) }, { wentWell: "x".repeat(301) }]) {
      await expect(save("maya", "lesson", D(-3), { participated: "yes", durationMinutes: 45, rpe: 5, ...bad })).rejects.toThrow();
    }
    await expect(save("maya", "lesson", D(-3), { participated: "maybe" })).rejects.toThrow();
    expect(await checkRow("lesson", D(-3))).toBeUndefined();
    expect(await loadRows("maya", D(-3))).toEqual([]);
    // The database refuses out-of-range values too, whatever the code does.
    const row = await checkRow("game", D(-2));
    for (const patch of [{ soreness: 11 }, { soreness: -1 }, { fatigue: 0 }, { fatigue: 6 }, { playedRating: 0 }, { playedRating: 6 }, { questionSetVersion: 0 }]) {
      await expect(db.update(anywhereAfterChecks).set(patch).where(eq(anywhereAfterChecks.id, row.id))).rejects.toThrow();
    }
    await expect(db.update(anywhereAfterChecks).set({ participated: "maybe" as never }).where(eq(anywhereAfterChecks.id, row.id))).rejects.toThrow();
    await expect(db.update(anywhereAfterChecks).set({ loggedAs: "robot" as never }).where(eq(anywhereAfterChecks.id, row.id))).rejects.toThrow();
  });

  it("the two new kinds write load like any outside session, in the existing sport origin", async () => {
    expect(await save("maya", "lesson", D(-3), { participated: "yes", durationMinutes: 45, rpe: 5 })).toMatchObject({ load: 225 });
    expect(await save("maya", "weights", D(-4), { participated: "yes", durationMinutes: 40, rpe: 6 })).toMatchObject({ load: 240 });
    expect((await loadRows("maya", D(-3)))[0]).toMatchObject({ kind: "training", source: "sport", durationMinutes: 45, sessionRpe: 5 });
    expect((await loadRows("maya", D(-4)))[0]).toMatchObject({ kind: "training", source: "sport" });
    expect(await checkRow("lesson", D(-3))).toMatchObject({ kind: "private_training", title: "Skills lesson" });
    expect(await checkRow("weights", D(-4))).toMatchObject({ kind: "school_workout", title: "School workout" });
    const [log] = await db.select().from(anywhereSportLogs).where(eq(anywhereSportLogs.eventId, E.lesson));
    expect(log.kind).toBe("private_training");
  });

  it("'How do you feel you played?' is kept for a game or tournament only", async () => {
    await save("maya", "tournament", D(-6), { participated: "yes", durationMinutes: 240, rpe: 7, playedRating: 2 });
    expect(await checkRow("tournament", D(-6))).toMatchObject({ kind: "tournament", playedRating: 2 });
    await save("maya", "weights", D(-4), { participated: "yes", durationMinutes: 40, rpe: 6, playedRating: 5 });
    expect((await checkRow("weights", D(-4))).playedRating).toBeNull();
  });
});

describe("cancelled and did not go", () => {
  it("write no load row and no zero, and keep only the note for the coach", async () => {
    const before = (await loadRows("maya")).length;
    const res = await save("maya", "spare", D(-7), { participated: "cancelled", durationMinutes: 60, rpe: 5, wentWell: "ignored", soreness: 4, fatigue: 3, hurt: "yes", spotView: "front", spotRegion: "knee", spotSide: "right", spotType: "sharp", spotLevel: "9", coachNote: "Gym was closed" });
    expect(res).toMatchObject({ status: "created", participated: "cancelled", load: null, sharpPain: false });
    expect(await checkRow("spare", D(-7))).toMatchObject({ participated: "cancelled", sportLogId: null, wentWell: null, improve: null, playedRating: null, hurt: null, bodyReportId: null, soreness: null, fatigue: null, coachNote: "Gym was closed" });
    expect((await loadRows("maya")).length).toBe(before);
    expect(await loadRows("maya", D(-7))).toEqual([]);
    expect(await db.select().from(anywhereSportLogs).where(eq(anywhereSportLogs.eventId, E.spare))).toEqual([]);
    // No pain report was made from a check that says it did not happen.
    expect((await newReports("maya")).filter((r) => r.side === "right")).toEqual([]);
    // It is not counted as a zero-load day anywhere: no new activity row of any kind exists for that date.
    expect((await db.select().from(activitySessions).where(and(eq(activitySessions.orgId, ctx.orgId), eq(activitySessions.athleteId, ctx.athletes.maya), eq(activitySessions.activityDate, D(-7))))).filter((x) => !seededActivity.has(x.id))).toEqual([]);
  });

  it("changing a 'yes' to 'I did not go' removes the load row that was logged, and that is audited", async () => {
    await save("maya", "spare", D(-7), { participated: "yes", durationMinutes: 60, rpe: 5, hurt: "yes", spotView: "front", spotRegion: "ankle_foot", spotSide: "left", spotType: "sharp", spotLevel: "6" });
    const [load] = await loadRows("maya", D(-7));
    expect(load).toMatchObject({ durationMinutes: 60, sessionRpe: 5 });
    const yes = await checkRow("spare", D(-7));
    const [report] = await db.select().from(bodyRegionReports).where(eq(bodyRegionReports.id, yes.bodyReportId!));
    expect(report).toMatchObject({ kind: "pain", reviewStatus: "new" });
    expect(report.reviewTaskId).not.toBeNull();

    const res = await save("maya", "spare", D(-7), { participated: "did_not_go" });
    expect(res).toMatchObject({ status: "updated", participated: "did_not_go", load: null, checkId: yes.id });
    expect(await loadRows("maya", D(-7))).toEqual([]);
    expect(await db.select().from(anywhereSportLogs).where(eq(anywhereSportLogs.eventId, E.spare))).toEqual([]);
    expect(await checkRow("spare", D(-7))).toMatchObject({ participated: "did_not_go", sportLogId: null, hurt: null, bodyReportId: null });
    const removed = await db.select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.entityId, load.id), eq(auditEvents.action, "anywhere.sport.log_remove")));
    expect(removed.map((a) => a.summary)).toEqual([`Removed the practice load row for ${D(-7)}: the athlete did not go`]);
    // The pain report that the withdrawn answer made is closed, with its review task, because nobody had looked yet.
    const [closed] = await db.select().from(bodyRegionReports).where(eq(bodyRegionReports.id, report.id));
    expect(closed.reviewStatus).toBe("reviewed");
    expect((await db.select().from(tasks).where(eq(tasks.id, report.reviewTaskId!)))[0].status).toBe("cancelled");
    // And back to "yes" makes one load row again.
    await save("maya", "spare", D(-7), { participated: "yes", durationMinutes: 50, rpe: 4 });
    expect((await loadRows("maya", D(-7))).map((l) => [l.durationMinutes, l.sessionRpe])).toEqual([[50, 4]]);
  });

  it("a day logged with the old practice form is the same load row: the check updates it instead of adding one", async () => {
    await db.transaction((tx) => logSport(tx, V.tess, { athleteId: ctx.athletes.eli, eventId: E.eliOther, occurrenceDate: D(-3), durationMinutes: 60, rpe: 5, clientKey: "old-form-1" }, NOW));
    expect((await loadRows("eli", D(-3))).map((l) => [l.durationMinutes, l.sessionRpe])).toEqual([[60, 5]]);
    const t = await afterCheckTarget(db, V.alex, E.eliOther, D(-3), NOW);
    expect(t.answers).toMatchObject({ participated: "yes", durationMinutes: 60, rpe: 5, loggedAs: "athlete" });
    await db.transaction((tx) => saveAfterCheck(tx, V.alex, { eventId: E.eliOther, occurrenceDate: D(-3), participated: "yes", durationMinutes: 70, rpe: 6 }, NOW));
    expect((await loadRows("eli", D(-3))).map((l) => [l.durationMinutes, l.sessionRpe])).toEqual([[70, 6]]);
    expect(await db.select().from(anywhereSportLogs).where(eq(anywhereSportLogs.eventId, E.eliOther))).toHaveLength(1);
  });
});

describe("the hurt question reuses the body map, the sharp-pain flow and the coach task", () => {
  it("a sharp pain answer creates a pain report with the existing review task", async () => {
    const res = await save("maya", "weights", D(-4), { participated: "yes", durationMinutes: 40, rpe: 6, hurt: "yes", spotView: "back", spotRegion: "lower_back", spotSide: "center", spotType: "sharp", spotLevel: "9" });
    expect(res.sharpPain).toBe(true);
    const row = await checkRow("weights", D(-4));
    const [report] = await db.select().from(bodyRegionReports).where(eq(bodyRegionReports.id, row.bodyReportId!));
    expect(report).toMatchObject({ kind: "pain", severity: 9, view: "back", region: "lower_back", reviewStatus: "new" });
    const [task] = await db.select().from(tasks).where(eq(tasks.id, report.reviewTaskId!));
    expect(task).toMatchObject({ orgId: ctx.orgId, title: "Review a body-map self-report", relatedType: "body_region_report", relatedId: report.id, priority: "high", status: "open" });
    // Changing the spot closes the old report and opens a new one; saying nothing hurt closes it.
    await save("maya", "weights", D(-4), { participated: "yes", durationMinutes: 40, rpe: 6, hurt: "yes", spotView: "front", spotRegion: "shoulder", spotSide: "right", spotType: "ache", spotLevel: "3" });
    const moved = await checkRow("weights", D(-4));
    expect(moved.bodyReportId).not.toBe(row.bodyReportId);
    expect((await db.select().from(bodyRegionReports).where(eq(bodyRegionReports.id, report.id)))[0].reviewStatus).toBe("reviewed");
    await save("maya", "weights", D(-4), { participated: "yes", durationMinutes: 40, rpe: 6, hurt: "no" });
    expect(await checkRow("weights", D(-4))).toMatchObject({ hurt: false, bodyReportId: null });
    // "Yes" with no spot tapped is still an answer; a spot that does not exist is refused.
    await save("maya", "weights", D(-4), { participated: "yes", durationMinutes: 40, rpe: 6, hurt: "yes" });
    expect(await checkRow("weights", D(-4))).toMatchObject({ hurt: true, bodyReportId: null });
    await expect(save("maya", "weights", D(-4), { participated: "yes", durationMinutes: 40, rpe: 6, hurt: "yes", spotView: "front", spotRegion: "lower_back", spotSide: "left", spotType: "ache", spotLevel: "3" })).rejects.toThrow(UserError);
  });
});

describe("when a check can be answered", () => {
  it("only once the event has ended, for up to 30 days, and never for a rest day or a wrong date", async () => {
    await expect(save("maya", "tonight", TODAY, { participated: "yes", durationMinutes: 60, rpe: 5 })).rejects.toThrow(/once it has happened/);
    await expect(save("maya", "old", D(-(AFTER_CHECK_MAX_DAYS_BACK + 1)), { participated: "yes", durationMinutes: 60, rpe: 5 })).rejects.toThrow(/up to 30 days back/);
    await expect(save("maya", "rest", D(-5), { participated: "yes", durationMinutes: 60, rpe: 5 })).rejects.toThrow(/travel day or a rest day/);
    await expect(save("maya", "practice", D(-8), { participated: "yes", durationMinutes: 60, rpe: 5 })).rejects.toThrow(/not on that day/);
    // After it ends tonight, it opens.
    expect(await save("maya", "tonight", TODAY, { participated: "cancelled" }, localToUtc(TODAY, "19:01"))).toMatchObject({ status: "created" });
    await db.delete(anywhereAfterChecks).where(eq(anywhereAfterChecks.eventId, E.tonight));
    const t = (id: string, date: string) => afterCheckTarget(db, V.maya, id, date, NOW);
    expect((await t(E.tonight, TODAY)).state).toBe("not_yet");
    expect((await t(E.old, D(-(AFTER_CHECK_MAX_DAYS_BACK + 1)))).state).toBe("too_old");
    expect((await t(E.practice, D(-1))).state).toBe("open");
    await expect(t(E.rest, D(-5))).rejects.toThrow(AuthzError);
    await expect(t(E.practice, D(-8))).rejects.toThrow(AuthzError);
    await expect(t("not-a-uuid", D(-1))).rejects.toThrow(AuthzError);
    await expect(t(E.practice, "yesterday")).rejects.toThrow(AuthzError);
  });

  it("open checks: ended, unanswered, newest first, with the configured window", async () => {
    const open = (await openAfterChecks(db, V.alex, ctx.athletes.eli, NOW))!;
    expect(open.windowHours).toBe(48);
    // Eli: practice yesterday and a game two days ago are open; the day logged with the old form is not.
    expect(open.items.map((i) => [i.date, i.kind, i.title, i.source])).toEqual([
      [D(-1), "practice", "Practice", "Sample Club"],
      [D(-2), "game", "Game", "Sample Club"],
    ]);
    // Yesterday 6:00 PM is 18 hours ago: inside 48 hours. The game ended 49 hours ago: later entry only, from the calendar.
    expect(open.items.map((i) => i.inWindow)).toEqual([true, false]);
    expect(open.canAnswer).toBe(true);
    // Maya answered everything except tonight's practice (not over yet) and the one that is too old.
    expect((await openAfterChecks(db, V.maya, ctx.athletes.maya, NOW))!.items).toEqual([]);
    // Athlete Home offers the in-window ones.
    const home = await anywhereHome(db, V.alex, ctx.athletes.eli, { today: TODAY, now: NOW });
    expect(home.afterChecks!.items.map((i) => i.date)).toEqual([D(-1)]);
    expect(home.afterChecks!.canAnswer).toBe(true);
    // No training access, no list.
    expect(await openAfterChecks(db, V.chris, ctx.athletes.eli, NOW)).toBeNull();
    expect(await openAfterChecks(db, V.otherOwner, ctx.athletes.eli, NOW)).toBeNull();
  });
});

describe("who may answer", () => {
  const yes = { participated: "yes", durationMinutes: 60, rpe: 5 };

  it("the rule comes from policy.ts: athlete, assigned coach, and a guardian only when the athlete is under 13", async () => {
    const sections = async (who: string, athleteKey: string) => afterCheckSections(db, V[who], ctx.athletes[athleteKey], TODAY);
    expect(await sections("maya", "maya")).toEqual({ effort: true, body: true, as: "athlete" });
    expect(await sections("marcus", "maya")).toEqual({ effort: true, body: true, as: "staff" });
    expect(await sections("rod", "maya")).toEqual({ effort: true, body: true, as: "staff" });
    // Maya is 15: her parents can see the check and cannot answer it.
    expect(await sections("alex", "maya")).toEqual({ effort: false, body: false, as: "guardian" });
    expect(await sections("jordan", "maya")).toEqual({ effort: false, body: false, as: "guardian" });
    // Eli is 12. Alex has health access; Jordan does not.
    expect(await sections("alex", "eli")).toEqual({ effort: true, body: true, as: "guardian" });
    expect(await sections("jordan", "eli")).toEqual({ effort: true, body: false, as: "guardian" });
    // Chris is nobody's guardian here; Tess does not coach Maya; operations and the kiosk never log.
    for (const who of ["chris", "tess", "erin", "kiosk", "otherOwner", "dana"]) expect((await sections(who, "maya")).effort).toBe(false);
    expect((await sections("chris", "eli")).effort).toBe(false);
    // It is exactly the existing capability, nothing new.
    expect((await athleteCapabilities(db, V.alex, ctx.athletes.eli, { today: TODAY })).has("training.log_at_home")).toBe(true);
    expect((await athleteCapabilities(db, V.alex, ctx.athletes.maya, { today: TODAY })).has("training.log_at_home")).toBe(false);
  });

  it("people who may not answer are refused and nothing is written", async () => {
    for (const who of ["alex", "jordan", "chris", "tess", "erin", "kiosk", "otherOwner", "dana"]) {
      await expect(save(who, "practice", D(-1), { ...yes, durationMinutes: 99 })).rejects.toThrow(AuthzError);
    }
    for (const who of ["chris", "marcus", "maya", "kiosk", "otherOwner", "erin"]) await expect(save(who, "eliPractice", D(-1), yes)).rejects.toThrow(AuthzError);
    expect((await loadRows("maya", D(-1))).map((l) => l.durationMinutes)).toEqual([80]);
    expect(await checkRow("eliPractice", D(-1))).toBeUndefined();
    expect(await loadRows("eli", D(-1))).toEqual([]);
  });

  it("under 13: a guardian answers on the child's behalf, stored and shown as logged by a parent", async () => {
    const res = await save("alex", "eliPractice", D(-1), { ...yes, wentWell: "First touch", hurt: "yes", spotView: "front", spotRegion: "knee", spotSide: "left", spotType: "ache", spotLevel: "3", soreness: 2, fatigue: 2 });
    expect(res).toMatchObject({ status: "created", loggedAs: "guardian", load: 300 });
    const row = await checkRow("eliPractice", D(-1));
    expect(row).toMatchObject({ loggedAs: "guardian", loggedBy: V.alex.userId, hurt: true, soreness: 2, fatigue: 2, wentWell: "First touch" });
    expect(row.bodyReportId).not.toBeNull();
    expect((await loadRows("eli", D(-1)))[0]).toMatchObject({ durationMinutes: 60, sessionRpe: 5, enteredBy: V.alex.userId });
    const [a] = await db.select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.entityId, res.checkId)));
    expect(a.summary).toBe(`After-activity check for practice on ${D(-1)}: took part (logged by a parent)`);
    expect(AFTER_CHECK.loggedByParent).toBe("Logged by a parent");
    const queue = await afterCheckReviewQueue(db, V.tess, { now: NOW });
    expect(queue.find((q) => q.id === res.checkId)).toMatchObject({ loggedAs: "guardian", loggedByName: "Alex Parker", athleteName: expect.stringContaining("Eli") });
  });

  it("a guardian without health access answers effort and text only; health answers are neither written nor wiped", async () => {
    // Jordan changes the minutes on the check Alex sent. What Alex answered about the body stays as it was.
    const before = await checkRow("eliPractice", D(-1));
    const res = await save("jordan", "eliPractice", D(-1), { ...yes, durationMinutes: 65, wentWell: "First touch", improve: "Left foot", hurt: "no", soreness: 9, fatigue: 5 });
    expect(res).toMatchObject({ status: "updated", loggedAs: "guardian", load: 325 });
    const after = await checkRow("eliPractice", D(-1));
    expect(after).toMatchObject({ hurt: true, soreness: 2, fatigue: 2, bodyReportId: before.bodyReportId, improve: "Left foot", loggedBy: V.jordan.userId });
    // On a fresh check Jordan's health answers are simply not stored.
    await save("jordan", "eliGame", D(-2), { ...yes, soreness: 7, fatigue: 4, hurt: "yes", spotView: "front", spotRegion: "knee", spotSide: "right", spotType: "sharp", spotLevel: "9", playedRating: 4 });
    expect(await checkRow("eliGame", D(-2))).toMatchObject({ hurt: null, soreness: null, fatigue: null, bodyReportId: null, playedRating: 4, loggedAs: "guardian" });
    expect(await db.select().from(bodyRegionReports).where(and(eq(bodyRegionReports.athleteId, ctx.athletes.eli), eq(bodyRegionReports.side, "right")))).toEqual([]);
  });

  it("a coach enters it for their own athlete as staff", async () => {
    const res = await db.transaction((tx) => saveAfterCheck(tx, V.tess, { eventId: E.eliGame, occurrenceDate: D(-2), participated: "yes", durationMinutes: 55, rpe: 7, soreness: 1 }, NOW));
    expect(res).toMatchObject({ status: "updated", loggedAs: "staff" });
    expect(await checkRow("eliGame", D(-2))).toMatchObject({ loggedAs: "staff", loggedBy: V.tess.userId, soreness: 1 });
  });
});

describe("who may read what", () => {
  it("health answers follow health.read; effort, minutes and the self-review text follow training.read", async () => {
    const alex = await afterCheckTarget(db, V.alex, E.eliPractice, D(-1), NOW);
    expect(alex).toMatchObject({ state: "open", canSeeTraining: true, canSeeHealth: true, firstName: "Eli", kind: "practice", source: "Sample Club", defaultMinutes: 60 });
    expect(alex.answers).toMatchObject({ participated: "yes", durationMinutes: 65, rpe: 5, wentWell: "First touch", improve: "Left foot", loggedAs: "guardian" });
    expect(alex.answers!.health).toEqual({ hurt: true, soreness: 2, fatigue: 2, spot: { view: "front", region: "knee", side: "left", type: "ache", level: 3 } });
    // Jordan: same effort and text, and no health answers at all (undefined, not null and not zero).
    const jordan = await afterCheckTarget(db, V.jordan, E.eliPractice, D(-1), NOW);
    expect(jordan.canSeeHealth).toBe(false);
    expect(jordan.answers).toMatchObject({ durationMinutes: 65, rpe: 5, wentWell: "First touch" });
    expect(jordan.answers!.health).toBeUndefined();
    expect(JSON.stringify(jordan)).not.toMatch(/soreness|fatigue|knee/);
    const hist = await afterCheckHistory(db, V.jordan, ctx.athletes.eli, { now: NOW });
    expect(hist.length).toBeGreaterThanOrEqual(2);
    expect(hist.every((h) => h.health === undefined)).toBe(true);
    expect((await afterCheckHistory(db, V.alex, ctx.athletes.eli, { now: NOW })).find((h) => h.date === D(-1))!.health).toEqual({ hurt: true, soreness: 2, fatigue: 2, sharp: false });
    // Maya's parents may read her check though they cannot answer it.
    const parent = await afterCheckTarget(db, V.alex, E.practice, D(-1), NOW);
    expect(parent).toMatchObject({ state: "not_allowed", answers: { durationMinutes: 80, rpe: 7 } });
    // Unrelated guardian, a coach of another group, the kiosk and another organization: nothing.
    for (const who of ["chris", "tess", "kiosk", "otherOwner", "dana"]) {
      await expect(afterCheckTarget(db, V[who], E.practice, D(-1), NOW)).rejects.toThrow(AuthzError);
      await expect(afterCheckHistory(db, V[who], ctx.athletes.maya)).rejects.toThrow(AuthzError);
    }
    // Operations may see the calendar entry and has no health access.
    const erin = await afterCheckTarget(db, V.erin, E.practice, D(-1), NOW);
    expect(erin).toMatchObject({ state: "not_allowed", canSeeHealth: false });
    expect(erin.answers?.health).toBeUndefined();
  });

  it("history and trends: the athlete's own record, per kind per week, with unknown left out rather than counted as zero", async () => {
    const hist = await afterCheckHistory(db, V.maya, ctx.athletes.maya, { now: NOW });
    expect(hist.map((h) => h.date)).toEqual([...hist.map((h) => h.date)].sort().reverse());
    expect(hist.find((h) => h.date === D(-1))).toMatchObject({ kind: "practice", participated: "yes", durationMinutes: 80, rpe: 7, load: 560, loggedAs: "athlete" });
    const trends = afterCheckTrends([
      { date: "2026-03-02", kind: "practice", participated: "yes", durationMinutes: 90, rpe: 6 },
      { date: "2026-03-04", kind: "practice", participated: "yes", durationMinutes: 60, rpe: 5 },
      { date: "2026-03-05", kind: "practice", participated: "cancelled", durationMinutes: null, rpe: null },
      { date: "2026-03-07", kind: "game", participated: "yes", durationMinutes: 80, rpe: 9 },
      { date: "2026-03-08", kind: "school_workout", participated: "did_not_go", durationMinutes: null, rpe: null },
      { date: "2026-03-10", kind: "private_training", participated: "yes", durationMinutes: 45, rpe: null },
    ]);
    expect(trends).toEqual([
      { weekStart: "2026-03-09", kind: "private_training", sessions: 1, minutes: 45, avgEffort: null },
      { weekStart: "2026-03-02", kind: "game", sessions: 1, minutes: 80, avgEffort: 9 },
      { weekStart: "2026-03-02", kind: "practice", sessions: 2, minutes: 150, avgEffort: 5.5 },
    ]);
    expect(afterCheckTrends([])).toEqual([]);
  });
});

describe("coach review queue", () => {
  it("shows new checks for the coach's own athletes only, with the note and pain flags", async () => {
    const marcus = await afterCheckReviewQueue(db, V.marcus, { now: NOW });
    const tess = await afterCheckReviewQueue(db, V.tess, { now: NOW });
    expect(new Set(marcus.map((r) => r.athleteId))).toEqual(new Set([ctx.athletes.maya]));
    expect(new Set(tess.map((r) => r.athleteId))).toEqual(new Set([ctx.athletes.eli]));
    expect(marcus.every((r) => r.reviewedAt === null)).toBe(true);
    // The owner sees both; operations sees them without health answers; families and the kiosk have no queue.
    expect(new Set((await afterCheckReviewQueue(db, V.rod, { now: NOW })).map((r) => r.athleteId))).toEqual(new Set([ctx.athletes.maya, ctx.athletes.eli]));
    expect((await afterCheckReviewQueue(db, V.erin, { now: NOW })).every((r) => r.health === undefined)).toBe(true);
    for (const who of ["alex", "maya", "kiosk"]) await expect(afterCheckReviewQueue(db, V[who])).rejects.toThrow(AuthzError);
    expect(await afterCheckReviewQueue(db, V.otherOwner, { now: NOW })).toEqual([]);
    // A sharp pain answer is flagged.
    await save("maya", "lesson", D(-3), { participated: "yes", durationMinutes: 45, rpe: 5, hurt: "yes", spotView: "front", spotRegion: "ankle_foot", spotSide: "left", spotType: "sharp", spotLevel: "6", coachNote: "Rolled it in warm-up" });
    const flagged = (await afterCheckReviewQueue(db, V.marcus, { now: NOW })).find((r) => r.date === D(-3))!;
    expect(flagged).toMatchObject({ coachNote: "Rolled it in warm-up", health: { hurt: true, sharp: true } });
    expect(flagged.athleteName).toContain("Maya");
  });

  it("marking reviewed is audited and scoped; a later change puts the check back in the queue", async () => {
    const [first] = (await afterCheckReviewQueue(db, V.marcus, { now: NOW })).filter((r) => r.date === D(-3));
    for (const who of ["tess", "alex", "maya", "erin", "otherOwner"]) await expect(db.transaction((tx) => markAfterCheckReviewed(tx, V[who], first.id, NOW))).rejects.toThrow(AuthzError);
    await db.transaction((tx) => markAfterCheckReviewed(tx, V.marcus, first.id, NOW));
    await db.transaction((tx) => markAfterCheckReviewed(tx, V.marcus, first.id, NOW));
    expect((await afterCheckReviewQueue(db, V.marcus, { now: NOW })).map((r) => r.id)).not.toContain(first.id);
    expect((await afterCheckReviewQueue(db, V.marcus, { now: NOW, includeReviewed: true })).map((r) => r.id)).toContain(first.id);
    const audits = await db.select().from(auditEvents).where(and(eq(auditEvents.entityId, first.id), eq(auditEvents.action, "anywhere.after_check.review")));
    expect(audits).toHaveLength(1);
    expect(await checkRow("lesson", D(-3))).toMatchObject({ reviewedBy: V.marcus.userId });
    await save("maya", "lesson", D(-3), { participated: "yes", durationMinutes: 50, rpe: 5, coachNote: "Feels fine now" });
    expect((await afterCheckReviewQueue(db, V.marcus, { now: NOW })).map((r) => r.id)).toContain(first.id);
    expect(await checkRow("lesson", D(-3))).toMatchObject({ reviewedAt: null, reviewedBy: null });
  });
});

describe("reminder", () => {
  let rem: Ctx;
  const R: Record<string, Viewer> = {};
  const ids: Record<string, string> = {};
  const sent = async (athleteKey?: string) =>
    db
      .select({ id: messages.id, body: messages.body, key: messages.clientMutationId, subject: threads.subject })
      .from(messages)
      .innerJoin(threads, eq(threads.id, messages.threadId))
      .where(and(eq(threads.orgId, rem.orgId), like(messages.clientMutationId, athleteKey ? `anywhere.aftercheck:${rem.athletes[athleteKey]}:%` : "anywhere.aftercheck:%")));
  const settings = (over: Record<string, unknown> = {}) => ({ primerLift: "on", minGapHours: 3, maxDaysInARow: 6, weeklyTarget: 2, windowHours: 48, reminderOn: "on", reminderEmail: "", reminderSms: "", reminderSubject: SAMPLE_REMINDER_SUBJECT, reminderBody: SAMPLE_REMINDER_BODY, ...over });

  beforeAll(async () => {
    rem = await seedOrg(TODAY, { modules: ["scheduling", "training", "science"] });
    for (const k of ["rod", "alex", "jordan", "maya", "marcus", "dana"]) R[k] = await viewerFor(rem, k);
    const m = await season(rem, R.maya, "maya");
    ids.practice = (await add(R.maya, m.id, "practice", D(-1), "16:00", 90)).id;
    ids.lesson = (await add(R.maya, m.id, "private_training", D(-1), "19:00", 45, { title: "Skills lesson" })).id;
    const e = await season(rem, R.alex, "eli");
    ids.eli = (await add(R.alex, e.id, "practice", D(-1), "17:00", 60)).id;
  });

  it("is registered as a scheduled job, and is not one of the nightly jobs", () => {
    expect(AFTER_CHECK_REMIND_JOB).toBe("anywhere.aftercheck.remind");
    expect(Object.keys(scheduledJobHandlers(db))).toContain(AFTER_CHECK_REMIND_JOB);
    expect(Object.keys(jobHandlers)).toContain(AFTER_CHECK_REMIND_JOB);
    expect(SCHEDULED_JOBS.find((j) => j.type === AFTER_CHECK_REMIND_JOB)).toMatchObject({ label: "After-activity check reminder" });
    expect(NIGHTLY_JOB_TYPES as readonly string[]).not.toContain(AFTER_CHECK_REMIND_JOB);
  });

  it("the wording is filled in from the owner's text, and the day to remind about is the newest one that is fully over", () => {
    expect(renderReminder(SAMPLE_REMINDER_BODY, { first_name: "Alex", athlete_first_name: "Maya", activities: "Practice and Skills lesson", link: "https://hub.example/x" })).toBe(
      "Hi Alex, how did Practice and Skills lesson go for Maya? The after-activity check takes about two minutes and helps the coaches plan the week: https://hub.example/x",
    );
    expect(renderReminder("{unknown} {first_name}", { first_name: "A", athlete_first_name: "B", activities: "C", link: "D" })).toBe("{unknown} A");
    const item = (date: string, endsHoursAgo: number, dayEndsHoursAgo: number, inWindow = true) => ({ eventId: `${date}-${endsHoursAgo}`, date, kind: "practice" as const, title: "Practice", source: "", startsAt: new Date(NOW.getTime() - (endsHoursAgo + 1) * 3_600_000), endedAt: new Date(NOW.getTime() - endsHoursAgo * 3_600_000), dayEndsAt: new Date(NOW.getTime() - dayEndsHoursAgo * 3_600_000), inWindow });
    expect(reminderDay([], NOW)).toBeNull();
    expect(reminderDay([item(D(-3), 70, 70, false)], NOW)).toBeNull();
    // Today's morning event is over, but another one today is still to come: wait, and remind about yesterday meanwhile.
    expect(reminderDay([item(TODAY, 3, -5), item(D(-1), 20, 18)], NOW)).toMatchObject({ date: D(-1) });
    expect(reminderDay([item(TODAY, 3, 1), item(D(-1), 20, 18)], NOW)).toMatchObject({ date: TODAY });
  });

  it("OFF by default: nothing is put on the queue and nothing is written, even when run by hand", async () => {
    await db
      .transaction(async (tx) => {
        await enqueueScheduledJobs(tx, new Date("2031-07-09T15:00:00Z"));
        await enqueueScheduledJobs(tx, new Date("2031-07-09T16:00:00Z"));
        expect(await tx.select().from(jobs).where(and(eq(jobs.orgId, rem.orgId), eq(jobs.type, AFTER_CHECK_REMIND_JOB)))).toEqual([]);
        throw new Error("rollback");
      })
      .catch((e) => {
        if ((e as Error).message !== "rollback") throw e;
      });
    expect(await runAfterCheckReminders(db, rem.orgId, { now: NOW })).toEqual({ skipped: "after-activity reminders are turned off" });
    expect(await sent()).toEqual([]);
    expect((await db.select({ n: sql<number>`count(*)::int` }).from(threads).where(eq(threads.orgId, rem.orgId)))[0].n).toBe(0);
  });

  it("once an owner turns it on, a job is queued each hour for that organization only", async () => {
    await db
      .transaction(async (tx) => {
        await saveCalendarSettings(tx, R.rod, settings());
        const mine = async (orgId: string) => (await tx.select().from(jobs).where(and(eq(jobs.orgId, orgId), eq(jobs.type, AFTER_CHECK_REMIND_JOB)))).map((j) => j.dedupeKey).sort();
        // 05:10 UTC is 1:10 AM local: before the nightly hour, and the reminder is still queued (it is hourly).
        await enqueueScheduledJobs(tx, new Date("2031-07-09T05:10:00Z"));
        await enqueueScheduledJobs(tx, new Date("2031-07-09T05:40:00Z"));
        expect(await mine(rem.orgId)).toEqual([`${AFTER_CHECK_REMIND_JOB}:${rem.orgId}:2031-07-09:01`]);
        await enqueueScheduledJobs(tx, new Date("2031-07-09T06:10:00Z"));
        expect(await mine(rem.orgId)).toHaveLength(2);
        expect(await mine(ctx.orgId)).toEqual([]);
        throw new Error("rollback");
      })
      .catch((e) => {
        if ((e as Error).message !== "rollback") throw e;
      });
  });

  it("sends one message per athlete per day covering all that day's events, through the messaging pipeline", async () => {
    // Eli's practice was cancelled and his parent said so: that is a check, so no reminder for Eli.
    await db.transaction((tx) => saveAfterCheck(tx, R.alex, { eventId: ids.eli, occurrenceDate: D(-1), participated: "cancelled" }, NOW));
    await db.transaction((tx) => saveCalendarSettings(tx, R.rod, settings()));
    const run = await runAfterCheckReminders(db, rem.orgId, { now: NOW });
    expect(run).toEqual({ date: TODAY, athletes: 2, remindersSent: 2, failed: 0 });
    const out = await sent("maya");
    // Maya is a minor: the messaging rule routes to her guardians, one message each, and not to Maya.
    expect(out).toHaveLength(2);
    expect(out.map((m) => m.key).sort()).toEqual([rem.people.alex_parker, rem.people.jordan_parker].map((p) => `anywhere.aftercheck:${rem.athletes.maya}:${D(-1)}:${p}`).sort());
    expect(await sent("eli")).toEqual([]);
    const alexMsg = out.find((m) => m.key!.endsWith(rem.people.alex_parker))!;
    expect(alexMsg.subject).toBe("How did it go?");
    // One message names both of yesterday's events and links to the first check.
    expect(alexMsg.body).toContain("Hi Alex, how did Practice and Skills lesson go for Maya?");
    expect(alexMsg.body).toContain(`/anywhere/check/${ids.practice}/${D(-1)}?athlete=${rem.athletes.maya}`);
    // In-app only: no email or text delivery was planned, and nothing is marked sent by a provider.
    const deliveries = await db.select().from(messageDeliveries).where(sql`${messageDeliveries.messageId} in (${sql.join(out.map((m) => sql`${m.id}`), sql`, `)})`);
    expect(deliveries.map((d) => d.channel)).toEqual(["in_app", "in_app"]);
  });

  it("dedupe: running again the same hour, later that day, or the next day adds nothing for the same event day", async () => {
    for (const hours of [0, 1, 6]) {
      const again = await runAfterCheckReminders(db, rem.orgId, { now: new Date(NOW.getTime() + hours * 3_600_000) });
      expect(again).toMatchObject({ remindersSent: 0, failed: 0 });
    }
    expect(await runAfterCheckReminders(db, rem.orgId, { now: new Date(NOW.getTime() + 24 * 3_600_000) })).toMatchObject({ remindersSent: 0 });
    expect(await sent()).toHaveLength(2);
  });

  it("at most one reminder per athlete per day, even when a second event day opens the same day", async () => {
    // A morning event today that is already over. Maya's guardians were already reminded today (about yesterday).
    const m = (await db.select().from(anywhereAfterChecks).where(eq(anywhereAfterChecks.orgId, rem.orgId))).length;
    expect(m).toBe(1);
    const seasonId = (await db.transaction((tx) => createSeason(tx, R.maya, { athleteId: rem.athletes.maya, sport: "Track", teamName: "Sample Track Club", startsOn: D(-5), endsOn: D(5) }))).id;
    ids.morning = (await add(R.maya, seasonId, "school_workout", TODAY, "07:00", 45)).id;
    expect(await runAfterCheckReminders(db, rem.orgId, { now: new Date(NOW.getTime() + 2 * 3_600_000) })).toMatchObject({ remindersSent: 0 });
    // Tomorrow it is still open and inside the window: one reminder each, for that event day.
    const tomorrow = new Date(NOW.getTime() + 24 * 3_600_000);
    expect(await runAfterCheckReminders(db, rem.orgId, { now: tomorrow })).toMatchObject({ remindersSent: 2 });
    expect(await runAfterCheckReminders(db, rem.orgId, { now: new Date(tomorrow.getTime() + 3_600_000) })).toMatchObject({ remindersSent: 0 });
    const out = await sent("maya");
    expect(out).toHaveLength(4);
    expect(out.filter((x) => x.key!.includes(`:${TODAY}:`)).every((x) => x.body.includes("School workout"))).toBe(true);
  });

  it("an answered day gets no reminder, and email or text go through consent and the not-configured state, never straight out", async () => {
    await db.transaction((tx) => saveCalendarSettings(tx, R.rod, settings({ reminderEmail: "on", reminderSms: "on", reminderSubject: "Quick check", reminderBody: "{first_name}: {link}" })));
    // Test files share one database and other suites run the job worker. Give this organization's Dana an
    // address no other suite counts, so a queued email here can never be mistaken for one of theirs.
    await db.update(people).set({ email: "dana.aftercheck@example.test" }).where(and(eq(people.orgId, rem.orgId), eq(people.id, rem.people.dana_brooks)));
    const dana = await season(rem, R.dana, "dana");
    const answered = (await add(R.dana, dana.id, "practice", D(-1), "09:00", 60)).id;
    const open = (await add(R.dana, dana.id, "practice", D(-1), "11:00", 60)).id;
    await db.transaction((tx) => saveAfterCheck(tx, R.dana, { eventId: answered, occurrenceDate: D(-1), participated: "did_not_go" }, NOW));
    const run = await runAfterCheckReminders(db, rem.orgId, { now: NOW });
    expect(run).toMatchObject({ remindersSent: 1, failed: 0 });
    // Dana is an adult: the message goes to Dana, about the one event that is still open.
    const [msg] = await sent("dana");
    expect(msg.key).toBe(`anywhere.aftercheck:${rem.athletes.dana}:${D(-1)}:${rem.people.dana_brooks}`);
    expect(msg.subject).toBe("Quick check");
    expect(msg.body).toContain(`/anywhere/check/${open}/${D(-1)}`);
    const deliveries = await db.select().from(messageDeliveries).where(eq(messageDeliveries.messageId, msg.id));
    expect(deliveries.map((d) => d.channel).sort()).toEqual(expect.arrayContaining(["in_app"]));
    // No provider exists in tests: nothing external may be marked as sent or delivered.
    for (const d of deliveries.filter((x) => x.channel !== "in_app")) expect(["not_configured", "suppressed", "queued"]).toContain(d.status);
    // Leave nothing due on the shared queue for another suite's worker to pick up.
    await db.update(jobs).set({ status: "cancelled" }).where(and(eq(jobs.orgId, rem.orgId), eq(jobs.type, "messaging.deliver"), eq(jobs.status, "pending")));
    // Answer it: the next run has nothing to say to Dana.
    await db.transaction((tx) => saveAfterCheck(tx, R.dana, { eventId: open, occurrenceDate: D(-1), participated: "yes", durationMinutes: 60, rpe: 4 }, NOW));
    expect(await runAfterCheckReminders(db, rem.orgId, { now: new Date(NOW.getTime() + 26 * 3_600_000) })).toMatchObject({ failed: 0 });
    expect(await sent("dana")).toHaveLength(1);
  });

  it("turning it off stops it again", async () => {
    await db.transaction((tx) => saveCalendarSettings(tx, R.rod, settings({ reminderOn: "" })));
    const n = (await sent()).length;
    expect(await runAfterCheckReminders(db, rem.orgId, { now: new Date(NOW.getTime() + 72 * 3_600_000) })).toEqual({ skipped: "after-activity reminders are turned off" });
    expect((await sent()).length).toBe(n);
    const [a] = (await db.select().from(auditEvents).where(and(eq(auditEvents.orgId, rem.orgId), eq(auditEvents.action, "org.anywhere_calendar_settings_update")))).slice(-1);
    expect(a.summary).toMatch(/Training calendar settings saved/);
  });
});
