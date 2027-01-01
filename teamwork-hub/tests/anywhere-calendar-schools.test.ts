import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, like } from "drizzle-orm";
import { athleteSchoolCalendars, athleteSchoolPeriods, auditEvents, jobs, schoolCalendarPeriods, schoolCalendars, threads } from "@/db/schema";
import { UserError } from "@/lib/actions";
import { athleteActivity, workloadBoard } from "@/lib/anywhere/activity-record";
import { athleteCalendar } from "@/lib/anywhere/calendar";
import type { CalendarFetcher, CalendarFetchResult } from "@/lib/anywhere/calendar-fetch";
import { calendarLinkKey } from "@/lib/anywhere/calendar-links";
import { calendarSettingsOf, saveCalendarSettings, SAMPLE_REMINDER_BODY, SAMPLE_REMINDER_SUBJECT, type RecommendationRules } from "@/lib/anywhere/calendar-settings";
import { parseIcs } from "@/lib/anywhere/ics";
import { recommendTrainingSlots, trainingRecommendations, type RecEvent, type RecInput, type RecSlot } from "@/lib/anywhere/recommend";
import {
  addOwnSchoolPeriod,
  addSchoolPeriod,
  archiveSchoolCalendar,
  athleteSchools,
  confirmSchoolPeriods,
  createSchoolCalendar,
  dismissSchoolPeriods,
  familyTypedSchools,
  feedCandidates,
  linkAthleteSchool,
  promoteTypedSchool,
  refreshSchoolFeed,
  refreshSchoolFeedNow,
  removeOwnSchoolPeriod,
  removeSchoolFeed,
  removeSchoolPeriod,
  runSchoolFeedRefresh,
  schoolCalendarsAdmin,
  schoolDaysFor,
  schoolDaysOff,
  schoolSpanText,
  setSchoolFeed,
  suggestSchoolPeriodType,
  unlinkAthleteSchool,
  upcomingSchoolBreaks,
  updateSchoolCalendar,
  updateSchoolPeriod,
  weekSchoolTag,
  type SchoolSpan,
} from "@/lib/anywhere/school-calendars";
import { addEvent, createSeason } from "@/lib/anywhere/season";
import { AuthzError, type Viewer } from "@/lib/authz/policy";
import { scheduledJobHandlers, summarizeResult } from "@/lib/scheduled/jobs";
import { addDaysYmd, DEFAULT_TZ, fmt, isoWeekday, localToUtc, startOfWeekYmd, todayLocal } from "@/lib/time";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";

/**
 * School calendars. Every school here is invented ("Sample County Schools", "Sample College") and
 * every date is relative to today. The network is never used: feeds are text built in this file,
 * served by a fake fetcher.
 */
type Ctx = Awaited<ReturnType<typeof seedOrg>>;
const TODAY = todayLocal();
const NOW = new Date();
const KEY = calendarLinkKey(randomBytes(32).toString("base64"))!;
const db = testDb();
let ctx: Ctx;
let other: Ctx;
const V: Record<string, Viewer> = {};
const D = (n: number) => addDaysYmd(TODAY, n);
const compact = (ymd: string) => ymd.replaceAll("-", "");
/** An all-day event. `last` is the last day off; iCalendar's DTEND is the day after it. */
const allDay = (uid: string, summary: string, first: string, last = first) => ["BEGIN:VEVENT", `UID:${uid}`, `SUMMARY:${summary}`, `DTSTART;VALUE=DATE:${compact(first)}`, `DTEND;VALUE=DATE:${compact(addDaysYmd(last, 1))}`, "END:VEVENT"].join("\r\n");
const timed = (uid: string, summary: string, date: string) => ["BEGIN:VEVENT", `UID:${uid}`, `SUMMARY:${summary}`, `DTSTART:${compact(date)}T180000`, `DTEND:${compact(date)}T193000`, "END:VEVENT"].join("\r\n");
const cal = (...events: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Synthetic school calendar//EN", ...events, "END:VCALENDAR"].join("\r\n");

function server(feeds: Record<string, string | CalendarFetchResult>) {
  const calls: string[] = [];
  const fetcher: CalendarFetcher = async (url) => {
    calls.push(url);
    const f = feeds[url];
    if (f === undefined) return { ok: false, reason: "http_status", status: 404, requests: 1 };
    return typeof f === "string" ? { ok: true, text: f, requests: 1 } : f;
  };
  return { fetcher, calls, feeds };
}

const FEED_URL = "https://calendar.example/schools/sample-county/calendar.ics?key=feed-SECRET-7c2d";
const periods = (calendarId: string) => db.select().from(schoolCalendarPeriods).where(eq(schoolCalendarPeriods.schoolCalendarId, calendarId)).orderBy(schoolCalendarPeriods.startDate, schoolCalendarPeriods.label);
const audits = (action: string) => db.select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), like(auditEvents.action, action)));
const newCalendar = (name: string, kind: "k12" | "college" | "other" = "k12", who = "erin") => db.transaction((t) => createSchoolCalendar(t, V[who], { name, kind, schoolYear: "Sample year" }));
const addPeriod = (calendarId: string, label: string, from: number, to = from, type: "break" | "no_school" | "early_release" | "other" = "break") =>
  db.transaction((t) => addSchoolPeriod(t, V.erin, { calendarId, label, type, startDate: D(from), endDate: D(to) }));
const link = (who: string, athleteKey: string, calendarId: string) => db.transaction((t) => linkAthleteSchool(t, V[who], { athleteId: ctx.athletes[athleteKey], calendarId }));
const dayOf = async (who: string, athleteKey: string, date: string) => (await athleteCalendar(db, V[who], ctx.athletes[athleteKey], { from: date, to: date }, NOW)).days[0];

let county = "";
let college = "";

beforeAll(async () => {
  ctx = await seedOrg(TODAY, { modules: ["scheduling", "training", "science"] });
  other = await seedOrg(TODAY, { modules: ["training"] });
  for (const k of ["rod", "erin", "marcus", "tess", "alex", "jordan", "chris", "sam", "casey", "maya", "dana", "kiosk"]) V[k] = await viewerFor(ctx, k);
  V.otherOwner = await viewerFor(other, "rod");
  V.otherErin = await viewerFor(other, "erin");
});
afterAll(closeTestDb);

