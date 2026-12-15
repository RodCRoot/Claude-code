import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { and, eq, like, sql } from "drizzle-orm";
import { activitySessions, anywhereAfterChecks, anywhereCalendarLinks, anywhereSeasonEvents, auditEvents, jobs } from "@/db/schema";
import { AuthzError, type Viewer } from "@/lib/authz/policy";
import { UserError } from "@/lib/actions";
import { saveAfterCheck } from "@/lib/anywhere/after-check";
import type { CalendarFetcher, CalendarFetchResult } from "@/lib/anywhere/calendar-fetch";
import {
  CALENDAR_REFRESH_JOB,
  MANUAL_REFRESH_MINUTES,
  MAX_LINKS_PER_ATHLETE,
  MAX_REQUESTS_PER_RUN,
  PENDING_PREVIEW_HOURS,
  PREVIEW_FETCHES_PER_HOUR,
  REFRESH_EVERY_HOURS,
  calendarLinkKey,
  confirmLink,
  decryptLinkUrl,
  discardLinkPreview,
  linkBackoffMinutes,
  linksForAthlete,
  previewFetchAllowed,
  refreshLinkNow,
  refreshOne,
  removeLink,
  runCalendarRefresh,
  setLinkEventKind,
  stageLink,
  stageReplacement,
  updateLink,
  type CalendarLink,
} from "@/lib/anywhere/calendar-links";
import { addEvent, calendarForAthlete, createSeason, seasonsForAthlete } from "@/lib/anywhere/season";
import { jobHandlers } from "@/lib/jobs-registry";
import { NIGHTLY_JOB_TYPES, SCHEDULED_JOBS, enqueueScheduledJobs, runScheduledJobNow, scheduledJobHandlers, scheduledJobStatus, summarizeResult } from "@/lib/scheduled/jobs";
import { addDaysYmd, isoWeekday, localToUtc, todayLocal } from "@/lib/time";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";

/**
 * Calendar links against the database. The network is never used: every call passes a fake
 * fetcher that serves calendar text built in this file, and the encryption key is made here.
 */
type Ctx = Awaited<ReturnType<typeof seedOrg>>;
const TODAY = todayLocal();
const NOW = new Date();
const KEY = calendarLinkKey(randomBytes(32).toString("base64"))!;
const db = testDb();
let ctx: Ctx;
let other: Ctx;
const V: Record<string, Viewer> = {};

const compact = (ymd: string) => ymd.replaceAll("-", "");
const BYDAY = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
const one = (uid: string, summary: string, date: string, start = "160000", end = "173000", extra: string[] = []) =>
  ["BEGIN:VEVENT", `UID:${uid}`, `SUMMARY:${summary}`, `DTSTART:${compact(date)}T${start}`, `DTEND:${compact(date)}T${end}`, ...extra, "END:VEVENT"].join("\r\n");
const weekly = (uid: string, summary: string, from: string, days: string[], start = "154500", end = "173000") => one(uid, summary, from, start, end, [`RRULE:FREQ=WEEKLY;BYDAY=${days.join(",")}`]);
const cal = (...events: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Synthetic test calendar//EN", ...events, "END:VCALENDAR"].join("\r\n");

/** A fake calendar server: `feeds` maps an address to its text or to a failure. Every call is recorded. */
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

const TEAM_URL = "https://calendar.example/team/sample-7b/basic.ics?key=tok-SECRET-9f3a";
const SOON = addDaysYmd(TODAY, 3);
const LATER = addDaysYmd(TODAY, 10);
const AGO = addDaysYmd(TODAY, -2);
const WEEKLY_FROM = addDaysYmd(TODAY, -14);
const WEEKDAY = BYDAY[isoWeekday(WEEKLY_FROM) - 1];
const baseFeed = () => cal(weekly("u-practice", "Team practice", WEEKLY_FROM, [WEEKDAY]), one("u-game", "Game vs Sample Opponent", SOON, "100000", "113000"), one("u-old", "Scrimmage practice", AGO), one("u-far", "Team meeting practice", LATER));

const events = (linkId: string) => db.select().from(anywhereSeasonEvents).where(eq(anywhereSeasonEvents.calendarLinkId, linkId)).orderBy(anywhereSeasonEvents.icsUid);
const linkRow = async (id: string) => (await db.select().from(anywhereCalendarLinks).where(eq(anywhereCalendarLinks.id, id)))[0] as CalendarLink | undefined;
const audits = (entityId: string) => db.select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.entityId, entityId)));

async function linked(who: string, athleteKey: string, url: string, text: string, content: "team" | "private_training" | "school_workout" | "mixed" = "team", label = "Team schedule") {
  const s = server({ [url]: text });
  const staged = await stageLink(db, V[who], { athleteId: ctx.athletes[athleteKey], label, content, url }, { fetcher: s.fetcher, key: KEY, now: NOW });
  const done = await db.transaction((tx) => confirmLink(tx, V[who], staged.id, NOW));
  return { id: staged.id, server: s, counts: done };
}

beforeAll(async () => {
  ctx = await seedOrg(TODAY, { modules: ["scheduling", "training", "science"] });
  other = await seedOrg(TODAY, { modules: ["training"] });
  for (const k of ["rod", "erin", "marcus", "tess", "alex", "jordan", "chris", "sam", "casey", "maya", "dana", "kiosk"]) V[k] = await viewerFor(ctx, k);
  V.otherOwner = await viewerFor(other, "rod");
});
afterAll(closeTestDb);

