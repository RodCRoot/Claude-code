import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { anywhereCalendarLinks, anywhereSeasonEvents, auditEvents } from "@/db/schema";
import type { Viewer } from "@/lib/authz/policy";
import type { CalendarFetcher } from "@/lib/anywhere/calendar-fetch";
import { calendarLinkKey, confirmLink, linksForAthlete, refreshOne, runCalendarRefresh, setLinkEventKind, stageLink, type CalendarLink } from "@/lib/anywhere/calendar-links";
import { applyMarkedDays, guessKind, importStaged, parseIcs, stageIcs, suggestDayKind } from "@/lib/anywhere/ics";
import { trainingRecommendations } from "@/lib/anywhere/recommend";
import { addEvent, createSeason } from "@/lib/anywhere/season";
import { addDaysYmd, DEFAULT_TZ, todayLocal } from "@/lib/time";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";

/**
 * Travel days and rest days exist only when a person marks them (owner decision 2026-12-14).
 * An import, a calendar link or a refresh never makes one from a title. The network is never
 * used: the fetcher below serves text built in this file.
 */
type Ctx = Awaited<ReturnType<typeof seedOrg>>;
const TODAY = todayLocal();
const NOW = new Date();
const KEY = calendarLinkKey(randomBytes(32).toString("base64"))!;
const db = testDb();
let ctx: Ctx;
const V: Record<string, Viewer> = {};
const D = (n: number) => addDaysYmd(TODAY, n);
const compact = (ymd: string) => ymd.replaceAll("-", "");
const allDay = (uid: string, summary: string, date: string) => ["BEGIN:VEVENT", `UID:${uid}`, `SUMMARY:${summary}`, `DTSTART;VALUE=DATE:${compact(date)}`, "END:VEVENT"].join("\r\n");
const cal = (...events: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Synthetic test calendar//EN", ...events, "END:VCALENDAR"].join("\r\n");
const URL = "https://calendar.example/team/marked-days.ics?key=sample-0000-mark";
const feed = () => cal(allDay("m-travel", "Travel to Sample City", D(3)), allDay("m-rest", "Rest day", D(4)), allDay("m-off", "Off day", D(5)), allDay("m-bus", "Bus departs 2:00 PM", D(6)), allDay("m-game", "Game vs Sample Opponent", D(9)));
const fetcher: CalendarFetcher = async () => ({ ok: true, text: feed(), requests: 1 });
const events = (linkId: string) => db.select().from(anywhereSeasonEvents).where(eq(anywhereSeasonEvents.calendarLinkId, linkId)).orderBy(anywhereSeasonEvents.icsUid);
const kinds = async (linkId: string): Promise<Record<string, [string, boolean]>> => Object.fromEntries((await events(linkId)).map((e) => [e.icsUid!, [e.kind, e.kindPinned] as [string, boolean]]));
const ruledOut = async () => new Map((await trainingRecommendations(db, V.dana, ctx.athletes.dana, NOW)).ruledOut.map((x) => [x.date, x.reason]));

beforeAll(async () => {
  ctx = await seedOrg(TODAY, { modules: ["scheduling", "training"] });
  for (const k of ["rod", "marcus", "dana", "alex", "maya"]) V[k] = await viewerFor(ctx, k);
});
afterAll(closeTestDb);

describe("titles are only ever a suggestion", () => {
  it("the title guess never returns travel or rest; it returns the neutral kind and a separate suggestion", () => {
    for (const [title, suggest] of [
      ["Travel to Sample City", "travel"],
      ["Bus departs 2:00 PM", "travel"],
      ["Flight home", "travel"],
      ["Rest day", "rest"],
      ["Off day", "rest"],
      ["Team day off", "rest"],
    ] as const) {
      expect(guessKind(title)).toBe("other");
      expect(suggestDayKind(title)).toBe(suggest);
    }
    for (const title of ["Team practice", "Game vs Sample Opponent", "Restaurant fundraiser", "Business class", null]) expect(suggestDayKind(title)).toBeNull();
    // A caller's own classifier cannot bring one in either.
    const parsed = parseIcs(feed(), { tz: DEFAULT_TZ, seasonStart: D(-1), seasonEnd: D(30), kindFor: () => "rest" });
    expect(parsed.events.map((e) => e.kind)).toEqual(["other", "other", "other", "other", "other"]);
    expect(parseIcs(feed(), { tz: DEFAULT_TZ, seasonStart: D(-1), seasonEnd: D(30) }).events.map((e) => [e.uid, e.kind, e.suggest ?? null])).toEqual([
      ["m-travel", "other", "travel"],
      ["m-rest", "other", "rest"],
      ["m-off", "other", "rest"],
      ["m-bus", "other", "travel"],
      ["m-game", "game", null],
    ]);
    // Ticking applies the suggestion; a tick on an event with no suggestion does nothing.
    const staged = parseIcs(feed(), { tz: DEFAULT_TZ, seasonStart: D(-1), seasonEnd: D(30) }).events;
    const picked = applyMarkedDays(staged, new Set(["m-rest", "m-game", "not-there"]));
    expect(picked.events.map((e) => e.kind)).toEqual(["other", "rest", "other", "other", "game"]);
    expect([...picked.markedUids]).toEqual(["m-rest"]);
  });
});

describe("a linked calendar", () => {
  let link: CalendarLink;

  it("offers the look-alikes unticked in the preview; confirmed without a tick they block nothing", async () => {
    const before = await ruledOut();
    link = await stageLink(db, V.dana, { athleteId: ctx.athletes.dana, label: "Club", content: "team", url: URL }, { fetcher, key: KEY, now: NOW });
    const [view] = await linksForAthlete(db, V.dana, ctx.athletes.dana, NOW);
    expect(view.preview!.suggestions.map((s) => [s.uid, s.suggest])).toEqual([
      ["m-travel", "travel"],
      ["m-rest", "rest"],
      ["m-off", "rest"],
      ["m-bus", "travel"],
    ]);
    const res = await db.transaction((tx) => confirmLink(tx, V.dana, link.id, NOW));
    expect(res).toMatchObject({ added: 5, marked: 0 });
    expect(await kinds(link.id)).toEqual({ "m-bus": ["other", false], "m-game": ["game", false], "m-off": ["other", false], "m-rest": ["other", false], "m-travel": ["other", false] });
    // The four days are exactly as open for a recommendation as they were before the link.
    const after = await ruledOut();
    for (const n of [3, 4, 5, 6]) expect(after.get(D(n))).toBe(before.get(D(n)));
    expect([...after.values()].join("|")).not.toMatch(/Rest day|Travel day/);
    expect(after.get(D(9))).toBe("Game day");
  });

  it("a refresh never turns one into a travel or rest day, by the job or by hand", async () => {
    const [row] = await db.select().from(anywhereCalendarLinks).where(eq(anywhereCalendarLinks.id, link.id));
    expect(await refreshOne(db, row, { fetcher, key: KEY, now: NOW })).toMatchObject({ ok: true, added: 0, updated: 0, removed: 0 });
    await db.update(anywhereCalendarLinks).set({ lastFetchedAt: new Date(NOW.getTime() - 48 * 3_600_000) }).where(eq(anywhereCalendarLinks.id, link.id));
    await runCalendarRefresh(db, ctx.orgId, { fetcher, key: KEY, now: NOW });
    expect(Object.values(await kinds(link.id)).map((k) => k[0])).not.toEqual(expect.arrayContaining(["travel"]));
    expect(Object.values(await kinds(link.id)).map((k) => k[0])).not.toEqual(expect.arrayContaining(["rest"]));
  });

  it("a person marks one by hand: it blocks that day, and a refresh keeps the kind they set", async () => {
    const [travel] = (await events(link.id)).filter((e) => e.icsUid === "m-travel");
    await db.transaction((tx) => setLinkEventKind(tx, V.dana, { eventId: travel.id, kind: "travel" }));
    expect((await ruledOut()).get(D(3))).toBe("Travel day");
    const [row] = await db.select().from(anywhereCalendarLinks).where(eq(anywhereCalendarLinks.id, link.id));
    await refreshOne(db, row, { fetcher, key: KEY, now: NOW });
    expect((await kinds(link.id))["m-travel"]).toEqual(["travel", true]);
    // The other way round as well: a person says the "Rest day" entry is really a practice, and it stays a practice.
    const [rest] = (await events(link.id)).filter((e) => e.icsUid === "m-rest");
    await db.transaction((tx) => setLinkEventKind(tx, V.dana, { eventId: rest.id, kind: "practice" }));
    await refreshOne(db, row, { fetcher, key: KEY, now: NOW });
    expect((await kinds(link.id))["m-rest"]).toEqual(["practice", true]);
  });

  it("ticking a suggestion at confirm marks that day, pinned and audited with the person who did it", async () => {
    const other = await stageLink(db, V.alex, { athleteId: ctx.athletes.maya, label: "Maya club", content: "mixed", url: URL }, { fetcher, key: KEY, now: NOW });
    const res = await db.transaction((tx) => confirmLink(tx, V.alex, other.id, NOW, { mark: ["m-off", "m-game", "nope"] }));
    expect(res.marked).toBe(1);
    expect(await kinds(other.id)).toMatchObject({ "m-off": ["rest", true], "m-rest": ["other", false], "m-travel": ["other", false], "m-game": ["game", false] });
    const out = new Map((await trainingRecommendations(db, V.alex, ctx.athletes.maya, NOW)).ruledOut.map((x) => [x.date, x.reason]));
    expect(out.get(D(5))).toMatch(/^(Rest day|Already booked at Teamwork that day)$/);
    const [a] = await db.select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.entityId, other.id), eq(auditEvents.action, "anywhere.calendar_link.add")));
    expect(a.summary).toMatch(/1 marked as travel or rest days by the person confirming$/);
    expect(a.actorUserId).toBe(V.alex.userId);
  });
});