describe("pure helpers", () => {
  it("suggests a kind only for titles that look like days off; an e-learning day is a school day", () => {
    expect(suggestSchoolPeriodType("Fall Break")).toBe("break");
    expect(suggestSchoolPeriodType("Winter Recess")).toBe("break");
    expect(suggestSchoolPeriodType("No School - Teacher Work Day")).toBe("no_school");
    expect(suggestSchoolPeriodType("Schools closed")).toBe("no_school");
    expect(suggestSchoolPeriodType("Holiday")).toBe("no_school");
    expect(suggestSchoolPeriodType("Early Release")).toBe("early_release");
    expect(suggestSchoolPeriodType("Half-day for students")).toBe("early_release");
    for (const t of ["eLearning Day", "E-Learning Day (no school building)", "Board of Education meeting", "Winter concert", "Picture day", "Breakfast with the principal", "", null]) expect(suggestSchoolPeriodType(t)).toBeNull();
  });

  it("the banner is always words: who, what, and that school is out", () => {
    expect(schoolSpanText({ label: "Fall break", type: "break", school: "Sample County Schools" })).toBe("No school: Fall break (Sample County Schools)");
    expect(schoolSpanText({ label: "No school", type: "no_school", school: "Sample College" })).toBe("No school (Sample College)");
    expect(schoolSpanText({ label: "Conferences", type: "early_release", school: "Sample County Schools" })).toBe("Early release: Conferences (Sample County Schools)");
    expect(schoolSpanText({ label: "Finals week", type: "other", school: "Sample College" })).toBe("Finals week (Sample College)");
  });

  it("days off and the week tag count break and no-school days only, Monday to Friday", () => {
    const mon = startOfWeekYmd(D(14));
    const span = (label: string, type: SchoolSpan["type"], from: number, to: number): SchoolSpan => ({ key: label, label, type, school: "Sample County Schools", startDate: addDaysYmd(mon, from), endDate: addDaysYmd(mon, to), shared: true });
    const spans = [span("Fall break", "break", 2, 8), span("Conferences", "early_release", 0, 0), span("Finals", "other", 1, 1)];
    expect(schoolDaysOff(spans, mon, addDaysYmd(mon, 6)).map((d) => d.date)).toEqual([2, 3, 4, 5, 6].map((n) => addDaysYmd(mon, n)));
    // Wednesday, Thursday and Friday: the weekend is not counted.
    expect(weekSchoolTag(spans, mon)).toBe("No school: Fall break (3 days)");
    expect(weekSchoolTag(spans, addDaysYmd(mon, 7))).toBe("No school: Fall break (2 days)");
    expect(weekSchoolTag(spans, addDaysYmd(mon, 14))).toBeNull();
    expect(weekSchoolTag([span("Conferences", "early_release", 0, 0)], mon)).toBeNull();
  });

  it("the bounded parser keeps the last day of a multi-day all-day event, and only all-day events become candidates", () => {
    const parsed = parseIcs(cal(allDay("b1", "Fall Break", D(10), D(14)), allDay("d1", "No School", D(20)), timed("t1", "Board meeting", D(12)), allDay("c1", "Winter concert", D(30))), { seasonStart: D(-30), seasonEnd: D(400) });
    const c = feedCandidates(parsed.events);
    expect(c.map((x) => [x.uid, x.startDate, x.endDate, x.type, x.suggested])).toEqual([
      ["b1", D(10), D(14), "break", true],
      ["d1", D(20), D(20), "no_school", true],
      ["c1", D(30), D(30), "other", false],
    ]);
    // A span longer than the cap is read as its first day only, never as months of days off.
    const long = parseIcs(cal(allDay("x", "Sabbatical break", D(1), D(300))), { seasonStart: D(-30), seasonEnd: D(400) });
    expect(feedCandidates(long.events)[0]).toMatchObject({ startDate: D(1), endDate: D(1) });
  });
});