describe("adding a link: fetch, preview, confirm", () => {
  let id = "";
  const s = server({ [TEAM_URL]: baseFeed() });

  it("who may add one: whoever may edit the season, and nobody else", async () => {
    const raw = { athleteId: ctx.athletes.leo, label: "Team", content: "team", url: TEAM_URL };
    // Casey cannot book for Leo, so cannot edit the season; Chris is not Leo's guardian; the kiosk and another organization have no access.
    for (const who of ["casey", "chris", "kiosk", "maya", "otherOwner"]) await expect(stageLink(db, V[who], raw, { fetcher: s.fetcher, key: KEY })).rejects.toThrow(AuthzError);
    expect(s.calls).toEqual([]);
    expect(await db.select().from(anywhereCalendarLinks).where(eq(anywhereCalendarLinks.athleteId, ctx.athletes.leo))).toEqual([]);
  });

  it("an address that breaks the rules is refused before anything is fetched or stored", async () => {
    for (const url of ["http://calendar.example/x.ics", "https://127.0.0.1/x.ics", "https://localhost/x.ics", "https://user:pw@calendar.example/x.ics", "not a link"]) {
      await expect(stageLink(db, V.maya, { athleteId: ctx.athletes.maya, label: "Team", content: "team", url }, { fetcher: s.fetcher, key: KEY })).rejects.toThrow(UserError);
    }
    expect(s.calls).toEqual([]);
    expect(await linksForAthlete(db, V.maya, ctx.athletes.maya)).toEqual([]);
  });

  it("without an encryption key nothing is fetched or stored, and the message says so plainly", async () => {
    await expect(stageLink(db, V.maya, { athleteId: ctx.athletes.maya, label: "Team", content: "team", url: TEAM_URL }, { fetcher: s.fetcher, key: null })).rejects.toThrow(/not set up on this server/);
    expect(s.calls).toEqual([]);
  });

  it("a calendar that cannot be read stores nothing and says why in plain words", async () => {
    const bad = server({
      "https://calendar.example/a.ics": { ok: false, reason: "blocked_address", requests: 1 },
      "https://calendar.example/b.ics": "<html>Sign in</html>",
      "https://calendar.example/c.ics": cal(),
    });
    const tryIt = (url: string) => stageLink(db, V.maya, { athleteId: ctx.athletes.maya, label: "Team", content: "team", url }, { fetcher: bad.fetcher, key: KEY, now: NOW });
    await expect(tryIt("https://calendar.example/a.ics")).rejects.toThrow(/private or internal network/);
    await expect(tryIt("https://calendar.example/b.ics")).rejects.toThrow(/did not return a calendar/);
    await expect(tryIt("https://calendar.example/c.ics")).rejects.toThrow(/no events/);
    await expect(tryIt("https://calendar.example/gone.ics")).rejects.toThrow(/No calendar was found/);
    expect(await linksForAthlete(db, V.maya, ctx.athletes.maya)).toEqual([]);
  });

  it("stage: the feed is fetched once and held as a preview; nothing is on the calendar yet", async () => {
    const row = await stageLink(db, V.maya, { athleteId: ctx.athletes.maya, label: "Team schedule", content: "team", url: `webcal://calendar.example/team/sample-7b/basic.ics?key=tok-SECRET-9f3a` }, { fetcher: s.fetcher, key: KEY, now: NOW });
    id = row.id;
    // webcal was read as https, and that is what the fetcher was asked for.
    expect(s.calls).toEqual([TEAM_URL]);
    expect(row).toMatchObject({ status: "pending", label: "Team schedule", content: "team", urlHost: "calendar.example", urlTail: "9f3a", orgId: ctx.orgId, athleteId: ctx.athletes.maya, createdBy: V.maya.userId });
    expect(await events(id)).toEqual([]);
    expect((await calendarForAthlete(db, V.maya, ctx.athletes.maya, addDaysYmd(TODAY, -30), addDaysYmd(TODAY, 30))).filter((i) => i.teamName === "Team schedule")).toEqual([]);

    const [view] = await linksForAthlete(db, V.maya, ctx.athletes.maya, NOW);
    expect(view).toMatchObject({ id, status: "pending", host: "calendar.example", tail: "9f3a", hasAddress: true, lastFetchedAt: null, lastError: null });
    expect(view.preview).toMatchObject({ total: 4, replacing: false, skipped: 0 });
    expect([...view.preview!.byKind].sort((a, b) => a.kind.localeCompare(b.kind))).toEqual([
      { kind: "game", label: "Game", count: 1 },
      { kind: "practice", label: "Practice", count: 3 },
    ]);
    expect(view.preview!.first.map((f) => f.title)).toEqual(expect.arrayContaining(["Team practice", "Game vs Sample Opponent"]));
  });

  it("the address is stored encrypted and never shows in the row's plain columns, the page view or the audit log", async () => {
    const row = (await linkRow(id))!;
    expect(row.urlEnc!.startsWith("v1.")).toBe(true);
    expect(decryptLinkUrl(row.urlEnc!, KEY, id)).toBe(TEAM_URL);
    const plain = JSON.stringify({ ...row, urlEnc: null });
    for (const secret of ["SECRET", "sample-7b", "basic.ics", "tok-"]) {
      expect(plain).not.toContain(secret);
      expect(JSON.stringify(await linksForAthlete(db, V.maya, ctx.athletes.maya, NOW))).not.toContain(secret);
      expect(JSON.stringify(await audits(id))).not.toContain(secret);
    }
    expect((await audits(id)).map((a) => a.action)).toEqual(["anywhere.calendar_link.stage"]);
  });

  it("only people who may edit the season see links at all; a read-only guardian sees none", async () => {
    expect(await linksForAthlete(db, V.alex, ctx.athletes.maya)).toHaveLength(1);
    expect(await linksForAthlete(db, V.chris, ctx.athletes.maya)).toEqual([]);
    expect(await linksForAthlete(db, V.otherOwner, ctx.athletes.maya)).toEqual([]);
    await expect(db.transaction((tx) => confirmLink(tx, V.chris, id))).rejects.toThrow(AuthzError);
    await expect(db.transaction((tx) => confirmLink(tx, V.otherOwner, id))).rejects.toThrow(AuthzError);
    await expect(db.transaction((tx) => discardLinkPreview(tx, V.chris, id))).rejects.toThrow(AuthzError);
  });

  it("confirm: events appear from what was previewed, with no second fetch, and the add is audited", async () => {
    const res = await db.transaction((tx) => confirmLink(tx, V.maya, id, NOW));
    expect(res).toMatchObject({ added: 4, updated: 0, removed: 0 });
    expect(s.calls).toHaveLength(1);
    const rows = await events(id);
    expect(rows.map((e) => [e.icsUid, e.kind, e.seasonId, e.orgId, e.athleteId])).toEqual([
      ["u-far", "practice", null, ctx.orgId, ctx.athletes.maya],
      ["u-game", "game", null, ctx.orgId, ctx.athletes.maya],
      ["u-old", "practice", null, ctx.orgId, ctx.athletes.maya],
      ["u-practice", "practice", null, ctx.orgId, ctx.athletes.maya],
    ]);
    const row = (await linkRow(id))!;
    expect(row).toMatchObject({ status: "active", staged: null, lastError: null, consecutiveFailures: 0 });
    expect(row.lastOkAt).not.toBeNull();
    const calendar = await calendarForAthlete(db, V.maya, ctx.athletes.maya, TODAY, addDaysYmd(TODAY, 13));
    const game = calendar.find((i) => i.title === "Game vs Sample Opponent")!;
    expect(game).toMatchObject({ date: SOON, kind: "game", teamName: "Team schedule" });
    expect(game.startsAt!.toISOString()).toBe(localToUtc(SOON, "10:00").toISOString());
    // A link needs no season: the athlete still has none typed in.
    expect(await seasonsForAthlete(db, V.maya, ctx.athletes.maya)).toEqual([]);
    const a = await audits(id);
    expect(a.map((x) => x.action)).toEqual(expect.arrayContaining(["anywhere.calendar_link.stage", "anywhere.calendar_link.add"]));
    expect(a.find((x) => x.action === "anywhere.calendar_link.add")!.summary).toBe('Added linked calendar "Team schedule": 4 events added, 0 updated, 0 removed');
    await expect(db.transaction((tx) => confirmLink(tx, V.maya, id))).rejects.toThrow(/nothing waiting/);
  });

  it("a preview nobody wants is thrown away with its stored address", async () => {
    const t = server({ "https://calendar.example/tmp.ics": baseFeed() });
    const row = await stageLink(db, V.alex, { athleteId: ctx.athletes.eli, label: "Throwaway", content: "mixed", url: "https://calendar.example/tmp.ics" }, { fetcher: t.fetcher, key: KEY, now: NOW });
    await db.transaction((tx) => discardLinkPreview(tx, V.alex, row.id));
    expect(await linkRow(row.id)).toBeUndefined();
    expect(await events(row.id)).toEqual([]);
  });

  it("manual seasons keep working next to a link, and the two new kinds can be typed in by hand", async () => {
    const season = await db.transaction((tx) => createSeason(tx, V.alex, { athleteId: ctx.athletes.eli, sport: "Soccer", teamName: "Sample FC", startsOn: addDaysYmd(TODAY, -20), endsOn: addDaysYmd(TODAY, 60) }));
    for (const kind of ["private_training", "school_workout"] as const) {
      const e = await db.transaction((tx) => addEvent(tx, V.alex, { seasonId: season.id, kind, repeat: "once", date: addDaysYmd(TODAY, 2), startTime: "07:00", durationMinutes: 45 }));
      expect(e).toMatchObject({ kind, seasonId: season.id, calendarLinkId: null });
    }
    const kinds = (await calendarForAthlete(db, V.alex, ctx.athletes.eli, TODAY, addDaysYmd(TODAY, 7))).map((i) => i.kind).sort();
    expect(kinds).toEqual(["private_training", "school_workout"]);
  });
});