describe("an uploaded calendar file", () => {
  it("comes in as the neutral kind unless ticked; a tick is kept when the same file is imported again", async () => {
    const season = await db.transaction((tx) => createSeason(tx, V.dana, { athleteId: ctx.athletes.dana, sport: "Track", teamName: "Sample Track Club", startsOn: D(-5), endsOn: D(40) }));
    const bytes = new TextEncoder().encode(feed());
    const first = await db.transaction((tx) => stageIcs(tx, V.dana, season.id, "club.ics", bytes));
    expect(first.events.filter((e) => e.suggest).map((e) => e.uid)).toEqual(["m-travel", "m-rest", "m-off", "m-bus"]);
    expect(await db.transaction((tx) => importStaged(tx, V.dana, first.id))).toMatchObject({ added: 5, marked: 0 });
    const rows = () => db.select().from(anywhereSeasonEvents).where(eq(anywhereSeasonEvents.seasonId, season.id));
    expect((await rows()).filter((e) => e.kind === "rest" || e.kind === "travel")).toEqual([]);
    const second = await db.transaction((tx) => stageIcs(tx, V.dana, season.id, "club.ics", bytes));
    expect(await db.transaction((tx) => importStaged(tx, V.dana, second.id, { mark: ["m-bus"] }))).toMatchObject({ added: 0, updated: 5, marked: 1 });
    expect((await rows()).filter((e) => e.kind === "travel").map((e) => [e.icsUid, e.kindPinned])).toEqual([["m-bus", true]]);
    const third = await db.transaction((tx) => stageIcs(tx, V.dana, season.id, "club.ics", bytes));
    await db.transaction((tx) => importStaged(tx, V.dana, third.id));
    expect((await rows()).filter((e) => e.kind === "travel").map((e) => e.icsUid)).toEqual(["m-bus"]);
    // A day added by hand is the person's own choice of kind, as before.
    const rest = await db.transaction((tx) => addEvent(tx, V.dana, { seasonId: season.id, kind: "rest", repeat: "once", date: D(12) }));
    expect(rest.kind).toBe("rest");
    expect((await ruledOut()).get(D(12))).toMatch(/^(Rest day|Already booked at Teamwork that day)$/);
  });

  it("no imported event is a travel or rest day unless a person set it: every such row is hand-added or pinned", async () => {
    const marked = await db.select().from(anywhereSeasonEvents).where(and(eq(anywhereSeasonEvents.orgId, ctx.orgId), inArray(anywhereSeasonEvents.kind, ["travel", "rest"])));
    expect(marked.length).toBeGreaterThan(0);
    for (const e of marked) expect(e.icsUid === null || e.kindPinned).toBe(true);
    for (const e of marked) expect(e.createdBy).not.toBeNull();
  });
});