describe("shared calendars: typed in by staff", () => {
  it("only staff with schedule.manage can add, change or read the settings list", async () => {
    for (const who of ["marcus", "tess", "alex", "chris", "maya", "dana", "kiosk"]) {
      await expect(newCalendar("Sample County Schools", "k12", who)).rejects.toThrow(AuthzError);
      await expect(db.transaction((t) => schoolCalendarsAdmin(t, V[who]))).rejects.toThrow(AuthzError);
    }
    expect(await db.select().from(schoolCalendars).where(eq(schoolCalendars.orgId, ctx.orgId))).toEqual([]);
  });

  it("create, edit, and a second calendar with the same name and year is refused", async () => {
    county = (await newCalendar("Sample County Schools", "k12", "erin")).id;
    college = (await newCalendar("Sample College", "college", "rod")).id;
    await expect(newCalendar("sample county schools")).rejects.toThrow(UserError);
    const edited = await db.transaction((t) => updateSchoolCalendar(t, V.rod, { calendarId: county, name: "Sample County Schools", kind: "k12", schoolYear: "Sample year", sourcePageUrl: "https://schools.example/calendar" }));
    expect(edited.sourcePageUrl).toBe("https://schools.example/calendar");
    await expect(db.transaction((t) => updateSchoolCalendar(t, V.rod, { calendarId: county, name: "Sample County Schools", kind: "k12", schoolYear: "Sample year", sourcePageUrl: "http://schools.example/calendar" }))).rejects.toThrow();
    expect((await audits("anywhere.school_calendar.create")).length).toBe(2);
    expect((await audits("anywhere.school_calendar.update")).length).toBe(1);
    // Another organization cannot touch it, even with its id.
    await expect(db.transaction((t) => updateSchoolCalendar(t, V.otherOwner, { calendarId: county, name: "Taken", kind: "k12", schoolYear: "x" }))).rejects.toThrow(AuthzError);
    await expect(db.transaction((t) => addSchoolPeriod(t, V.otherOwner, { calendarId: county, label: "Break", type: "break", startDate: D(1), endDate: D(2) }))).rejects.toThrow(AuthzError);
  });

  it("a typed period is confirmed by the person who typed it, and add, change and remove are audited", async () => {
    const p = await addPeriod(county, "Fall break", 5, 9);
    expect(p).toMatchObject({ origin: "manual", feedUid: null, confirmedBy: V.erin.userId, startDate: D(5), endDate: D(9), type: "break" });
    expect(p.confirmedAt).toBeInstanceOf(Date);
    const changed = await db.transaction((t) => updateSchoolPeriod(t, V.rod, { periodId: p.id, label: "Fall break", type: "break", startDate: D(5), endDate: D(11) }));
    expect(changed.endDate).toBe(D(11));
    const gone = await addPeriod(county, "Typed by mistake", 40);
    await db.transaction((t) => removeSchoolPeriod(t, V.erin, gone.id));
    expect((await periods(county)).map((x) => x.label)).toEqual(["Fall break"]);
    const log = await audits("anywhere.school_period.%");
    expect(log.map((a) => a.action).sort()).toEqual(["anywhere.school_period.add", "anywhere.school_period.add", "anywhere.school_period.remove", "anywhere.school_period.update"]);
    expect(log.find((a) => a.action === "anywhere.school_period.update")?.before).toMatchObject({ endDate: D(9) });
    expect(log.every((a) => a.actorUserId === V.erin.userId || a.actorUserId === V.rod.userId)).toBe(true);
  });

  it("bad input is refused: dates the wrong way round, too long, or a kind that does not exist", async () => {
    await expect(db.transaction((t) => addSchoolPeriod(t, V.erin, { calendarId: county, label: "Backwards", type: "break", startDate: D(9), endDate: D(5) }))).rejects.toThrow(UserError);
    await expect(db.transaction((t) => addSchoolPeriod(t, V.erin, { calendarId: county, label: "Too long", type: "break", startDate: D(1), endDate: D(200) }))).rejects.toThrow(UserError);
    await expect(db.transaction((t) => addSchoolPeriod(t, V.erin, { calendarId: county, label: "Odd", type: "holiday", startDate: D(1), endDate: D(1) }))).rejects.toThrow();
    // The database refuses the same things if code ever skips the checks.
    const row = { orgId: ctx.orgId, schoolCalendarId: county, label: "x", startDate: D(3), endDate: D(1), type: "break" as const, origin: "manual" as const, confirmedBy: V.erin.userId, confirmedAt: NOW };
    await expect(db.insert(schoolCalendarPeriods).values(row)).rejects.toThrow();
    // A typed row with nobody behind it, and a feed row with no feed event behind it.
    await expect(db.insert(schoolCalendarPeriods).values({ ...row, endDate: D(3), confirmedBy: null, confirmedAt: null })).rejects.toThrow();
    await expect(db.insert(schoolCalendarPeriods).values({ ...row, endDate: D(3), origin: "feed" as const })).rejects.toThrow();
    await expect(db.insert(schoolCalendars).values({ orgId: ctx.orgId, name: "Bad kind", kind: "nursery" as never, schoolYear: "x" })).rejects.toThrow();
  });
});

describe("an athlete's schools", () => {
  it("who may pick: whoever may edit the season; an unrelated guardian and another organization are refused", async () => {
    // Chris is Ava's parent, not Maya's. Casey cannot book for Leo. Jordan can for Maya.
    for (const who of ["chris", "kiosk", "otherOwner"]) await expect(link(who, "maya", county)).rejects.toThrow(AuthzError);
    await expect(link("casey", "leo", county)).rejects.toThrow(AuthzError);
    expect(await db.select().from(athleteSchoolCalendars).where(eq(athleteSchoolCalendars.orgId, ctx.orgId))).toEqual([]);
    await link("alex", "maya", county);
    await link("alex", "maya", county); // twice is the same link
    await link("dana", "dana", college);
    await link("tess", "ava", county);
    expect((await db.select().from(athleteSchoolCalendars).where(eq(athleteSchoolCalendars.orgId, ctx.orgId))).length).toBe(3);
    expect((await audits("anywhere.athlete_school.link")).length).toBe(3);
  });

  it("a school from another organization cannot be picked, and an id is never trusted", async () => {
    const theirs = await db.transaction((t) => createSchoolCalendar(t, V.otherOwner, { name: "Sample Township Schools", kind: "k12", schoolYear: "Sample year" }));
    await expect(link("alex", "eli", theirs.id)).rejects.toThrow(UserError);
    await expect(db.transaction((t) => linkAthleteSchool(t, V.otherOwner, { athleteId: ctx.athletes.eli, calendarId: theirs.id }))).rejects.toThrow(AuthzError);
    expect(await db.select().from(athleteSchoolCalendars).where(eq(athleteSchoolCalendars.athleteId, ctx.athletes.eli))).toEqual([]);
    // The other organization's list never shows this organization's schools.
    expect((await db.transaction((t) => schoolCalendarsAdmin(t, V.otherOwner))).map((c) => c.name)).toEqual(["Sample Township Schools"]);
  });

  it("the pick list shows what is linked and what could be added; a read-only viewer gets no list", async () => {
    const mine = await athleteSchools(db, V.alex, ctx.athletes.maya, TODAY);
    expect(mine.linked.map((s) => s.name)).toEqual(["Sample County Schools"]);
    expect(mine.available.map((s) => s.name)).toEqual(["Sample College"]);
    expect(mine.canEdit).toBe(true);
    // Casey can see Leo's season but cannot edit it.
    const readOnly = await athleteSchools(db, V.casey, ctx.athletes.leo, TODAY);
    expect(readOnly).toMatchObject({ canEdit: false, available: [] });
    await expect(athleteSchools(db, V.chris, ctx.athletes.maya, TODAY)).rejects.toThrow(AuthzError);
  });

  it("the banner shows for a linked athlete only, across the whole range, and not past it", async () => {
    for (const n of [5, 8, 11]) expect((await dayOf("alex", "maya", D(n))).school.map((x) => x.text)).toEqual(["No school: Fall break (Sample County Schools)"]);
    expect((await dayOf("alex", "maya", D(4))).school).toEqual([]);
    expect((await dayOf("alex", "maya", D(12))).school).toEqual([]);
    // Maya herself, the other guardian and her coach see the same banner.
    for (const who of ["maya", "jordan", "marcus"]) expect((await dayOf(who, "maya", D(6))).school.map((x) => x.text)).toEqual(["No school: Fall break (Sample County Schools)"]);
    // Eli has no school linked. Dana is at the college, which has no days off yet.
    expect((await dayOf("alex", "eli", D(6))).school).toEqual([]);
    expect((await dayOf("dana", "dana", D(6))).school).toEqual([]);
  });

  it("a school day off is not an activity, not a rest day, and writes nothing else", async () => {
    const d = await dayOf("alex", "maya", D(6));
    expect(d.entries.filter((e) => e.type === "event")).toEqual([]);
    expect(await db.select().from(jobs).where(and(eq(jobs.orgId, ctx.orgId), like(jobs.type, "messaging.%")))).toEqual([]);
    expect(await db.select().from(threads).where(eq(threads.orgId, ctx.orgId))).toEqual([]);
  });

  it("more than one school: each shows its own days off; unlinking takes them away", async () => {
    await addPeriod(college, "Semester break", 6, 20);
    await link("alex", "maya", college);
    expect((await dayOf("alex", "maya", D(7))).school.map((x) => x.text).sort()).toEqual(["No school: Fall break (Sample County Schools)", "No school: Semester break (Sample College)"]);
    await db.transaction((t) => unlinkAthleteSchool(t, V.jordan, { athleteId: ctx.athletes.maya, calendarId: college }));
    expect((await dayOf("alex", "maya", D(7))).school.map((x) => x.text)).toEqual(["No school: Fall break (Sample County Schools)"]);
    expect((await audits("anywhere.athlete_school.unlink")).length).toBe(1);
    await expect(db.transaction((t) => unlinkAthleteSchool(t, V.chris, { athleteId: ctx.athletes.maya, calendarId: county }))).rejects.toThrow(AuthzError);
  });

  it("an archived calendar is off every calendar and off the pick list; bringing it back restores it", async () => {
    await db.transaction((t) => archiveSchoolCalendar(t, V.erin, county, true));
    expect((await dayOf("alex", "maya", D(6))).school).toEqual([]);
    expect((await athleteSchools(db, V.alex, ctx.athletes.eli, TODAY)).available.map((s) => s.name)).toEqual(["Sample College"]);
    await expect(link("alex", "eli", county)).rejects.toThrow(UserError);
    await db.transaction((t) => archiveSchoolCalendar(t, V.erin, county, false));
    expect((await dayOf("alex", "maya", D(6))).school.length).toBe(1);
    await expect(db.transaction((t) => archiveSchoolCalendar(t, V.marcus, county, true))).rejects.toThrow(AuthzError);
  });
});