describe("sync", () => {
  let id = "";
  let s: ReturnType<typeof server>;
  const url = "https://calendar.example/sync/team.ics?key=sync-0001";
  const refresh = async (now = NOW) => refreshOne(db, (await linkRow(id))!, { fetcher: s.fetcher, key: KEY, now });

  beforeAll(async () => {
    const l = await linked("sam", "leo", url, baseFeed());
    id = l.id;
    s = l.server;
  });

  it("is idempotent by UID: the same feed again changes nothing", async () => {
    const before = await events(id);
    for (let i = 0; i < 2; i++) expect(await refresh()).toEqual({ ok: true, added: 0, updated: 0, removed: 0, requests: 1 });
    const after = await events(id);
    expect(after).toEqual(before);
    expect(after).toHaveLength(4);
    // A refresh that changed nothing writes no audit line.
    expect((await audits(id)).filter((a) => a.action === "anywhere.calendar_link.refresh")).toEqual([]);
  });

  it("a changed time or title updates the same row", async () => {
    const [before] = (await events(id)).filter((e) => e.icsUid === "u-game");
    s.feeds[url] = cal(weekly("u-practice", "Team practice", WEEKLY_FROM, [WEEKDAY]), one("u-game", "Game vs Sample Opponent (moved)", SOON, "130000", "150000"), one("u-old", "Scrimmage practice", AGO), one("u-far", "Team meeting practice", LATER));
    expect(await refresh()).toMatchObject({ ok: true, added: 0, updated: 1, removed: 0 });
    const [after] = (await events(id)).filter((e) => e.icsUid === "u-game");
    expect(after.id).toBe(before.id);
    expect(after).toMatchObject({ title: "Game vs Sample Opponent (moved)", startTimeLocal: "13:00", durationMinutes: 120 });
    expect((await audits(id)).filter((a) => a.action === "anywhere.calendar_link.refresh").map((a) => a.summary)).toEqual(['Refreshed linked calendar "Team schedule": 0 added, 1 updated, 0 removed']);
  });

  it("an event that vanished and is still ahead is removed; a past one that has a check stays, and so does unlogged history", async () => {
    const [old] = (await events(id)).filter((e) => e.icsUid === "u-old");
    // Sam is Leo's guardian; Leo is not under 13, so the coach logs it here. What matters is that a check exists.
    await db.transaction((tx) => saveAfterCheck(tx, V.marcus, { eventId: old.id, occurrenceDate: AGO, participated: "yes", durationMinutes: 90, rpe: 6 }, NOW));
    // The feed now holds only the weekly practice: the game, the far meeting and the old scrimmage are gone.
    s.feeds[url] = cal(weekly("u-practice", "Team practice", WEEKLY_FROM, [WEEKDAY]));
    expect(await refresh()).toMatchObject({ ok: true, added: 0, updated: 0, removed: 2 });
    const left = await events(id);
    expect(left.map((e) => e.icsUid)).toEqual(["u-old", "u-practice"]);
    // The logged day and its load row are untouched.
    const [check] = await db.select().from(anywhereAfterChecks).where(eq(anywhereAfterChecks.eventId, old.id));
    expect(check).toMatchObject({ occurrenceDate: AGO, participated: "yes" });
    const load = await db.select().from(activitySessions).where(and(eq(activitySessions.athleteId, ctx.athletes.leo), eq(activitySessions.source, "sport")));
    expect(load.map((l) => [l.durationMinutes, l.sessionRpe])).toEqual([[90, 6]]);
    // Again: nothing more to do.
    expect(await refresh()).toMatchObject({ ok: true, added: 0, updated: 0, removed: 0 });
  });

  it("a repeating event that left the feed keeps the days that already happened", async () => {
    s.feeds[url] = cal(one("u-new", "Game vs Sample Opponent", addDaysYmd(TODAY, 5), "100000", "113000"));
    expect(await refresh()).toMatchObject({ ok: true, added: 1, updated: 0, removed: 1 });
    const left = await events(id);
    expect(left.map((e) => e.icsUid)).toEqual(["u-new", "u-old", "u-practice"]);
    const practice = left.find((e) => e.icsUid === "u-practice")!;
    expect(practice.endsOn).toBe(addDaysYmd(TODAY, -1));
    const past = await calendarForAthlete(db, V.sam, ctx.athletes.leo, addDaysYmd(TODAY, -14), addDaysYmd(TODAY, 30));
    expect(past.filter((i) => i.title === "Team practice").every((i) => i.date < TODAY)).toBe(true);
    expect(past.filter((i) => i.title === "Team practice").length).toBeGreaterThanOrEqual(2);
  });

  it("a past one-off is history: a refresh never rewrites it", async () => {
    s.feeds[url] = cal(one("u-new", "Game vs Sample Opponent", addDaysYmd(TODAY, 5), "100000", "113000"), one("u-old", "Renamed after the fact", AGO, "090000", "100000"));
    expect(await refresh()).toMatchObject({ ok: true, added: 0, updated: 0, removed: 0 });
    expect((await events(id)).find((e) => e.icsUid === "u-old")).toMatchObject({ title: "Scrimmage practice", startTimeLocal: "16:00" });
  });

  it("a person's correction of one event's kind survives later refreshes", async () => {
    const [e] = (await events(id)).filter((x) => x.icsUid === "u-new");
    await expect(db.transaction((tx) => setLinkEventKind(tx, V.chris, { eventId: e.id, kind: "tournament" }))).rejects.toThrow(AuthzError);
    await db.transaction((tx) => setLinkEventKind(tx, V.sam, { eventId: e.id, kind: "tournament" }));
    expect(await refresh()).toMatchObject({ ok: true, updated: 0 });
    expect((await events(id)).find((x) => x.icsUid === "u-new")).toMatchObject({ kind: "tournament", kindPinned: true });
    expect((await audits(e.id)).map((a) => a.action)).toEqual(["anywhere.calendar_link.event_kind"]);
  });
});

