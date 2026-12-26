import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { and, eq, gte, lte, sql } from "drizzle-orm";
import { activitySessions, anywhereSeasons, anywhereTrainingTargets, auditEvents, bodyRegionReports, bookings, invoices, jobs, memberRequests, messages, scheduleSessions, threads } from "@/db/schema";
import { AuthzError, type Viewer } from "@/lib/authz/policy";
import { saveAfterCheck } from "@/lib/anywhere/after-check";
import { athleteCalendar } from "@/lib/anywhere/calendar";
import { DEFAULT_CALENDAR_SETTINGS, calendarSettingsOf, orgCalendarSettings, saveCalendarSettings, setWeeklyTarget, weeklyTargetFor, type RecommendationRules } from "@/lib/anywhere/calendar-settings";
import { ASSUMED_EVENT_MINUTES, PRIMER_LABEL, RECOMMENDATION_DAYS, RECOMMENDATION_FORMULA, isPrimerDay, recommendTrainingSlots, trainingRecommendations, type RecEvent, type RecInput, type RecSlot } from "@/lib/anywhere/recommend";
import { addEvent, createSeason, removeEvent } from "@/lib/anywhere/season";
import { FORMULAS } from "@/lib/science/formulas";
import { addDaysYmd, DEFAULT_TZ, fmt, localToUtc, todayLocal } from "@/lib/time";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";

/**
 * training_slot_recommendation_v1. The first half is the pure function, one rule at a time, on a
 * fixed fortnight (Monday 2026-03-02 to Sunday 2026-03-15). The second half is the loader against
 * the database, including the rule that health data never changes the output.
 */
const MON = "2026-03-02";
const day = (n: number) => addDaysYmd(MON, n);
const at = (n: number, hhmm: string) => localToUtc(day(n), hhmm, DEFAULT_TZ);
/** The other rules are tested with the primer switch off, so each one is seen on its own. The primer rule has its own block. */
const RULES: RecommendationRules = { primerLift: false, minGapHours: 3, maxDaysInARow: 6, weeklyTarget: 2, schoolDayNotBefore: null };
const PRIMER: RecommendationRules = { ...RULES, primerLift: true };

const event = (n: number, kind: RecEvent["kind"], from: string | null = "16:00", to: string | null = "17:30", title?: string): RecEvent => ({ date: day(n), kind, title: title ?? kind, startsAt: from ? at(n, from) : null, endsAt: from && to ? at(n, to) : null });
const slot = (n: number, from: string, to: string, id = `s-${n}-${from}`, openSpots = 4): RecSlot => ({ sessionId: id, title: `Session ${id}`, date: day(n), startsAt: at(n, from), endsAt: at(n, to), openSpots });
const run = (over: Partial<RecInput> = {}) => recommendTrainingSlots({ today: MON, now: at(0, "05:00"), tz: DEFAULT_TZ, rules: RULES, weeklyTarget: 2, events: [], bookings: [], slots: [], ...over });
const dates = (r: { date: string }[]) => r.map((x) => x.date);
/** The recommended days of the first week only (the second week of the fortnight picks its own). */
const week1 = (r: ReturnType<typeof run>) => r.recommendations.filter((x) => x.date <= day(6));
const why = (r: ReturnType<typeof run>, n: number) => r.ruledOut.find((x) => x.date === day(n))?.reason ?? null;
/** An evening slot on every one of the 14 days: late enough to keep 3 hours from a 4:00 to 5:30 PM practice. */
const everyEvening = () => Array.from({ length: RECOMMENDATION_DAYS }, (_, n) => slot(n, "20:45", "21:45"));