describe("my school isn't listed: ranges typed for one athlete", () => {
  let own = "";
  it("shows on that athlete's calendar only, and only someone who may edit the season can type one", async () => {
    const raw = { athleteId: ctx.athletes.eli, schoolName: "Sample Home School Co-op", label: "Spring break", type: "break", startDate: D(3), endDate: D(4) };
    for (const who of ["chris", "kiosk", "otherOwner", "maya"]) await expect(db.transaction((t) => addOwnSchoolPeriod(t, V[who], raw))).rejects.toThrow(AuthzError);
    own = (await db.transaction((t) => addOwnSchoolPeriod(t, V.alex, raw))).id;
    expect((await dayOf("alex", "eli", D(3))).school.map((x) => x.text)).toEqual(["No school: Spring break (Sample Home School Co-op)"]);
    // Not on anyone else's calendar: his sister, another family's child, an adult athlete.
    for (const [who, athlete] of [["alex", "maya"], ["chris", "ava"], ["dana", "dana"]] as const) expect((await dayOf(who, athlete, D(3))).school.map((x) => x.school)).not.toContain("Sample Home School Co-op");
    expect((await athleteSchools(db, V.alex, ctx.athletes.maya, TODAY)).own).toEqual([]);
    expect((await athleteSchools(db, V.jordan, ctx.athletes.eli, TODAY)).own.map((p) => p.label)).toEqual(["Spring break"]);
  });

  it("staff see the school's name and counts, never who typed it, and can turn it into a shared calendar", async () => {
    await db.transaction((t) => addOwnSchoolPeriod(t, V.chris, { athleteId: ctx.athletes.ava, schoolName: "sample home school co-op ", label: "Spring break", type: "break", startDate: D(3), endDate: D(4) }));
    await expect(db.transaction((t) => familyTypedSchools(t, V.marcus))).rejects.toThrow(AuthzError);
    expect(await db.transaction((t) => familyTypedSchools(t, V.erin))).toEqual([{ name: expect.stringMatching(/sample home school co-op/i), athletes: 2, entries: 2 }]);
    const r = await db.transaction((t) => promoteTypedSchool(t, V.erin, { typedName: "Sample Home School Co-op", kind: "other", schoolYear: "Sample year" }));
    // Two athletes typed the same range: one shared period, confirmed by the staff member.
    expect(r).toMatchObject({ periods: 1, athletes: 2 });
    expect(await periods(r.calendar.id)).toMatchObject([{ label: "Spring break", origin: "manual", confirmedBy: V.erin.userId }]);
    expect(await db.select().from(athleteSchoolPeriods).where(eq(athleteSchoolPeriods.orgId, ctx.orgId))).toEqual([]);
    // Still on both calendars, once each, now from the shared calendar.
    for (const [who, athlete] of [["alex", "eli"], ["chris", "ava"]] as const) expect((await dayOf(who, athlete, D(3))).school.length).toBe(1);
    expect(await db.transaction((t) => familyTypedSchools(t, V.erin))).toEqual([]);
    expect((await audits("anywhere.school_calendar.promote")).length).toBe(1);
  });

  it("remove: only by someone who may edit that athlete's season", async () => {
    const p = await db.transaction((t) => addOwnSchoolPeriod(t, V.alex, { athleteId: ctx.athletes.eli, schoolName: "Sample Tutor", label: "Day off", type: "no_school", startDate: D(30), endDate: D(30) }));
    await expect(db.transaction((t) => removeOwnSchoolPeriod(t, V.chris, p.id))).rejects.toThrow(AuthzError);
    await expect(db.transaction((t) => removeOwnSchoolPeriod(t, V.otherOwner, p.id))).rejects.toThrow(AuthzError);
    await db.transaction((t) => removeOwnSchoolPeriod(t, V.jordan, p.id));
    expect((await dayOf("alex", "eli", D(30))).school).toEqual([]);
    expect(own).not.toBe("");
  });
});