describe("failures, backoff and the refresh button", () => {
  let id = "";
  let s: ReturnType<typeof server>;
  const url = "https://calendar.example/flaky/team.ics?key=flak-0002";
  const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

  beforeAll(async () => {
    const l = await linked("alex", "eli", url, baseFeed(), "team", "Flaky calendar");
    id = l.id;
    s = l.server;
  });

  it("a failed refresh keeps every event, records the reason in plain words and backs off 6, 12, 24 hours", async () => {
    const before = await events(id);
    s.feeds[url] = { ok: false, reason: "http_status", status: 503, requests: 1 };
    const r1 = await refreshOne(db, (await linkRow(id))!, { fetcher: s.fetcher, key: KEY, now: at(0) });
    expect(r1).toEqual({ ok: false, message: "The calendar's server had a problem. It will be tried again later.", requests: 1 });
    let row = (await linkRow(id))!;
    expect(row).toMatchObject({ consecutiveFailures: 1, lastError: "The calendar's server had a problem. It will be tried again later.", status: "active" });
    expect(row.backoffUntil!.getTime()).toBe(at(linkBackoffMinutes(1)).getTime());
    expect(row.backoffUntil!.getTime() - at(0).getTime()).toBe(6 * 3_600_000);
    expect(await events(id)).toEqual(before);

    s.feeds[url] = { ok: false, reason: "timeout", requests: 1 };
    await refreshOne(db, (await linkRow(id))!, { fetcher: s.fetcher, key: KEY, now: at(400) });
    row = (await linkRow(id))!;
    expect(row.consecutiveFailures).toBe(2);
    expect(row.lastError).toBe("The calendar took longer than 10 seconds to answer.");
    expect(row.backoffUntil!.getTime() - at(400).getTime()).toBe(12 * 3_600_000);

    s.feeds[url] = "<html>login</html>";
    await refreshOne(db, (await linkRow(id))!, { fetcher: s.fetcher, key: KEY, now: at(1200) });
    row = (await linkRow(id))!;
    expect(row.consecutiveFailures).toBe(3);
    expect(row.backoffUntil!.getTime() - at(1200).getTime()).toBe(24 * 3_600_000);
    expect(await events(id)).toEqual(before);

    // The page shows the reason and when it will be tried again. Only the first failure of a run is audited.
    const [view] = await linksForAthlete(db, V.alex, ctx.athletes.eli, at(1201));
    expect(view.lastError).toMatch(/did not return a calendar/);
    expect(view.retryAt!.getTime()).toBe(row.backoffUntil!.getTime());
    expect((await audits(id)).filter((a) => a.action === "anywhere.calendar_link.refresh_failed")).toHaveLength(1);
  });

  it("the nightly job leaves a link alone while it is backing off, and picks it up afterwards", async () => {
    const row = (await linkRow(id))!;
    const during = new Date(row.backoffUntil!.getTime() - 60_000);
    const calls = s.calls.length;
    const skipped = await runCalendarRefresh(db, ctx.orgId, { fetcher: s.fetcher, key: KEY, now: during });
    expect(s.calls.slice(calls).includes(url)).toBe(false);
    expect("linksDue" in skipped).toBe(true);

    s.feeds[url] = baseFeed();
    const after = new Date(row.backoffUntil!.getTime() + 60_000);
    await runCalendarRefresh(db, ctx.orgId, { fetcher: s.fetcher, key: KEY, now: after });
    expect(s.calls.slice(calls).includes(url)).toBe(true);
    expect(await linkRow(id)).toMatchObject({ consecutiveFailures: 0, lastError: null, backoffUntil: null });
    // Coming back after failures is audited once.
    expect((await audits(id)).filter((a) => a.action === "anywhere.calendar_link.refresh")).toHaveLength(1);
  });

  it("an address that can no longer be decrypted is reported, not fetched", async () => {
    const otherKey = calendarLinkKey(randomBytes(32).toString("base64"))!;
    const calls = s.calls.length;
    const r = await refreshOne(db, (await linkRow(id))!, { fetcher: s.fetcher, key: otherKey, now: at(0) });
    expect(r).toMatchObject({ ok: false, requests: 0 });
    expect(r.ok === false && r.message).toMatch(/stored address could not be read/);
    expect(s.calls.length).toBe(calls);
    // Put the link back in a clean state for the next tests.
    await db.update(anywhereCalendarLinks).set({ consecutiveFailures: 0, lastError: null, backoffUntil: null, lastManualRefreshAt: null }).where(eq(anywhereCalendarLinks.id, id));
  });

  it(`"Refresh now" works once per link every ${MANUAL_REFRESH_MINUTES} minutes`, async () => {
    const opts = (minutes: number) => ({ fetcher: s.fetcher, key: KEY, now: at(minutes) });
    await expect(refreshLinkNow(db, V.chris, id, opts(0))).rejects.toThrow(AuthzError);
    await expect(refreshLinkNow(db, V.alex, id, { fetcher: s.fetcher, key: null })).rejects.toThrow(/not set up/);
    const calls = s.calls.length;
    expect(await refreshLinkNow(db, V.alex, id, opts(0))).toMatchObject({ ok: true, athleteId: ctx.athletes.eli });
    await expect(refreshLinkNow(db, V.alex, id, opts(1))).rejects.toThrow(/again in 9 minutes/);
    await expect(refreshLinkNow(db, V.jordan, id, opts(MANUAL_REFRESH_MINUTES - 1))).rejects.toThrow(/again in 1 minute\./);
    expect(s.calls.length).toBe(calls + 1);
    const [view] = await linksForAthlete(db, V.alex, ctx.athletes.eli, at(2));
    expect(view.canRefreshAt!.getTime()).toBe(at(MANUAL_REFRESH_MINUTES).getTime());
    expect(await refreshLinkNow(db, V.alex, id, opts(MANUAL_REFRESH_MINUTES))).toMatchObject({ ok: true });
    expect(s.calls.length).toBe(calls + 2);
    // The limit is taken before the fetch, so a failing calendar cannot be hammered either.
    s.feeds[url] = { ok: false, reason: "unreachable", requests: 1 };
    expect(await refreshLinkNow(db, V.alex, id, opts(30))).toMatchObject({ ok: false });
    await expect(refreshLinkNow(db, V.alex, id, opts(31))).rejects.toThrow(/just refreshed/);
    s.feeds[url] = baseFeed();
  });

  it(`an athlete can have at most ${MAX_LINKS_PER_ATHLETE} linked calendars`, async () => {
    const many = server({});
    for (let i = 0; i < MAX_LINKS_PER_ATHLETE; i++) {
      const u = `https://calendar.example/cap/${i}.ics`;
      many.feeds[u] = cal(one(`cap-${i}`, "Practice", SOON));
      await stageLink(db, V.dana, { athleteId: ctx.athletes.dana, label: `Calendar ${i + 1}`, content: "mixed", url: u }, { fetcher: many.fetcher, key: KEY, now: NOW });
    }
    many.feeds["https://calendar.example/cap/extra.ics"] = cal(one("cap-x", "Practice", SOON));
    const calls = many.calls.length;
    await expect(stageLink(db, V.dana, { athleteId: ctx.athletes.dana, label: "One too many", content: "mixed", url: "https://calendar.example/cap/extra.ics" }, { fetcher: many.fetcher, key: KEY, now: NOW })).rejects.toThrow(/up to 6 linked calendars/);
    // Refused before the calendar was fetched.
    expect(many.calls.length).toBe(calls);
    // Pending previews count toward the cap, and removing one frees a place.
    const [first] = await linksForAthlete(db, V.dana, ctx.athletes.dana, NOW);
    await db.transaction((tx) => discardLinkPreview(tx, V.dana, first.id));
    await stageLink(db, V.dana, { athleteId: ctx.athletes.dana, label: "Fits now", content: "mixed", url: "https://calendar.example/cap/extra.ics" }, { fetcher: many.fetcher, key: KEY, now: NOW });
    expect(await linksForAthlete(db, V.dana, ctx.athletes.dana, NOW)).toHaveLength(MAX_LINKS_PER_ATHLETE);
  });
});