describe("training_slot_recommendation_v1: the pure rules, one at a time", () => {
  it("is registered in the formula registry and says it is schedule only", () => {
    expect(RECOMMENDATION_FORMULA).toBe("training_slot_recommendation_v1");
    expect(FORMULAS[RECOMMENDATION_FORMULA].definition).toMatch(/^Schedule only\./);
    expect(FORMULAS[RECOMMENDATION_FORMULA].definition).toMatch(/Never reads wellness, soreness, pain, injury or load data, and never books anything/);
    expect(run().formula).toBe(RECOMMENDATION_FORMULA);
  });

  it("covers 14 days and picks as many days per Monday-to-Sunday week as the weekly target still needs", () => {
    const r = run({ slots: everyEvening() });
    expect([r.from, r.to]).toEqual([day(0), day(13)]);
    expect(r.weeks).toEqual([
      { weekStart: day(0), target: 2, booked: 0, stillNeeded: 2 },
      { weekStart: day(7), target: 2, booked: 0, stillNeeded: 2 },
    ]);
    expect(r.recommendations).toHaveLength(4);
    expect(r.recommendations.map((x) => x.rank)).toEqual([1, 2, 3, 4]);
    expect(dates(r.recommendations).filter((d) => d <= day(6))).toHaveLength(2);
    expect(dates(r.recommendations).filter((d) => d >= day(7))).toHaveLength(2);
    // A target of 0 recommends nothing; a target of 3 picks three days a week.
    expect(run({ slots: everyEvening(), weeklyTarget: 0 }).recommendations).toEqual([]);
    expect(run({ slots: everyEvening(), weeklyTarget: 3 }).recommendations).toHaveLength(6);
  });

  it("no gym session on a game or tournament day, whatever is bookable", () => {
    const r = run({ events: [event(2, "game", "10:00", "11:30"), event(9, "tournament", null, null)], slots: everyEvening(), weeklyTarget: 7 });
    expect(why(r, 2)).toBe("Game day");
    expect(why(r, 9)).toBe("Tournament day");
    for (const d of [day(2), day(9)]) {
      expect(dates(r.recommendations)).not.toContain(d);
      expect(dates(r.alternatives)).not.toContain(d);
    }
  });

  it("primer lift: the day before a game outranks an otherwise equal day two days before, with the label and the reason", () => {
    // Game on Thursday. Tuesday and Wednesday are both empty and both have one session to book.
    const base = { events: [event(3, "game", "18:00", "19:30")], slots: [slot(1, "17:00", "18:00"), slot(2, "17:00", "18:00")], weeklyTarget: 1 };
    const r = run({ ...base, rules: PRIMER });
    expect(week1(r)).toHaveLength(1);
    expect(r.recommendations[0]).toMatchObject({ date: day(2), rank: 1, primer: true, reason: "Primer lift: the day before Thursday's game. Nothing else on that day." });
    expect(PRIMER_LABEL).toBe("Primer lift");
    expect(r.recommendations[0].reason.startsWith(`${PRIMER_LABEL}: `)).toBe(true);
    // The day two days before still fits, as an alternative without the label.
    expect(r.alternatives.map((a) => [a.date, a.primer, a.reason])).toEqual([[day(1), false, "Nothing else on that day, two days before Thursday's game."]]);
    // Nothing is ruled out for being the day before a game: that rule no longer exists.
    expect(JSON.stringify(r.ruledOut)).not.toMatch(/day before/i);
    // The wording names the slot. It never says the athlete is ready or cleared.
    expect(JSON.stringify(r)).not.toMatch(/ready|cleared|clearance|safe to/i);
  });

  it("primer lift: with the switch off there is no boost and no label", () => {
    const base = { events: [event(3, "game", "18:00", "19:30")], slots: [slot(1, "17:00", "18:00"), slot(2, "17:00", "18:00")], weeklyTarget: 1 };
    const off = run({ ...base, rules: RULES });
    // Equal days again, so the earlier date wins, as it did before the primer rule.
    expect(week1(off).map((x) => [x.date, x.primer])).toEqual([[day(1), false]]);
    expect(off.alternatives.map((x) => [x.date, x.primer, x.reason])).toEqual([[day(2), false, "Nothing else on that day, the day before Thursday's game."]]);
    expect(JSON.stringify(off)).not.toContain(PRIMER_LABEL);
    expect(why(off, 2)).toBeNull();
  });

  it("primer lift: a practice on the primer day does not mark it down against an empty day", () => {
    // Wednesday has a practice at 4:00 PM and a late session that keeps the gap; Tuesday is empty.
    const r = run({ rules: PRIMER, events: [event(3, "game", "18:00", "19:30"), event(2, "practice", "16:00", "17:30")], slots: [slot(1, "17:00", "18:00"), slot(2, "20:45", "21:45")], weeklyTarget: 1 });
    expect(r.recommendations[0]).toMatchObject({ date: day(2), primer: true, reason: "Primer lift: the day before Thursday's game. Same day as practice, with at least 3 hours between." });
    // The gap on the same day is still kept: a session too close to the practice is not offered, primer or not.
    const close = run({ rules: PRIMER, events: [event(3, "game", "18:00", "19:30"), event(2, "practice", "16:00", "17:30")], slots: [slot(1, "17:00", "18:00"), slot(2, "18:00", "19:00")], weeklyTarget: 1 });
    expect(week1(close).map((x) => [x.date, x.primer])).toEqual([[day(1), false]]);
  });

  it("primer lift: a session to book still comes first, and a primer day with none says when to come in", () => {
    // Only Tuesday has a session. Wednesday is the primer day with nothing to book.
    const r = run({ rules: PRIMER, events: [event(3, "game", "18:00", "19:30")], slots: [slot(1, "17:00", "18:00")], weeklyTarget: 2 });
    expect(week1(r).map((x) => [x.date, x.primer, x.sessions.length])).toEqual([
      [day(1), false, 1],
      [day(2), true, 0],
    ]);
    expect(r.recommendations[1].windows).toBe("Any time that day");
  });

  it("primer lift: no primer on a rest day or a travel day before a game, and the game day itself stays out", () => {
    const slots = everyEvening();
    for (const kind of ["rest", "travel"] as const) {
      const r = run({ rules: PRIMER, events: [event(3, "game", "18:00", "19:30"), event(2, kind, null, null)], slots, weeklyTarget: 7 });
      expect(why(r, 2)).toBe(kind === "rest" ? "Rest day" : "Travel day");
      expect([...r.recommendations, ...r.alternatives].filter((x) => x.primer)).toEqual([]);
      expect(dates([...r.recommendations, ...r.alternatives])).not.toContain(day(2));
    }
    const r = run({ rules: PRIMER, events: [event(3, "game", "18:00", "19:30")], slots, weeklyTarget: 7 });
    expect(why(r, 3)).toBe("Game day");
    expect(dates([...r.recommendations, ...r.alternatives])).not.toContain(day(3));
    // A day already booked at Teamwork is not recommended again, primer or not.
    const booked = run({ rules: PRIMER, events: [event(3, "game", "18:00", "19:30")], bookings: [{ date: day(2) }], slots, weeklyTarget: 7 });
    expect(why(booked, 2)).toBe("Already booked at Teamwork that day");
    // The days-in-a-row limit still wins over the primer.
    const busy = run({ rules: { ...PRIMER, maxDaysInARow: 2 }, events: [event(0, "practice"), event(1, "practice"), event(3, "game", "18:00", "19:30")], slots, weeklyTarget: 7 });
    expect(why(busy, 2)).toMatch(/days in a row/);
  });

  it("primer lift: games on two days in a row have one primer, the day before the first; a tournament counts from its first day", () => {
    const r = run({ rules: PRIMER, events: [event(4, "game", "18:00", "19:30"), event(5, "game", "10:00", "11:30")], slots: everyEvening(), weeklyTarget: 7 });
    expect([...r.recommendations, ...r.alternatives].filter((x) => x.primer).map((x) => x.date)).toEqual([day(3)]);
    expect(why(r, 4)).toBe("Game day");
    expect(why(r, 5)).toBe("Game day");
    const t = run({ rules: PRIMER, events: [event(5, "tournament", null, null), event(6, "tournament", null, null)], slots: everyEvening(), weeklyTarget: 1 });
    expect(t.recommendations[0]).toMatchObject({ date: day(4), primer: true, reason: "Primer lift: the day before Saturday's tournament. Nothing else on that day." });
    expect(why(t, 5)).toBe("Tournament day");
    // The pure helper the calendar uses for a booked session.
    const games = new Set([day(4), day(5)]);
    expect([day(2), day(3), day(4), day(5)].map((d) => isPrimerDay(games, d))).toEqual([false, true, false, false]);
  });

  it("primer lift: primer days come first among the days that also fit", () => {
    // Target met by bookings, so nothing is recommended; the list of days that also fit leads with the primer day.
    const r = run({ rules: PRIMER, events: [event(5, "game", "10:00", "11:30")], bookings: [{ date: day(0) }, { date: day(2) }], slots: everyEvening(), weeklyTarget: 2 });
    expect(r.recommendations.filter((x) => x.date <= day(6))).toEqual([]);
    expect(r.alternatives[0]).toMatchObject({ date: day(4), primer: true });
  });

  it("keeps the minimum gap in hours between an outside event and a gym session on the same day", () => {
    const practice = event(1, "practice", "16:00", "17:30");
    const slots = [slot(1, "12:00", "13:00", "ends-3h-before"), slot(1, "12:30", "13:30", "too-close-before"), slot(1, "18:00", "19:00", "too-close-after"), slot(1, "20:30", "21:30", "starts-3h-after")];
    const r = run({ events: [practice], slots, weeklyTarget: 1 });
    expect(r.recommendations[0].date).toBe(day(1));
    expect(r.recommendations[0].sessions.map((s) => s.sessionId)).toEqual(["ends-3h-before", "starts-3h-after"]);
    expect(r.recommendations[0].reason).toBe("Same day as practice, with at least 3 hours between.");
    // With a 1 hour gap the 12:30 session fits as well (it ends 2.5 hours before); 6:00 PM is still only 30 minutes after.
    expect(run({ events: [practice], slots, weeklyTarget: 1, rules: { ...RULES, minGapHours: 1 } }).recommendations[0].sessions.map((s) => s.sessionId)).toEqual(["ends-3h-before", "too-close-before", "starts-3h-after"]);
    // With no gap asked for, all four fit (the first three are listed).
    const none = run({ events: [practice], slots, weeklyTarget: 1, rules: { ...RULES, minGapHours: 0 } });
    expect(none.recommendations[0].sessions).toHaveLength(3);
    expect(none.recommendations[0].reason).toBe("Same day as practice.");
    // A session that overlaps the practice never fits, even with no gap asked for.
    expect(run({ events: [practice], slots: [slot(1, "16:30", "17:30", "overlap")], weeklyTarget: 1, rules: { ...RULES, minGapHours: 0 } }).recommendations[0].sessions).toEqual([]);
  });

  it(`an event with a start and no end is treated as ${ASSUMED_EVENT_MINUTES} minutes long; one with no time cannot be measured`, () => {
    const noEnd = event(1, "school_workout", "07:00", null);
    const r = run({ events: [noEnd], slots: [slot(1, "11:00", "12:00", "too-soon"), slot(1, "12:00", "13:00", "ok")], weeklyTarget: 1 });
    expect(r.recommendations[0].sessions.map((s) => s.sessionId)).toEqual(["ok"]);
    const noTime = run({ events: [event(1, "private_training", null, null)], slots: [slot(1, "11:00", "12:00", "any")], weeklyTarget: 1 });
    expect(noTime.recommendations[0]).toMatchObject({ date: day(1), reason: "Same day as private training (no time on the calendar, so check the gap yourself)." });
    expect(noTime.recommendations[0].sessions.map((s) => s.sessionId)).toEqual(["any"]);
  });

  it("no more than N days in a row with any activity", () => {
    // Practice Monday to Saturday in both weeks; both Sundays are free.
    const events = [0, 1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12].map((n) => event(n, "practice"));
    const r = run({ events, slots: everyEvening(), weeklyTarget: 1 });
    // A gym session on the first Sunday would join the two blocks into 13 days in a row.
    expect(why(r, 6)).toBe("Would make 13 days in a row with activity (the limit is 6)");
    expect(dates(r.recommendations)).not.toContain(day(6));
    // On a practice day it adds no new day: the run stays at 6, which is allowed.
    expect(r.recommendations).toHaveLength(2);
    expect(r.recommendations.every((x) => x.reason.startsWith("Same day as practice"))).toBe(true);
    // With a limit of 5 every day in the first week is ruled out.
    const strict = run({ events, slots: everyEvening(), weeklyTarget: 1, rules: { ...RULES, maxDaysInARow: 5 } });
    expect(dates(strict.recommendations).filter((d) => d <= day(6))).toEqual([]);
    expect(why(strict, 2)).toBe("Would make 6 days in a row with activity (the limit is 5)");
    // Days before today count too: five days of practice up to yesterday, then a free day today.
    const before = run({ events: [-5, -4, -3, -2, -1].map((n) => event(n, "practice")), weeklyTarget: 0, rules: { ...RULES, maxDaysInARow: 5 } });
    expect(why(before, 0)).toBe("Would make 6 days in a row with activity (the limit is 5)");
    // A gym day the formula just picked counts as activity for the next pick.
    const tight = run({ events: [], slots: everyEvening(), weeklyTarget: 7, rules: { ...RULES, maxDaysInARow: 2 } });
    const picked = new Set(dates(tight.recommendations));
    for (let n = 0; n < 12; n++) expect([n, n + 1, n + 2].every((k) => picked.has(day(k)))).toBe(false);
    // Rest and travel days break a run; they are not activity.
    const two = { ...RULES, maxDaysInARow: 2 };
    expect(why(run({ events: [event(0, "practice"), event(1, "rest", null, null), event(2, "practice")], weeklyTarget: 0, rules: two }), 3)).toBeNull();
    expect(why(run({ events: [event(0, "practice"), event(1, "practice"), event(2, "practice")], weeklyTarget: 0, rules: two }), 3)).toBe("Would make 4 days in a row with activity (the limit is 2)");
  });

  it("prefers a day with nothing else on", () => {
    const events = [event(0, "practice"), event(2, "practice"), event(4, "practice")];
    const r = run({ events, slots: everyEvening(), weeklyTarget: 1 });
    // Tuesday is the first free day with a session to book.
    expect(r.recommendations[0]).toMatchObject({ date: day(1), rank: 1, reason: "Nothing else on that day." });
    // When only practice days have something to book, a bookable day still comes before an empty one with nothing to book.
    const onlyPracticeDays = run({ events, slots: [slot(2, "20:45", "21:45")], weeklyTarget: 1 });
    expect(onlyPracticeDays.recommendations[0].date).toBe(day(2));
  });

  it("respects rest days and travel days", () => {
    const r = run({ events: [event(1, "rest", null, null), event(3, "travel", null, null)], slots: everyEvening(), weeklyTarget: 7 });
    expect(why(r, 1)).toBe("Rest day");
    expect(why(r, 3)).toBe("Travel day");
    expect(dates([...r.recommendations, ...r.alternatives])).not.toEqual(expect.arrayContaining([day(1)]));
    expect(dates([...r.recommendations, ...r.alternatives])).not.toEqual(expect.arrayContaining([day(3)]));
  });

  it("counts existing Teamwork bookings toward the weekly target and never doubles up a day", () => {
    const r = run({ bookings: [{ date: day(1) }, { date: day(8) }, { date: day(10) }], slots: everyEvening() });
    expect(r.weeks).toEqual([
      { weekStart: day(0), target: 2, booked: 1, stillNeeded: 1 },
      { weekStart: day(7), target: 2, booked: 2, stillNeeded: 0 },
    ]);
    expect(r.recommendations).toHaveLength(1);
    expect(r.recommendations[0].date <= day(6)).toBe(true);
    expect(why(r, 1)).toBe("Already booked at Teamwork that day");
    // The one pick is spread away from the booked Tuesday.
    expect(Math.abs(Number(r.recommendations[0].date.slice(8)) - Number(day(1).slice(8)))).toBeGreaterThanOrEqual(3);
  });

  it("offers only sessions that are still ahead, have room and fall inside the 14 days", () => {
    const slots = [slot(0, "04:00", "05:00", "already-started"), slot(0, "18:00", "19:00", "full", 0), slot(0, "19:00", "20:00", "open"), slot(14, "18:00", "19:00", "day-15"), slot(-1, "18:00", "19:00", "yesterday")];
    const r = run({ slots, weeklyTarget: 1 });
    const offered = [...r.recommendations, ...r.alternatives].flatMap((x) => x.sessions.map((s) => s.sessionId));
    expect(offered).toEqual(["open"]);
    // At most three sessions are listed for a day, earliest first.
    const many = run({ slots: ["09:00", "07:00", "13:00", "11:00", "15:00"].map((t) => slot(3, t, `${String(Number(t.slice(0, 2)) + 1).padStart(2, "0")}:00`)), weeklyTarget: 1 });
    expect(many.recommendations[0].sessions.map((s) => s.sessionId)).toEqual(["s-3-07:00", "s-3-09:00", "s-3-11:00"]);
  });

  it("when nothing bookable fits, it still names suitable days and the part of the day that keeps the gap", () => {
    const r = run({ events: [event(0, "practice"), event(1, "practice"), event(2, "practice"), event(3, "practice"), event(4, "practice"), event(5, "game", "10:00", "11:30"), event(6, "rest", null, null)], weeklyTarget: 1 });
    const first = r.recommendations[0];
    expect(first.sessions).toEqual([]);
    expect(first.windows).toBe("Before 1:00 PM or after 8:30 PM");
    const free = run({ weeklyTarget: 1 });
    expect(free.recommendations[0]).toMatchObject({ sessions: [], windows: "Any time that day" });
    // A late event leaves only the morning.
    const lateEveryDay = Array.from({ length: RECOMMENDATION_DAYS }, (_, n) => event(n, "practice", "19:00", "22:30"));
    expect(run({ events: lateEveryDay, weeklyTarget: 1, rules: { ...RULES, maxDaysInARow: 14 } }).recommendations[0].windows).toBe("Before 4:00 PM");
  });

  it("does not suggest a time of day outside the hours sessions run", () => {
    // Sessions in this window run between 6:00 AM and 7:30 PM (taken from the sessions themselves).
    const hours = [slot(13, "06:00", "07:00", "early"), slot(13, "18:30", "19:30", "late")];
    const every = (start: string, end: string) => Array.from({ length: RECOMMENDATION_DAYS }, (_, n) => event(n, "school_workout", start, end));
    const rules = { ...RULES, maxDaysInARow: 14 };
    // A 6:45 AM workout and a practice until 5:30 PM: "before 3:45 AM" and "after 8:30 PM" are both outside those hours.
    const boxed = run({ slots: hours, events: [...every("06:45", "07:30"), ...Array.from({ length: RECOMMENDATION_DAYS }, (_, n) => event(n, "practice", "15:45", "17:30"))], weeklyTarget: 1, rules });
    expect(boxed.recommendations[0]).toMatchObject({ sessions: [], windows: null });
    // A midday event leaves the morning, and the evening before the last session ends.
    const midday = run({ slots: hours, events: every("12:00", "13:00"), weeklyTarget: 1, rules });
    expect(midday.recommendations[0].windows).toBe("Before 9:00 AM or after 4:00 PM");
    // An early workout only: the morning part falls before the first session of the day and is left out.
    const early = run({ slots: hours, events: every("06:45", "07:30"), weeklyTarget: 1, rules });
    expect(early.recommendations[0].windows).toBe("After 10:30 AM");
  });

  it("a day with no time left to train ranks below any day that has some, even a primer day", () => {
    const hours = [slot(13, "06:00", "07:00", "early"), slot(13, "18:30", "19:30", "late")];
    const full = (n: number) => [event(n, "school_workout", "06:45", "07:30"), event(n, "practice", "15:45", "17:30")];
    // The first week is full except day 3, which has a midday event. Day 4 is a primer day (game on day 5).
    const r = run({ slots: hours, events: [...[0, 1, 2, 4, 6].flatMap(full), event(3, "practice", "12:00", "13:00"), event(5, "game", "10:00", "11:30")], weeklyTarget: 1, rules: { ...RULES, maxDaysInARow: 14 } });
    expect(r.recommendations[0]).toMatchObject({ date: day(3), windows: "Before 9:00 AM or after 4:00 PM" });
  });

  it("each recommendation has one plain reason line that names the next game", () => {
    const r = run({ events: [event(5, "game", "10:00", "11:30"), event(0, "practice"), event(2, "practice")], slots: everyEvening(), weeklyTarget: 2 });
    const byDate = new Map(r.recommendations.map((x) => [x.date, x.reason]));
    // Tuesday is the first free day; Sunday is the free day furthest from it. Thursday fits too and is offered as an alternative.
    expect([...byDate.keys()].filter((d) => d <= day(6))).toEqual([day(1), day(6)]);
    expect(byDate.get(day(1))).toBe("Nothing else on that day, four days before Saturday's game.");
    expect(r.alternatives.find((a) => a.date === day(3))!.reason).toBe("Nothing else on that day, two days before Saturday's game.");
    for (const reason of byDate.values()) {
      expect(reason.endsWith(".")).toBe(true);
      expect(reason).not.toMatch(/\n|—/);
    }
  });

  it("alternatives are other days that fit, never a picked day, and continue the ranking", () => {
    const r = run({ slots: everyEvening(), weeklyTarget: 1 });
    expect(r.recommendations).toHaveLength(2);
    expect(r.alternatives).toHaveLength(4);
    expect(r.alternatives.map((a) => a.rank)).toEqual([3, 4, 5, 6]);
    const picked = new Set(dates(r.recommendations));
    expect(r.alternatives.every((a) => !picked.has(a.date) && a.sessions.length > 0)).toBe(true);
  });

  it("is deterministic: the same input in any order gives exactly the same output, and no clock is read", () => {
    const events = [event(0, "practice"), event(2, "practice"), event(5, "game", "10:00", "11:30"), event(8, "school_workout", "06:45", "07:30"), event(9, "private_training", "14:00", "14:45"), event(12, "tournament", null, null), event(6, "rest", null, null)];
    const slots = [...everyEvening(), slot(1, "06:00", "07:00"), slot(3, "06:00", "07:00"), slot(3, "10:00", "11:30", "a"), slot(3, "10:00", "11:30", "b"), slot(8, "17:30", "18:30")];
    const bookings = [{ date: day(4) }];
    const a = run({ events, slots, bookings });
    const shuffled = <T,>(xs: T[]) => [...xs].reverse().sort((x, y) => JSON.stringify(y).length - JSON.stringify(x).length);
    const b = run({ events: shuffled(events), slots: shuffled(slots), bookings: shuffled(bookings) });
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    for (let i = 0; i < 3; i++) expect(JSON.stringify(run({ events, slots, bookings }))).toBe(JSON.stringify(a));
    // The input is not changed by the call.
    const frozen = JSON.stringify({ events, slots, bookings });
    run({ events, slots, bookings });
    expect(JSON.stringify({ events, slots, bookings })).toBe(frozen);
  });

  it("the input has no place for health data, and the source never touches a health or load table", () => {
    const keys = Object.keys({ today: MON, now: new Date(), tz: DEFAULT_TZ, rules: RULES, weeklyTarget: 2, events: [], bookings: [], slots: [] } satisfies RecInput).sort();
    expect(keys).toEqual(["bookings", "events", "now", "rules", "slots", "today", "tz", "weeklyTarget"]);
    const src = readFileSync(new URL("../src/lib/anywhere/recommend.ts", import.meta.url), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const forbidden of ["bodyRegionReports", "questionnaire", "sessionCheckins", "activitySessions", "anywhereAfterChecks", "anywhereSportLogs", "wearableObservations", "athleteLoad", "acwr", "soreness", "fatigue", "injur", "readiness", "wellness", "pain"]) {
      expect(code.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  });
});

describe("settings: sample values until an owner saves them", () => {
  it("reads defaults as unsaved samples and ignores values that are out of range", () => {
    const d = calendarSettingsOf(null);
    expect(d.saved).toBe(false);
    expect(d.rules).toEqual(DEFAULT_CALENDAR_SETTINGS.rules);
    expect(d.afterCheck).toMatchObject({ windowHours: 48, reminderOn: false, reminderEmail: false, reminderSms: false });
    expect(d.reminderTextIsSample).toBe(true);
    const odd = calendarSettingsOf({ anywhereCalendar: { rules: { dayBeforeGame: "avoid", primerLift: "whatever", minGapHours: 99, maxDaysInARow: 0, weeklyTarget: 2.5 }, afterCheck: { windowHours: -1, reminderOn: "yes" } } });
    expect(odd.saved).toBe(true);
    expect(odd.rules).toEqual(DEFAULT_CALENDAR_SETTINGS.rules);
    expect(odd.afterCheck).toMatchObject({ windowHours: 48, reminderOn: false });
  });
});

// ---------------------------------------------------------------------------
// Loader, against the database
// ---------------------------------------------------------------------------

type Ctx = Awaited<ReturnType<typeof seedOrg>>;
const TODAY = todayLocal();
const NOW = new Date();
const db = testDb();
let ctx: Ctx;
let other: Ctx;
const V: Record<string, Viewer> = {};
const count = async (table: typeof bookings | typeof invoices | typeof memberRequests | typeof jobs | typeof threads) => (await db.select({ n: sql<number>`count(*)::int` }).from(table).where(eq(table.orgId, ctx.orgId)))[0].n;
const plain = (r: unknown) => JSON.stringify(r, (_k, v) => (typeof v === "function" ? undefined : v));

describe("trainingRecommendations: the loader", () => {
  let eventId = "";
  const yesterday = addDaysYmd(TODAY, -1);

  beforeAll(async () => {
    ctx = await seedOrg(TODAY, { modules: ["scheduling", "training", "science"] });
    other = await seedOrg(TODAY, { modules: ["scheduling", "training"] });
    for (const k of ["rod", "erin", "marcus", "tess", "alex", "jordan", "chris", "sam", "casey", "maya", "dana", "kiosk"]) V[k] = await viewerFor(ctx, k);
    V.otherOwner = await viewerFor(other, "rod");
    const season = await db.transaction((tx) => createSeason(tx, V.maya, { athleteId: ctx.athletes.maya, sport: "Volleyball", teamName: "Sample Club", startsOn: addDaysYmd(TODAY, -30), endsOn: addDaysYmd(TODAY, 60) }));
    const practice = await db.transaction((tx) => addEvent(tx, V.maya, { seasonId: season.id, kind: "practice", repeat: "once", date: yesterday, startTime: "06:00", durationMinutes: 60 }));
    eventId = practice.id;
    await db.transaction((tx) => addEvent(tx, V.maya, { seasonId: season.id, kind: "game", repeat: "once", date: addDaysYmd(TODAY, 5), startTime: "10:00", durationMinutes: 90, opponent: "Sample Opponent" }));
    await db.transaction((tx) => addEvent(tx, V.maya, { seasonId: season.id, kind: "rest", repeat: "once", date: addDaysYmd(TODAY, 2) }));
  });
  afterAll(closeTestDb);

  it("whoever may see the season calendar may see recommendations; nobody else", async () => {
    for (const who of ["maya", "alex", "jordan", "marcus", "rod", "erin"]) await expect(trainingRecommendations(db, V[who], ctx.athletes.maya, NOW)).resolves.toMatchObject({ athleteId: ctx.athletes.maya });
    // Chris is not Maya's guardian, Tess does not coach her, the kiosk and another organization have no access.
    for (const who of ["chris", "tess", "kiosk", "otherOwner", "dana"]) await expect(trainingRecommendations(db, V[who], ctx.athletes.maya, NOW)).rejects.toThrow(AuthzError);
  });

  it("uses the schedule: the game day, the marked rest day and booked days are ruled out; the day before the game is a primer day", async () => {
    const r = await trainingRecommendations(db, V.alex, ctx.athletes.maya, NOW);
    expect(r).toMatchObject({ formula: RECOMMENDATION_FORMULA, from: TODAY, to: addDaysYmd(TODAY, 13), rulesSaved: false, rules: DEFAULT_CALENDAR_SETTINGS.rules, target: { sessions: 2, source: "organization" } });
    const out = new Map(r.ruledOut.map((x) => [x.date, x.reason]));
    expect(out.get(addDaysYmd(TODAY, 5))).toBe("Game day");
    // The day before the game is never ruled out for being the day before a game.
    expect(out.get(addDaysYmd(TODAY, 4)) ?? "").not.toMatch(/day before/i);
    expect(out.get(addDaysYmd(TODAY, 2))).toMatch(/^(Rest day|Already booked at Teamwork that day)$/);
    const suggested = [...r.recommendations, ...r.alternatives];
    for (const d of [2, 5]) expect(suggested.map((x) => x.date)).not.toContain(addDaysYmd(TODAY, d));
    // The sample default has the primer switch on: when that day is offered, it is offered as a primer lift.
    expect(r.rules.primerLift).toBe(true);
    for (const x of suggested) {
      expect(x.primer).toBe(x.date === addDaysYmd(TODAY, 4));
      expect(x.reason.startsWith(`${PRIMER_LABEL}: the day before`)).toBe(x.primer);
    }
    // Every offered session is a real session in this organization, ahead of now, that Maya has not booked.
    const mine = new Set((await db.select({ id: bookings.sessionId }).from(bookings).where(and(eq(bookings.orgId, ctx.orgId), eq(bookings.athleteId, ctx.athletes.maya)))).map((b) => b.id));
    for (const s of suggested.flatMap((x) => x.sessions)) {
      expect(s.startsAt.getTime()).toBeGreaterThan(NOW.getTime());
      expect(s.openSpots).toBeGreaterThan(0);
      expect(mine.has(s.sessionId)).toBe(false);
    }
    // Links go into the existing booking pages and the existing message page; nothing else.
    expect(r.bookingPath("abc")).toBe("/schedule/classes/abc");
    expect((await trainingRecommendations(db, V.marcus, ctx.athletes.maya, NOW)).bookingPath("abc")).toBe("/schedule/sessions/abc");
    expect(r.messageHref).toBe(`/messages/new?athlete=${ctx.athletes.maya}`);
  });

  it("creates nothing: no booking, charge, member request, message or job", async () => {
    const before = [await count(bookings), await count(invoices), await count(memberRequests), await count(jobs), await count(threads)];
    const audits = (await db.select({ n: sql<number>`count(*)::int` }).from(auditEvents).where(eq(auditEvents.orgId, ctx.orgId)))[0].n;
    for (const who of ["maya", "alex", "marcus"]) await trainingRecommendations(db, V[who], ctx.athletes.maya, NOW);
    await athleteCalendar(db, V.alex, ctx.athletes.maya, { from: TODAY, to: addDaysYmd(TODAY, 13) }, NOW);
    expect([await count(bookings), await count(invoices), await count(memberRequests), await count(jobs), await count(threads)]).toEqual(before);
    expect((await db.select({ n: sql<number>`count(*)::int` }).from(auditEvents).where(eq(auditEvents.orgId, ctx.orgId)))[0].n).toBe(audits);
    expect((await db.select({ n: sql<number>`count(*)::int` }).from(messages).innerJoin(threads, eq(threads.id, messages.threadId)).where(eq(threads.orgId, ctx.orgId)))[0].n).toBe(0);
  });

  it("health data does not change the output: a severe pain report, high soreness, a sharp-pain check and a heavy load week", async () => {
    const before = plain(await trainingRecommendations(db, V.alex, ctx.athletes.maya, NOW));
    const coachBefore = plain(await trainingRecommendations(db, V.marcus, ctx.athletes.maya, NOW));
    // A severe pain report on the body map.
    await db.insert(bodyRegionReports).values({ orgId: ctx.orgId, athleteId: ctx.athletes.maya, region: "knee", side: "left", view: "front", kind: "pain", severity: 9 });
    // The after-activity check for yesterday's practice: maximum effort, sharp pain, soreness 10, tiredness 5.
    const res = await db.transaction((tx) =>
      saveAfterCheck(tx, V.maya, { eventId, occurrenceDate: yesterday, participated: "yes", durationMinutes: 600, rpe: 10, hurt: "yes", spotView: "front", spotRegion: "knee", spotSide: "right", spotType: "sharp", spotLevel: "9", soreness: 10, fatigue: 5, coachNote: "Knee gave out" }, NOW),
    );
    expect(res).toMatchObject({ sharpPain: true, load: 6000 });
    // A very heavy week of logged load.
    await db.insert(activitySessions).values([1, 2, 3, 4, 5, 6].map((n) => ({ orgId: ctx.orgId, athleteId: ctx.athletes.maya, activityDate: addDaysYmd(TODAY, -n), kind: "training" as const, durationMinutes: 240, sessionRpe: 10, source: "manual" })));
    expect(plain(await trainingRecommendations(db, V.alex, ctx.athletes.maya, NOW))).toBe(before);
    expect(plain(await trainingRecommendations(db, V.marcus, ctx.athletes.maya, NOW))).toBe(coachBefore);
    // Jordan may not see health information at all and gets the very same list.
    expect(plain(await trainingRecommendations(db, V.jordan, ctx.athletes.maya, NOW))).toBe(before);
  });

  it("the calendar shows outside events, Teamwork bookings and recommendations together", async () => {
    const cal = await athleteCalendar(db, V.alex, ctx.athletes.maya, { from: addDaysYmd(TODAY, -1), to: addDaysYmd(TODAY, 13) }, NOW);
    expect(cal.days).toHaveLength(15);
    expect(cal.days.filter((d) => d.isToday).map((d) => d.date)).toEqual([TODAY]);
    const all = cal.days.flatMap((d) => d.entries.map((e) => ({ ...e, date: d.date })));
    expect(all.filter((e) => e.type === "event").map((e) => e.date)).toEqual(expect.arrayContaining([yesterday, addDaysYmd(TODAY, 2), addDaysYmd(TODAY, 5)]));
    const recDays = all.filter((e) => e.type === "recommendation").map((e) => e.date);
    expect(recDays.sort()).toEqual(cal.recommendations.recommendations.map((r) => r.date).sort());
    const booked = await db.select({ id: bookings.id }).from(bookings).where(and(eq(bookings.orgId, ctx.orgId), eq(bookings.athleteId, ctx.athletes.maya)));
    if (booked.length) expect(all.some((e) => e.type === "booking")).toBe(true);
    // Access follows the season calendar; a range longer than 62 days is cut to 62.
    await expect(athleteCalendar(db, V.chris, ctx.athletes.maya, { from: TODAY, to: addDaysYmd(TODAY, 7) }, NOW)).rejects.toThrow(AuthzError);
    expect((await athleteCalendar(db, V.alex, ctx.athletes.maya, { from: TODAY, to: addDaysYmd(TODAY, 90) }, NOW)).days).toHaveLength(62);
  });

  it("a session booked for the day before a game shows as a primer lift on the shared calendar, read from the calendar each time", async () => {
    // Any real session a few days out that Maya is not in yet (on some weekdays the sample data has
    // her booked into the first one). Book Maya into it, then put a game on the next day by hand.
    const taken = new Set((await db.select({ sessionId: bookings.sessionId }).from(bookings).where(and(eq(bookings.orgId, ctx.orgId), eq(bookings.athleteId, ctx.athletes.maya)))).map((x) => x.sessionId));
    const session = (
      await db
        .select({ id: scheduleSessions.id, startsAt: scheduleSessions.startsAt })
        .from(scheduleSessions)
        .where(and(eq(scheduleSessions.orgId, ctx.orgId), eq(scheduleSessions.status, "scheduled"), gte(scheduleSessions.startsAt, localToUtc(addDaysYmd(TODAY, 8), "00:00", DEFAULT_TZ)), lte(scheduleSessions.startsAt, localToUtc(addDaysYmd(TODAY, 11), "23:59", DEFAULT_TZ))))
        .orderBy(scheduleSessions.startsAt)
    ).find((x) => !taken.has(x.id))!;
    expect(session).toBeDefined();
    const date = fmt(session.startsAt, "yyyy-MM-dd", DEFAULT_TZ);
    const [b] = await db.insert(bookings).values({ orgId: ctx.orgId, sessionId: session.id, athleteId: ctx.athletes.maya, status: "booked" }).returning({ id: bookings.id });
    const entry = async (who: string) => {
      const cal = await athleteCalendar(db, V[who], ctx.athletes.maya, { from: date, to: date }, NOW);
      return cal.days[0].entries.find((e) => e.type === "booking" && e.sessionId === session.id) as Extract<(typeof cal.days)[number]["entries"][number], { type: "booking" }>;
    };
    // No game the next day yet: an ordinary booking.
    expect((await entry("maya")).primer).toBe(false);
    const [season] = await db.select({ id: anywhereSeasons.id }).from(anywhereSeasons).where(and(eq(anywhereSeasons.orgId, ctx.orgId), eq(anywhereSeasons.athleteId, ctx.athletes.maya)));
    const game = await db.transaction((tx) => addEvent(tx, V.maya, { seasonId: season.id, kind: "game", repeat: "once", date: addDaysYmd(date, 1), startTime: "18:00", durationMinutes: 90 }));
    // Athlete, guardian and coach all see the same label. Nothing was written to the booking.
    for (const who of ["maya", "alex", "jordan", "marcus"]) expect((await entry(who)).primer).toBe(true);
    expect(Object.keys((await db.select().from(bookings).where(eq(bookings.id, b.id)))[0]).join(",")).not.toMatch(/primer/i);
    // The day is booked, so it is not recommended again.
    const r = await trainingRecommendations(db, V.maya, ctx.athletes.maya, NOW);
    expect(r.ruledOut.find((x) => x.date === date)?.reason).toBe("Already booked at Teamwork that day");
    // A waitlist place is not a booked primer, and the label goes when the game goes.
    await db.update(bookings).set({ status: "waitlisted" }).where(eq(bookings.id, b.id));
    expect((await entry("maya")).primer).toBe(false);
    await db.update(bookings).set({ status: "booked" }).where(eq(bookings.id, b.id));
    await db.transaction((tx) => removeEvent(tx, V.maya, game.id));
    expect((await entry("maya")).primer).toBe(false);
    await db.delete(bookings).where(eq(bookings.id, b.id));
  });

  it("a coach with training.manage sets a per-athlete weekly target; it is audited and used", async () => {
    // Parents, athletes and operations cannot; Tess does not coach Maya; another organization cannot.
    for (const who of ["alex", "maya", "erin", "tess", "otherOwner", "kiosk"]) await expect(db.transaction((tx) => setWeeklyTarget(tx, V[who], { athleteId: ctx.athletes.maya, weeklySessions: 3 }))).rejects.toThrow(AuthzError);
    await expect(db.transaction((tx) => setWeeklyTarget(tx, V.marcus, { athleteId: ctx.athletes.maya, weeklySessions: 15 }))).rejects.toThrow();
    expect(await db.transaction((tx) => setWeeklyTarget(tx, V.marcus, { athleteId: ctx.athletes.maya, weeklySessions: 1 }))).toEqual({ sessions: 1, source: "coach" });
    expect(await db.transaction((tx) => setWeeklyTarget(tx, V.marcus, { athleteId: ctx.athletes.maya, weeklySessions: "3" }))).toEqual({ sessions: 3, source: "coach" });
    const rows = await db.select().from(anywhereTrainingTargets).where(eq(anywhereTrainingTargets.athleteId, ctx.athletes.maya));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ orgId: ctx.orgId, weeklySessions: 3, setBy: V.marcus.userId });
    const r = await trainingRecommendations(db, V.alex, ctx.athletes.maya, NOW);
    expect(r.target).toEqual({ sessions: 3, source: "coach" });
    expect(r.weeks.every((w) => w.target === 3)).toBe(true);
    const log = await db.select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.entityId, ctx.athletes.maya), eq(auditEvents.action, "anywhere.weekly_target.set")));
    expect(log.map((a) => a.summary).sort()).toEqual(["Weekly gym-session target set to 1", "Weekly gym-session target set to 3"]);
    expect(log.find((a) => a.summary?.endsWith("3"))!.before).toEqual({ weeklySessions: 1 });
    // Zero is a real target (no gym sessions this block), not "unset".
    await db.transaction((tx) => setWeeklyTarget(tx, V.marcus, { athleteId: ctx.athletes.maya, weeklySessions: 0 }));
    expect((await trainingRecommendations(db, V.alex, ctx.athletes.maya, NOW)).recommendations).toEqual([]);
    // Clearing it goes back to the organization default, and that is audited too.
    expect(await db.transaction((tx) => setWeeklyTarget(tx, V.marcus, { athleteId: ctx.athletes.maya, weeklySessions: "" }))).toBeNull();
    expect(await weeklyTargetFor(db, ctx.orgId, ctx.athletes.maya, DEFAULT_CALENDAR_SETTINGS.rules)).toEqual({ sessions: 2, source: "organization" });
    expect(await db.select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.action, "anywhere.weekly_target.clear")))).toHaveLength(1);
  });

  it("an owner saves the rules; until then they are labelled as samples, and saving is audited", async () => {
    const good = { primerLift: "on", minGapHours: "2", maxDaysInARow: "5", weeklyTarget: "1", windowHours: "24", reminderOn: "", reminderEmail: "", reminderSms: "", reminderSubject: "How did it go?", reminderBody: "Tell us how {activities} went: {link}" };
    for (const who of ["erin", "marcus", "alex", "maya"]) await expect(db.transaction((tx) => saveCalendarSettings(tx, V[who], good))).rejects.toThrow(AuthzError);
    expect((await orgCalendarSettings(db, ctx.orgId)).settings.saved).toBe(false);
    await expect(db.transaction((tx) => saveCalendarSettings(tx, V.rod, { ...good, minGapHours: "40" }))).rejects.toThrow();
    await expect(db.transaction((tx) => saveCalendarSettings(tx, V.rod, { ...good, reminderBody: "No way to open it" }))).rejects.toThrow();
    const saved = await db.transaction((tx) => saveCalendarSettings(tx, V.rod, good));
    expect(saved).toMatchObject({ saved: true, reminderTextIsSample: false, rules: { primerLift: true, minGapHours: 2, maxDaysInARow: 5, weeklyTarget: 1 }, afterCheck: { windowHours: 24, reminderOn: false } });
    const r = await trainingRecommendations(db, V.alex, ctx.athletes.maya, NOW);
    expect(r).toMatchObject({ rulesSaved: true, rules: saved.rules, target: { sessions: 1, source: "organization" } });
    expect(r.ruledOut.find((x) => x.date === addDaysYmd(TODAY, 4))?.reason ?? "").not.toMatch(/day before/i);
    // The owner turns the primer switch off: the label goes everywhere, and nothing else changes shape.
    const off = await db.transaction((tx) => saveCalendarSettings(tx, V.rod, { ...good, primerLift: "" }));
    expect(off.rules.primerLift).toBe(false);
    const without = await trainingRecommendations(db, V.alex, ctx.athletes.maya, NOW);
    expect([...without.recommendations, ...without.alternatives].filter((x) => x.primer)).toEqual([]);
    expect(plain(without)).not.toContain(PRIMER_LABEL);
    const cal = await athleteCalendar(db, V.alex, ctx.athletes.maya, { from: TODAY, to: addDaysYmd(TODAY, 13) }, NOW);
    expect(cal.days.flatMap((d) => d.entries).filter((e) => e.type === "booking" && e.primer)).toEqual([]);
    await db.transaction((tx) => saveCalendarSettings(tx, V.rod, good));
    const [a] = await db.select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.action, "org.anywhere_calendar_settings_update")));
    expect(a).toMatchObject({ entityId: ctx.orgId, summary: "Training calendar settings saved" });
    // The other organization still has the sample values.
    expect((await orgCalendarSettings(db, other.orgId)).settings).toMatchObject({ saved: false, rules: DEFAULT_CALENDAR_SETTINGS.rules });
  });
});