describe("a school's calendar feed", () => {
  const feed = (...extra: string[]) => cal(allDay("f-thanks", "Thanksgiving Break", D(20), D(22)), allDay("f-pd", "No School: Teacher Work Day", D(33)), allDay("f-el", "eLearning Day", D(35)), allDay("f-concert", "Winter Concert", D(36)), timed("f-board", "Board meeting", D(21)), ...extra);
  const s = server({ [FEED_URL]: feed() });
  const deps = { fetcher: s.fetcher, key: KEY, now: NOW };

  it("a bad address is refused before anything is fetched, and without a key nothing is stored", async () => {
    for (const url of ["http://calendar.example/x.ics", "https://127.0.0.1/x.ics", "https://localhost/x.ics", "https://user:pw@calendar.example/x.ics", "https://10.0.0.8/x.ics"]) await expect(setSchoolFeed(db, V.erin, { calendarId: county, url }, deps)).rejects.toThrow(UserError);
    await expect(setSchoolFeed(db, V.erin, { calendarId: county, url: FEED_URL }, { ...deps, key: null })).rejects.toThrow(/not set up/);
    await expect(setSchoolFeed(db, V.marcus, { calendarId: county, url: FEED_URL }, deps)).rejects.toThrow(AuthzError);
    await expect(setSchoolFeed(db, V.otherOwner, { calendarId: county, url: FEED_URL }, deps)).rejects.toThrow(AuthzError);
    expect(s.calls).toEqual([]);
    const [c] = await db.select().from(schoolCalendars).where(eq(schoolCalendars.id, county));
    expect([c.feedUrlEnc, c.feedHost, c.feedTail]).toEqual([null, null, null]);
  });

  it("a feed that cannot be read stores nothing and says why in plain words", async () => {
    const bad = server({ [FEED_URL]: "<html>Sign in</html>" });
    await expect(setSchoolFeed(db, V.erin, { calendarId: county, url: FEED_URL }, { ...deps, fetcher: bad.fetcher })).rejects.toThrow(/did not return a calendar/);
    const [c] = await db.select().from(schoolCalendars).where(eq(schoolCalendars.id, county));
    expect(c.feedUrlEnc).toBeNull();
  });

  it("reading the feed publishes nothing: every all-day event waits, look-alikes in the review list", async () => {
    const r = await setSchoolFeed(db, V.erin, { calendarId: county, url: FEED_URL }, deps);
    expect(r).toMatchObject({ allDay: 4, added: 4, toReview: 2 });
    expect(s.calls).toEqual([FEED_URL]);
    const [admin] = (await db.transaction((t) => schoolCalendarsAdmin(t, V.erin))).filter((c) => c.id === county);
    expect(admin.review.map((p) => [p.label, p.type])).toEqual([
      ["Thanksgiving Break", "break"],
      ["No School: Teacher Work Day", "no_school"],
    ]);
    // The e-learning day and the concert are not suggested; the evening board meeting is not an all-day event at all.
    expect(admin.others.map((p) => p.label)).toEqual(["eLearning Day", "Winter Concert"]);
    expect(admin.periods.map((p) => p.label)).toEqual(["Fall break"]);
    // Nobody outside the settings screen sees any of it yet.
    expect((await dayOf("alex", "maya", D(21))).school).toEqual([]);
    expect((await upcomingSchoolBreaks(db, V.marcus, NOW)).rows.map((x) => x.label)).not.toContain("Thanksgiving Break");
  });

  it("the address is stored encrypted and shown as host and last four characters only", async () => {
    const [c] = await db.select().from(schoolCalendars).where(eq(schoolCalendars.id, county));
    expect(c.feedHost).toBe("calendar.example");
    expect(c.feedTail).toBe("7c2d");
    expect(c.feedUrlEnc).not.toContain("SECRET");
    expect(JSON.stringify(c)).not.toContain("feed-SECRET");
    const [admin] = (await db.transaction((t) => schoolCalendarsAdmin(t, V.rod))).filter((x) => x.id === county);
    expect(JSON.stringify(admin)).not.toContain("SECRET");
    expect(admin.feed).toMatchObject({ host: "calendar.example", tail: "7c2d", status: "ok" });
    const log = await db.select().from(auditEvents).where(eq(auditEvents.orgId, ctx.orgId));
    expect(JSON.stringify(log)).not.toContain("SECRET");
    expect(JSON.stringify(log)).not.toContain("calendar.ics");
  });

  it("a staff member confirms; only then does it show, and it carries who confirmed it", async () => {
    const rows = await periods(county);
    const thanks = rows.find((p) => p.feedUid === "f-thanks")!;
    const pd = rows.find((p) => p.feedUid === "f-pd")!;
    await expect(db.transaction((t) => confirmSchoolPeriods(t, V.marcus, { calendarId: county, periodIds: [thanks.id] }))).rejects.toThrow(AuthzError);
    await expect(db.transaction((t) => confirmSchoolPeriods(t, V.otherOwner, { calendarId: county, periodIds: [thanks.id] }))).rejects.toThrow(AuthzError);
    const r = await db.transaction((t) => confirmSchoolPeriods(t, V.erin, { calendarId: county, periodIds: [thanks.id] }));
    expect(r.confirmed).toBe(1);
    expect((await dayOf("alex", "maya", D(21))).school.map((x) => x.text)).toEqual(["No school: Thanksgiving Break (Sample County Schools)"]);
    expect((await dayOf("alex", "maya", D(33))).school).toEqual([]);
    const after = (await periods(county)).find((p) => p.id === thanks.id)!;
    expect(after).toMatchObject({ origin: "feed", confirmedBy: V.erin.userId });
    expect((await audits("anywhere.school_period.confirm")).length).toBe(1);
    // Setting one aside takes it off the review list without publishing it.
    await db.transaction((t) => dismissSchoolPeriods(t, V.erin, { calendarId: county, periodIds: [pd.id] }));
    const [admin] = (await db.transaction((t) => schoolCalendarsAdmin(t, V.erin))).filter((c) => c.id === county);
    expect(admin.review).toEqual([]);
    expect((await dayOf("alex", "maya", D(33))).school).toEqual([]);
  });

  it("a refresh moves the dates of a confirmed period, queues new look-alikes, and publishes nothing new", async () => {
    // The school moved the break by a day, added a spring break, and dropped the concert.
    s.feeds[FEED_URL] = cal(allDay("f-thanks", "Thanksgiving Break", D(21), D(23)), allDay("f-pd", "No School: Teacher Work Day", D(33)), allDay("f-el", "eLearning Day", D(35)), allDay("f-spring", "Spring Break", D(100), D(104)));
    const [c] = await db.select().from(schoolCalendars).where(eq(schoolCalendars.id, county));
    const r = await refreshSchoolFeed(db, c, { ...deps, now: new Date(NOW.getTime() + 3_600_000) });
    expect(r).toMatchObject({ ok: true, added: 1, confirmedChanged: 1, toReview: 1 });
    const rows = await periods(county);
    expect(rows.find((p) => p.feedUid === "f-thanks")).toMatchObject({ startDate: D(21), endDate: D(23), confirmedBy: V.erin.userId });
    expect(rows.find((p) => p.feedUid === "f-spring")).toMatchObject({ confirmedAt: null, confirmedBy: null, suggested: true });
    // The one set aside stays set aside; the concert that left the feed is gone; the typed break is untouched.
    expect(rows.find((p) => p.feedUid === "f-pd")?.dismissedAt).toBeInstanceOf(Date);
    expect(rows.find((p) => p.feedUid === "f-concert")).toBeUndefined();
    expect(rows.find((p) => p.origin === "manual")).toMatchObject({ label: "Fall break", startDate: D(5), endDate: D(11) });
    // What families see: the moved break, and nothing of the new one.
    expect((await dayOf("alex", "maya", D(20))).school).toEqual([]);
    expect((await dayOf("alex", "maya", D(23))).school.length).toBe(1);
    const far = await schoolDaysFor(db, ctx.orgId, [ctx.athletes.maya], D(95), D(110));
    expect(far.get(ctx.athletes.maya)!.spans).toEqual([]);
  });

  it("a confirmed period whose event left the feed stays until a person removes it", async () => {
    s.feeds[FEED_URL] = cal(allDay("f-spring", "Spring Break", D(100), D(104)));
    const [c] = await db.select().from(schoolCalendars).where(eq(schoolCalendars.id, county));
    await refreshSchoolFeed(db, c, { ...deps, now: new Date(NOW.getTime() + 2 * 3_600_000) });
    const rows = await periods(county);
    expect(rows.find((p) => p.feedUid === "f-thanks")?.confirmedAt).toBeInstanceOf(Date);
    expect(rows.find((p) => p.feedUid === "f-pd")).toBeUndefined();
    expect(rows.find((p) => p.origin === "manual")).toBeTruthy();
    // A person removes it: it is set aside, so the feed cannot bring it back.
    const thanks = rows.find((p) => p.feedUid === "f-thanks")!;
    await db.transaction((t) => removeSchoolPeriod(t, V.erin, thanks.id));
    s.feeds[FEED_URL] = cal(allDay("f-thanks", "Thanksgiving Break", D(21), D(23)), allDay("f-spring", "Spring Break", D(100), D(104)));
    const [c2] = await db.select().from(schoolCalendars).where(eq(schoolCalendars.id, county));
    await refreshSchoolFeed(db, c2, { ...deps, now: new Date(NOW.getTime() + 3 * 3_600_000) });
    expect((await dayOf("alex", "maya", D(22))).school).toEqual([]);
  });

  it("a failed refresh keeps every confirmed period and says so; 'read now' is limited to once in ten minutes", async () => {
    const down = server({});
    const [c] = await db.select().from(schoolCalendars).where(eq(schoolCalendars.id, county));
    const before = await periods(county);
    const r = await refreshSchoolFeed(db, c, { fetcher: down.fetcher, key: KEY, now: new Date(NOW.getTime() + 4 * 3_600_000) });
    expect(r.ok).toBe(false);
    expect(await periods(county)).toEqual(before);
    const [after] = await db.select().from(schoolCalendars).where(eq(schoolCalendars.id, county));
    expect(after.lastRefreshStatus).toBe("failed");
    expect(after.lastRefreshMessage).toBeTruthy();
    expect(after.lastRefreshMessage).not.toContain("SECRET");
    await expect(refreshSchoolFeedNow(db, V.erin, county, { ...deps, now: new Date(NOW.getTime() + 4 * 3_600_000 + 60_000) })).rejects.toThrow(/just read/);
    await expect(refreshSchoolFeedNow(db, V.marcus, county, deps)).rejects.toThrow(AuthzError);
  });

  it("the nightly pass reads due feeds only, for one organization, and is part of the linked calendars job", async () => {
    const later = new Date(NOW.getTime() + 30 * 3_600_000);
    const calls = s.calls.length;
    const r = await runSchoolFeedRefresh(db, ctx.orgId, { ...deps, now: later });
    expect(r).toMatchObject({ schoolFeedsDue: 1, schoolFeedsRead: 1, schoolFeedsNotRead: 0, schoolEntriesToReview: 1 });
    expect(s.calls.length).toBe(calls + 1);
    // Just read: not due again. Another organization has no feeds.
    expect(await runSchoolFeedRefresh(db, ctx.orgId, { ...deps, now: new Date(later.getTime() + 3_600_000) })).toMatchObject({ schoolFeedsDue: 0, schoolFeedsRead: 0 });
    expect(await runSchoolFeedRefresh(db, other.orgId, { ...deps, now: later })).toMatchObject({ schoolFeedsDue: 0 });
    // Without a key it reads nothing and says nothing was read.
    expect(await runSchoolFeedRefresh(db, ctx.orgId, { fetcher: s.fetcher, key: null, now: new Date(later.getTime() + 40 * 3_600_000) })).toMatchObject({ schoolFeedsDue: 1, schoolFeedsRead: 0 });
    expect(Object.keys(scheduledJobHandlers(db))).toContain("anywhere.calendar.refresh.nightly");
    expect(summarizeResult({ linksDue: 0, schoolFeedsRead: 1, schoolFeedsNotRead: 0, schoolEntriesToReview: 2 })).toBe("0 linked calendars due, 1 school calendar feeds read, 2 school entries waiting for staff review.");
    // Still nothing published by the job: the spring break waits for a person.
    expect((await schoolDaysFor(db, ctx.orgId, [ctx.athletes.maya], D(95), D(110))).get(ctx.athletes.maya)!.spans).toEqual([]);
  });

  it("removing the feed erases the address and the waiting entries, and keeps what was confirmed", async () => {
    const spring = (await periods(county)).find((p) => p.feedUid === "f-spring")!;
    await db.transaction((t) => confirmSchoolPeriods(t, V.rod, { calendarId: county, periodIds: [spring.id], types: { [spring.id]: "break" } }));
    await db.transaction((t) => removeSchoolFeed(t, V.erin, county));
    const [c] = await db.select().from(schoolCalendars).where(eq(schoolCalendars.id, county));
    expect([c.feedUrlEnc, c.feedHost, c.feedTail]).toEqual([null, null, null]);
    const rows = await periods(county);
    expect(rows.filter((p) => !p.confirmedAt)).toEqual([]);
    expect(rows.map((p) => p.label).sort()).toEqual(["Fall break", "Spring Break"]);
    expect((await audits("anywhere.school_calendar.feed_%")).map((a) => a.action).sort()).toEqual(["anywhere.school_calendar.feed_remove", "anywhere.school_calendar.feed_set"]);
  });
});