describe("replacing and removing a link", () => {
  let id = "";
  let s: ReturnType<typeof server>;
  const url = "https://calendar.example/replace/old.ics?key=old-AAAA";
  const newUrl = "https://calendar.example/replace/new.ics?key=new-BBBB";

  beforeAll(async () => {
    const l = await linked("chris", "ava", url, baseFeed(), "team", "Ava team");
    id = l.id;
    s = l.server;
  });

  it("rename and change what it holds: audited with before and after", async () => {
    await expect(db.transaction((tx) => updateLink(tx, V.alex, { linkId: id, label: "Hijack", content: "team" }))).rejects.toThrow(AuthzError);
    const row = await db.transaction((tx) => updateLink(tx, V.chris, { linkId: id, label: "Ava school team", content: "mixed" }));
    expect(row).toMatchObject({ label: "Ava school team", content: "mixed" });
    const a = (await audits(id)).find((x) => x.action === "anywhere.calendar_link.update")!;
    expect(a.before).toEqual({ label: "Ava team", content: "team" });
    expect(a.after).toEqual({ label: "Ava school team", content: "mixed" });
  });

  it("a replacement address is previewed first; the old one stays in use until it is confirmed", async () => {
    s.feeds[newUrl] = cal(one("n-1", "Game vs Sample Opponent", SOON, "090000", "103000"), one("u-far", "Team meeting practice", LATER));
    await expect(stageReplacement(db, V.alex, { linkId: id, url: newUrl }, { fetcher: s.fetcher, key: KEY, now: NOW })).rejects.toThrow(AuthzError);
    await expect(stageReplacement(db, V.chris, { linkId: id, url: "https://10.0.0.1/x.ics" }, { fetcher: s.fetcher, key: KEY, now: NOW })).rejects.toThrow(UserError);
    await stageReplacement(db, V.chris, { linkId: id, url: newUrl }, { fetcher: s.fetcher, key: KEY, now: NOW });
    let row = (await linkRow(id))!;
    expect(decryptLinkUrl(row.urlEnc!, KEY, id)).toBe(url);
    expect(decryptLinkUrl(row.pendingUrlEnc!, KEY, id)).toBe(newUrl);
    expect(row).toMatchObject({ status: "active", urlTail: "AAAA", pendingUrlTail: "BBBB" });
    const [view] = await linksForAthlete(db, V.chris, ctx.athletes.ava, NOW);
    expect(view).toMatchObject({ tail: "AAAA", status: "active" });
    expect(view.preview).toMatchObject({ replacing: true, tail: "BBBB", total: 2 });
    expect(await events(id)).toHaveLength(4);

    const res = await db.transaction((tx) => confirmLink(tx, V.chris, id, NOW));
    // u-far is in both; the new game is added; the old game goes; the weekly practice is ended; the past scrimmage stays as history.
    expect(res).toMatchObject({ added: 1, removed: 2 });
    row = (await linkRow(id))!;
    expect(decryptLinkUrl(row.urlEnc!, KEY, id)).toBe(newUrl);
    expect(row).toMatchObject({ urlTail: "BBBB", pendingUrlEnc: null, pendingUrlTail: null, staged: null });
    const a = await audits(id);
    expect(a.map((x) => x.action)).toEqual(expect.arrayContaining(["anywhere.calendar_link.stage_replace", "anywhere.calendar_link.replace"]));
    expect(a.find((x) => x.action === "anywhere.calendar_link.replace")!.summary).toMatch(/^Replaced the address of linked calendar "Ava school team"/);
    for (const secret of ["old-AAAA", "new-BBBB", "replace/"]) expect(JSON.stringify(a)).not.toContain(secret);
  });

  it("remove: the address is erased, upcoming events go, logged days stay under the link's name, and it is audited", async () => {
    const [old] = (await events(id)).filter((e) => e.icsUid === "u-old");
    // Ava is 12 and Chris may log at home for her, so Chris answers the check.
    await db.transaction((tx) => saveAfterCheck(tx, V.chris, { eventId: old.id, occurrenceDate: AGO, participated: "yes", durationMinutes: 60, rpe: 4 }, NOW));
    await expect(db.transaction((tx) => removeLink(tx, V.alex, id))).rejects.toThrow(AuthzError);
    const res = await db.transaction((tx) => removeLink(tx, V.chris, id, NOW));
    expect(res.kept).toBe(1);
    expect(res.removed).toBeGreaterThanOrEqual(2);
    const row = (await linkRow(id))!;
    expect(row).toMatchObject({ status: "removed", urlEnc: null, pendingUrlEnc: null, staged: null, label: "Ava school team" });
    expect((await events(id)).map((e) => e.icsUid)).toEqual(["u-old"]);
    expect(await linksForAthlete(db, V.chris, ctx.athletes.ava, NOW)).toEqual([]);
    const past = await calendarForAthlete(db, V.chris, ctx.athletes.ava, addDaysYmd(TODAY, -7), addDaysYmd(TODAY, 30));
    expect(past.map((i) => [i.date, i.teamName, i.checked])).toEqual([[AGO, "Ava school team", "yes"]]);
    expect((await audits(id)).find((x) => x.action === "anywhere.calendar_link.remove")!.summary).toMatch(/1 logged days kept$/);
    // Gone for good: it cannot be refreshed, replaced or removed again, and the job skips it.
    await expect(refreshLinkNow(db, V.chris, id, { fetcher: s.fetcher, key: KEY })).rejects.toThrow(AuthzError);
    await expect(db.transaction((tx) => removeLink(tx, V.chris, id))).rejects.toThrow(AuthzError);
    expect(await refreshOne(db, row, { fetcher: s.fetcher, key: KEY })).toMatchObject({ ok: false, requests: 0 });
  });

  it("a link with nothing logged disappears completely", async () => {
    const l = await linked("chris", "ava", "https://calendar.example/replace/clean.ics", cal(one("c-1", "Practice", SOON)), "mixed", "Clean");
    const res = await db.transaction((tx) => removeLink(tx, V.chris, l.id, NOW));
    expect(res).toMatchObject({ kept: 0, removed: 1 });
    expect(await linkRow(l.id)).toBeUndefined();
    expect(await events(l.id)).toEqual([]);
  });

  it("linking the same calendar again takes the logged day back: no second event, no second check for that day", async () => {
    const [removed] = await db.select().from(anywhereCalendarLinks).where(and(eq(anywhereCalendarLinks.athleteId, ctx.athletes.ava), eq(anywhereCalendarLinks.status, "removed")));
    const [kept] = await events(removed.id);
    expect(kept.icsUid).toBe("u-old");
    const l = await linked("chris", "ava", "https://calendar.example/team/again.ics", cal(one("u-old", "Scrimmage practice", AGO), one("u-next", "Team practice", SOON)), "team", "Ava team again");
    // One event was new. The day that already has a check kept its event, now under the new link.
    expect(l.counts).toMatchObject({ added: 1, removed: 0 });
    const now = await events(l.id);
    expect(now.map((e) => e.icsUid)).toEqual(["u-next", "u-old"]);
    expect(now.find((e) => e.icsUid === "u-old")!.id).toBe(kept.id);
    // The removed link was only the label of that day, so it is gone now.
    expect(await linkRow(removed.id)).toBeUndefined();
    const days = await calendarForAthlete(db, V.chris, ctx.athletes.ava, addDaysYmd(TODAY, -7), addDaysYmd(TODAY, 30));
    expect(days.filter((i) => i.date === AGO).map((i) => [i.teamName, i.checked])).toEqual([["Ava team again", "yes"]]);
    await db.transaction((tx) => removeLink(tx, V.chris, l.id, NOW));
  });
});

describe("the nightly job", () => {
  it("is registered with the nightly jobs, the job handlers and the Settings screen", async () => {
    expect(CALENDAR_REFRESH_JOB).toBe("anywhere.calendar.refresh.nightly");
    expect(NIGHTLY_JOB_TYPES).toContain(CALENDAR_REFRESH_JOB);
    expect(Object.keys(scheduledJobHandlers(db))).toContain(CALENDAR_REFRESH_JOB);
    expect(Object.keys(jobHandlers)).toContain(CALENDAR_REFRESH_JOB);
    const entry = SCHEDULED_JOBS.find((j) => j.type === CALENDAR_REFRESH_JOB)!;
    expect(entry).toMatchObject({ label: "Linked calendars" });
    expect(`${entry.does} ${entry.schedule}`).not.toContain("—");
    const status = await scheduledJobStatus(db, V.rod);
    expect(status.map((x) => x.type)).toContain(CALENDAR_REFRESH_JOB);
    expect(summarizeResult({ date: TODAY, linksDue: 3, linksRefreshed: 2, linksNotRead: 1, eventsAdded: 4, eventsUpdated: 0, eventsRemoved: 1, calendarRequests: 3, linksLeft: 0, previewsCleared: 0 })).toMatch(/3 .*2 .*1 /);
  });

  it("is put on the queue once per organization per local day, after 2:00 AM", async () => {
    await db
      .transaction(async (tx) => {
        const mine = async () => (await tx.select().from(jobs).where(and(eq(jobs.orgId, ctx.orgId), eq(jobs.type, CALENDAR_REFRESH_JOB), like(jobs.dedupeKey, "%:2031-07-09")))).length;
        await enqueueScheduledJobs(tx, new Date("2031-07-09T05:30:00Z"));
        expect(await mine()).toBe(0);
        await enqueueScheduledJobs(tx, new Date("2031-07-09T06:05:00Z"));
        await enqueueScheduledJobs(tx, new Date("2031-07-09T15:00:00Z"));
        expect(await mine()).toBe(1);
        throw new Error("rollback");
      })
      .catch((e) => {
        if ((e as Error).message !== "rollback") throw e;
      });
  });

  it("refreshes due links stalest first, stops at the request cap and queues the rest", async () => {
    const s = server({});
    const ids: string[] = [];
    for (const [i, who] of (["rod", "rod", "rod"] as const).entries()) {
      const u = `https://calendar.example/job/${i}.ics?key=job-000${i}`;
      const l = await linked(who, ["zoe", "ethan", "sofia"][i], u, cal(one(`j-${i}`, "Practice", SOON)), "mixed", `Job ${i}`);
      s.feeds[u] = cal(one(`j-${i}`, "Practice", SOON), one(`j-${i}-b`, "Game vs Sample Opponent", LATER));
      ids.push(l.id);
    }
    // Make exactly these three due, with a known order; everything else in the organization is fresh.
    await db.update(anywhereCalendarLinks).set({ lastFetchedAt: NOW }).where(eq(anywhereCalendarLinks.orgId, ctx.orgId));
    const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);
    await db.update(anywhereCalendarLinks).set({ lastFetchedAt: hoursAgo(REFRESH_EVERY_HOURS + 5) }).where(eq(anywhereCalendarLinks.id, ids[1]));
    await db.update(anywhereCalendarLinks).set({ lastFetchedAt: hoursAgo(REFRESH_EVERY_HOURS + 3) }).where(eq(anywhereCalendarLinks.id, ids[2]));
    await db.update(anywhereCalendarLinks).set({ lastFetchedAt: hoursAgo(REFRESH_EVERY_HOURS + 1) }).where(eq(anywhereCalendarLinks.id, ids[0]));
    // One link that was fetched 19 hours ago is not due yet.
    expect(REFRESH_EVERY_HOURS).toBe(20);
    expect(MAX_REQUESTS_PER_RUN).toBe(120);

    const r1 = await runCalendarRefresh(db, ctx.orgId, { fetcher: s.fetcher, key: KEY, now: NOW, maxRequests: 2 });
    expect(r1).toMatchObject({ linksDue: 3, linksRefreshed: 2, linksNotRead: 0, eventsAdded: 2, calendarRequests: 2, linksLeft: 1 });
    expect(s.calls).toEqual(["https://calendar.example/job/1.ics?key=job-0001", "https://calendar.example/job/2.ics?key=job-0002"]);
    const more = await db.select().from(jobs).where(and(eq(jobs.orgId, ctx.orgId), eq(jobs.type, CALENDAR_REFRESH_JOB), like(jobs.dedupeKey, "%:more:1")));
    // Taken off the shared queue straight away: other suites run the job worker against the same database.
    await db.delete(jobs).where(and(eq(jobs.orgId, ctx.orgId), eq(jobs.type, CALENDAR_REFRESH_JOB)));
    expect(more).toHaveLength(1);
    expect(more[0].payload).toMatchObject({ orgId: ctx.orgId, continuation: 1 });

    // The continuation does the one that was left, and a third run finds nothing due.
    const r2 = await runCalendarRefresh(db, ctx.orgId, { fetcher: s.fetcher, key: KEY, now: NOW, maxRequests: 2, continuation: 1 });
    expect(r2).toMatchObject({ linksDue: 1, linksRefreshed: 1, linksLeft: 0 });
    const r3 = await runCalendarRefresh(db, ctx.orgId, { fetcher: s.fetcher, key: KEY, now: NOW });
    expect(r3).toMatchObject({ linksDue: 0, linksRefreshed: 0, calendarRequests: 0 });
    expect(s.calls).toHaveLength(3);
    await db.delete(jobs).where(and(eq(jobs.orgId, ctx.orgId), eq(jobs.type, CALENDAR_REFRESH_JOB)));
  });

  it("one link failing never stops the others, and another organization's links are never touched", async () => {
    const mineUrl = "https://calendar.example/job/mine.ics";
    const theirsUrl = "https://calendar.example/job/theirs.ics";
    const s = server({ [theirsUrl]: cal(one("t-1", "Practice", SOON)) });
    const theirs = await stageLink(db, V.otherOwner, { athleteId: other.athletes.maya, label: "Theirs", content: "mixed", url: theirsUrl }, { fetcher: s.fetcher, key: KEY, now: NOW });
    await db.transaction((tx) => confirmLink(tx, V.otherOwner, theirs.id, NOW));
    const good = await linked("rod", "liam", mineUrl, cal(one("m-1", "Practice", SOON)), "mixed", "Mine");
    const bad = await linked("rod", "mason", "https://calendar.example/job/bad.ics", cal(one("b-1", "Practice", SOON)), "mixed", "Bad");
    await db.update(anywhereCalendarLinks).set({ lastFetchedAt: NOW }).where(eq(anywhereCalendarLinks.orgId, ctx.orgId));
    const old = new Date(NOW.getTime() - 48 * 3_600_000);
    await db.update(anywhereCalendarLinks).set({ lastFetchedAt: old }).where(sql`${anywhereCalendarLinks.id} in (${good.id}, ${bad.id}, ${theirs.id})`);
    const thrower: CalendarFetcher = async (url) => {
      s.calls.push(url);
      if (url.includes("bad")) throw new Error(`boom while fetching ${url}`);
      return { ok: true, text: cal(one("m-1", "Practice", SOON), one("m-2", "Practice", LATER)), requests: 1 };
    };
    s.calls.length = 0;
    const r = await runCalendarRefresh(db, ctx.orgId, { fetcher: thrower, key: KEY, now: NOW });
    expect(r).toMatchObject({ linksDue: 2, linksRefreshed: 1, linksNotRead: 1, eventsAdded: 1 });
    expect(s.calls.some((c) => c === theirsUrl)).toBe(false);
    expect((await linkRow(theirs.id))!.lastFetchedAt!.getTime()).toBe(old.getTime());
    // The failure is stored in plain words, without the address or the thrown text.
    const failed = (await linkRow(bad.id))!;
    expect(failed).toMatchObject({ consecutiveFailures: 1, lastError: "The calendar could not be reached." });
    expect(JSON.stringify(await audits(bad.id))).not.toContain("bad.ics");
  });

  it("does nothing useful without a key, and says so; throws away previews nobody confirmed", async () => {
    const s = server({ "https://calendar.example/job/stale.ics": cal(one("s-1", "Practice", SOON)) });
    const stale = await stageLink(db, V.rod, { athleteId: ctx.athletes.jackson, label: "Stale preview", content: "mixed", url: "https://calendar.example/job/stale.ics" }, { fetcher: s.fetcher, key: KEY, now: NOW });
    const fresh = await stageLink(db, V.rod, { athleteId: ctx.athletes.jackson, label: "Fresh preview", content: "mixed", url: "https://calendar.example/job/stale.ics" }, { fetcher: s.fetcher, key: KEY, now: NOW });
    await db.update(anywhereCalendarLinks).set({ updatedAt: new Date(NOW.getTime() - (PENDING_PREVIEW_HOURS + 1) * 3_600_000) }).where(eq(anywhereCalendarLinks.id, stale.id));
    await db.update(anywhereCalendarLinks).set({ lastFetchedAt: new Date(NOW.getTime() - 72 * 3_600_000) }).where(and(eq(anywhereCalendarLinks.orgId, ctx.orgId), eq(anywhereCalendarLinks.status, "active")));
    const calls = s.calls.length;
    const r = await runCalendarRefresh(db, ctx.orgId, { fetcher: s.fetcher, key: null, now: NOW });
    expect(r).toEqual({ skipped: "calendar links are not set up on this server (CALENDAR_TOKEN_KEY)" });
    expect(s.calls.length).toBe(calls);
    expect(await linkRow(stale.id)).toBeUndefined();
    expect(await linkRow(fresh.id)).toBeDefined();
    await expect(runCalendarRefresh(db, "00000000-0000-4000-8000-000000000000", { fetcher: s.fetcher, key: KEY })).resolves.toEqual({ skipped: "organization not found" });
  });

  it("only an owner or admin can run it by hand from Settings", async () => {
    for (const who of ["erin", "marcus", "alex", "maya"]) await expect(runScheduledJobNow(db, V[who], CALENDAR_REFRESH_JOB)).rejects.toThrow(AuthzError);
  });
});