describe("staff planning list and the weekly tags", () => {
  it("upcoming breaks: confirmed entries in the next 8 weeks with athlete counts only", async () => {
    for (const who of ["alex", "maya", "kiosk", "dana"]) await expect(upcomingSchoolBreaks(db, V[who], NOW)).rejects.toThrow(AuthzError);
    const up = await upcomingSchoolBreaks(db, V.marcus, NOW);
    expect([up.from, up.to]).toEqual([TODAY, D(55)]);
    const fall = up.rows.find((r) => r.label === "Fall break")!;
    // Maya and Ava are linked to the county schools.
    expect(fall).toMatchObject({ school: "Sample County Schools", kind: "k12", startDate: D(5), endDate: D(11), athletes: 2 });
    // The spring break is more than 8 weeks away.
    expect(up.rows.map((r) => r.label)).not.toContain("Spring Break");
    expect(JSON.stringify(up)).not.toMatch(/Maya|Ava|Carter|Parker/);
    expect(up.canManage).toBe(false);
    expect((await upcomingSchoolBreaks(db, V.erin, NOW)).canManage).toBe(true);
    expect((await upcomingSchoolBreaks(db, V.otherOwner, NOW)).rows.map((r) => r.school)).not.toContain("Sample County Schools");
  });

  it("All activity and the workload board tag a week that has school days off", async () => {
    // A no-school day this Monday, so this week is tagged whatever weekday the suite runs on.
    const monday = startOfWeekYmd(TODAY);
    await db.transaction((t) => addSchoolPeriod(t, V.erin, { calendarId: county, label: "Records day", type: "no_school", startDate: monday, endDate: monday }));
    const rec = await athleteActivity(db, V.alex, ctx.athletes.maya, { from: addDaysYmd(monday, -7), to: TODAY }, NOW);
    expect(rec.weeks.find((w) => w.weekStart === monday)?.schoolTag).toBe("No school: Records day (1 day)");
    expect(rec.weeks.find((w) => w.weekStart === addDaysYmd(monday, -7))?.schoolTag).toBeNull();
    // Leo has no school linked, so his weeks carry no tag.
    const leo = await athleteActivity(db, V.sam, ctx.athletes.leo, { from: monday, to: TODAY }, NOW);
    expect(leo.weeks[0].schoolTag).toBeNull();
    // The board: Marcus coaches Maya. Give her something on record this week so she has a row.
    const season = await db.transaction((t) => createSeason(t, V.alex, { athleteId: ctx.athletes.maya, sport: "Basketball", teamName: "Sample Club", startsOn: addDaysYmd(monday, -30), endsOn: D(60) }));
    await db.transaction((t) => addEvent(t, V.alex, { seasonId: season.id, kind: "practice", repeat: "once", date: monday, startTime: "00:01", durationMinutes: 5 }));
    const board = await workloadBoard(db, V.marcus, NOW);
    const row = board.rows.find((r) => r.athleteId === ctx.athletes.maya);
    expect(row?.thisWeek.schoolTag).toBe("No school: Records day (1 day)");
    expect(row?.lastWeek.schoolTag).toBeNull();
  });
});

describe("the optional school-day rule", () => {
  const MON = startOfWeekYmd(D(21));
  const day = (n: number) => addDaysYmd(MON, n);
  const at = (n: number, hhmm: string) => localToUtc(day(n), hhmm, DEFAULT_TZ);
  // 14 days in a row allowed, so the days-in-a-row rule never hides a day in these tests.
  const RULES: RecommendationRules = { primerLift: true, minGapHours: 3, maxDaysInARow: 14, weeklyTarget: 2, schoolDayNotBefore: "15:00" };
  const slot = (n: number, from: string, to: string): RecSlot => ({ sessionId: `s-${n}-${from}`, title: "Session", date: day(n), startsAt: at(n, from), endsAt: at(n, to), openSpots: 4 });
  const event = (n: number, kind: RecEvent["kind"]): RecEvent => ({ date: day(n), kind, title: kind, startsAt: at(n, "18:00"), endsAt: at(n, "19:30") });
  const run = (over: Partial<RecInput> = {}) => recommendTrainingSlots({ today: MON, now: at(0, "05:00"), tz: DEFAULT_TZ, rules: RULES, weeklyTarget: 7, events: [], bookings: [], slots: [], ...over });
  /** A 10:00 AM and a 5:00 PM session every day of the fortnight. */
  const slots = Array.from({ length: 14 }, (_, n) => [slot(n, "10:00", "11:00"), slot(n, "17:00", "18:00")]).flat();
  const all = (r: ReturnType<typeof run>) => [...r.recommendations, ...r.alternatives];
  const starts = (r: ReturnType<typeof run>, n: number) => (all(r).find((x) => x.date === day(n))?.sessions ?? []).map((s) => fmt(s.startsAt, "HH:mm", DEFAULT_TZ));

  it("has no default: it is off until an owner types a time, and only an owner or admin can", async () => {
    expect(calendarSettingsOf(null).rules.schoolDayNotBefore).toBeNull();
    expect(calendarSettingsOf({ anywhereCalendar: { rules: { schoolDayNotBefore: "25:00" } } }).rules.schoolDayNotBefore).toBeNull();
    const form = (over: Record<string, unknown> = {}) => ({ primerLift: "on", minGapHours: 3, maxDaysInARow: 6, weeklyTarget: 2, windowHours: 48, reminderOn: "", reminderEmail: "", reminderSms: "", reminderSubject: SAMPLE_REMINDER_SUBJECT, reminderBody: SAMPLE_REMINDER_BODY, ...over });
    await expect(db.transaction((t) => saveCalendarSettings(t, V.erin, form({ schoolDayNotBefore: "15:00" })))).rejects.toThrow(AuthzError);
    await expect(db.transaction((t) => saveCalendarSettings(t, V.rod, form({ schoolDayNotBefore: "3pm" })))).rejects.toThrow();
    // Saving the form without the field (an older form) leaves it off; an empty field is off too.
    expect((await db.transaction((t) => saveCalendarSettings(t, V.rod, form()))).rules.schoolDayNotBefore).toBeNull();
    expect((await db.transaction((t) => saveCalendarSettings(t, V.rod, form({ schoolDayNotBefore: "" })))).rules.schoolDayNotBefore).toBeNull();
  });

  it("without the rule (or with no school linked) nothing changes", () => {
    expect(starts(run({ slots }), 1)).toEqual(["10:00", "17:00"]);
    expect(starts(run({ slots, school: null }), 1)).toEqual(["10:00", "17:00"]);
  });

  it("on a school day, sessions before the time are left out; weekends are not school days", () => {
    const r = run({ slots, school: { notBefore: "15:00", daysOff: [] } });
    for (const n of [0, 1, 2, 3, 4, 7, 8]) expect(starts(r, n)).toEqual(["17:00"]);
    for (const n of [5, 6, 12, 13]) expect(starts(r, n)).toEqual(["10:00", "17:00"]);
    // A session that starts exactly at the time is allowed.
    expect(starts(run({ slots: [slot(1, "15:00", "16:00"), slot(1, "14:59", "15:59")], school: { notBefore: "15:00", daysOff: [] } }), 1)).toEqual(["15:00"]);
  });

  it("a confirmed day off lifts the rule for that day, and the reason says so", () => {
    const r = run({ slots, school: { notBefore: "15:00", daysOff: [{ date: day(1), label: "Fall break" }, { date: day(2), label: "Fall break" }] } });
    expect(starts(r, 1)).toEqual(["10:00", "17:00"]);
    expect(starts(r, 2)).toEqual(["10:00", "17:00"]);
    expect(starts(r, 3)).toEqual(["17:00"]);
    expect(all(r).find((x) => x.date === day(1))?.reason).toMatch(/No school that day \(Fall break\), so daytime sessions are included\.$/);
    expect(all(r).find((x) => x.date === day(3))?.reason).not.toMatch(/No school/);
    // A day off on a Saturday changes nothing and is not mentioned.
    const sat = run({ slots, school: { notBefore: "15:00", daysOff: [{ date: day(5), label: "Fall break" }] } });
    expect(all(sat).find((x) => x.date === day(5))?.reason).not.toMatch(/No school/);
  });

  it("a break day is never a rest day: it rules nothing out and a primer lift still lands on it", () => {
    const off = [0, 1, 2, 3, 4].map((n) => ({ date: day(n), label: "Fall break" }));
    const r = run({ slots, weeklyTarget: 2, events: [event(4, "game")], school: { notBefore: "15:00", daysOff: off } });
    expect(r.ruledOut.map((x) => x.date)).toEqual([day(4)]);
    const primer = r.recommendations.find((x) => x.date === day(3))!;
    expect(primer.primer).toBe(true);
    expect(primer.reason).toMatch(/^Primer lift: the day before Friday's game\./);
    expect(primer.reason).toMatch(/No school that day \(Fall break\)/);
    expect(primer.sessions.map((s) => fmt(s.startsAt, "HH:mm", DEFAULT_TZ))).toEqual(["10:00", "17:00"]);
    // The same week with school in: the primer day stays, with the after-school session only.
    const inSchool = run({ slots, weeklyTarget: 2, events: [event(4, "game")], school: { notBefore: "15:00", daysOff: [] } });
    expect(inSchool.recommendations.find((x) => x.date === day(3))).toMatchObject({ primer: true });
    expect(starts(inSchool, 3)).toEqual(["17:00"]);
  });

  it("the loader: applies to an athlete linked to a K to 12 calendar only, and a break lifts it", async () => {
    const form = { primerLift: "on", minGapHours: 3, maxDaysInARow: 14, weeklyTarget: 7, windowHours: 48, reminderOn: "", reminderEmail: "", reminderSms: "", reminderSubject: SAMPLE_REMINDER_SUBJECT, reminderBody: SAMPLE_REMINDER_BODY };
    // Rule off: it applies to nobody.
    await db.transaction((t) => saveCalendarSettings(t, V.rod, { ...form, schoolDayNotBefore: "" }));
    expect((await trainingRecommendations(db, V.alex, ctx.athletes.maya, NOW)).schoolRule).toBeNull();
    // A time nothing can meet, so every school-day session is left out.
    await db.transaction((t) => saveCalendarSettings(t, V.rod, { ...form, schoolDayNotBefore: "23:59" }));
    const maya = await trainingRecommendations(db, V.alex, ctx.athletes.maya, NOW);
    expect(maya.schoolRule).toEqual({ notBefore: "23:59" });
    // Dana is at a college; Leo has no school linked. The rule does not apply to them.
    expect((await trainingRecommendations(db, V.dana, ctx.athletes.dana, NOW)).schoolRule).toBeNull();
    expect((await trainingRecommendations(db, V.sam, ctx.athletes.leo, NOW)).schoolRule).toBeNull();
    const off = new Set(schoolDaysOff((await schoolDaysFor(db, ctx.orgId, [ctx.athletes.maya], TODAY, D(13))).get(ctx.athletes.maya)!.spans, TODAY, D(13)).map((d) => d.date));
    // The typed Fall break (days 5 to 11) is inside the fortnight.
    expect(off.has(D(6))).toBe(true);
    const withSessions = [...maya.recommendations, ...maya.alternatives].filter((r) => r.sessions.length);
    expect(withSessions.length).toBeGreaterThan(0);
    for (const r of withSessions) expect(isoWeekday(r.date) > 5 || off.has(r.date)).toBe(true);
    for (const r of [...maya.recommendations, ...maya.alternatives]) if (isoWeekday(r.date) <= 5 && off.has(r.date)) expect(r.reason).toMatch(/No school that day \((Fall break|Records day)\), so daytime sessions are included\./);
    // A school day off rules nothing out by itself.
    expect(maya.ruledOut.filter((x) => /school/i.test(x.reason))).toEqual([]);
    await db.transaction((t) => saveCalendarSettings(t, V.rod, { ...form, schoolDayNotBefore: "" }));
  });
});