describe("how many addresses one person may have fetched for a preview", () => {
  it("allows the hourly number, refuses the next, counts each person separately and starts again after an hour", () => {
    const t0 = Date.now();
    for (let i = 0; i < PREVIEW_FETCHES_PER_HOUR; i++) expect(previewFetchAllowed("person-a", t0 + i)).toBe(true);
    expect(previewFetchAllowed("person-a", t0 + 60_000)).toBe(false);
    expect(previewFetchAllowed("person-b", t0 + 60_000)).toBe(true);
    expect(previewFetchAllowed("person-a", t0 + 3_600_000)).toBe(true);
  });

  it("is checked before a real address is opened, and never for an injected fetcher", async () => {
    // The other organization's owner and athlete: no links yet, so the per-athlete cap is not what answers.
    const who = V.otherOwner;
    const athleteId = other.athletes.eli;
    const raw = { athleteId, label: "Club", content: "team", url: "https://calendars.sample-club.org/team.ics?key=tok-1" };
    const rows = async () => (await db.select().from(anywhereCalendarLinks).where(eq(anywhereCalendarLinks.athleteId, athleteId))).length;
    const before = await rows();
    expect(before).toBeLessThan(MAX_LINKS_PER_ATHLETE);
    // Use up this person's allowance for the hour.
    while (previewFetchAllowed(who.userId)) { /* counting */ }
    // No fetcher injected: this is the path a pasted link takes. It stops at the limit, before the fetcher is reached.
    await expect(stageLink(db, who, raw, { key: KEY })).rejects.toThrow(/last hour/);
    await expect(stageLink(db, who, raw, { key: KEY })).rejects.toThrow(UserError);
    expect(await rows()).toBe(before);
    // An injected fetcher never reaches the network, so it is not limited.
    const s = server({ [raw.url]: baseFeed() });
    const staged = await stageLink(db, who, raw, { fetcher: s.fetcher, key: KEY, now: NOW });
    expect(s.calls).toEqual([raw.url]);
    await db.transaction((tx) => discardLinkPreview(tx, who, staged.id));
    expect(await rows()).toBe(before);
  });
});
