/**
 * School calendars: days off by school, so an athlete's calendar can say "No school: Fall break".
 *
 * Where dates come from. Only two places, and both have a person behind them:
 *   1. A staff member types a date range (most districts publish a PDF, not a feed).
 *   2. A staff member pastes the school's calendar feed. The feed is read with the SAME safe
 *      fetcher and bounded parser as an athlete's linked calendar (`fetchCalendarWindow`). Every
 *      all-day event is held unconfirmed; titles that look like days off are suggested. Nothing
 *      from a feed is shown to anyone outside the settings screen until a staff member confirms
 *      it. A later refresh updates the dates of confirmed feed periods and puts new look-alikes
 *      in the review list. It never publishes a period by itself and never touches a typed one.
 * No school's dates are written anywhere in the code, the seed or the tests.
 *
 * Who may do what (all through src/lib/authz/policy.ts):
 *   - Shared calendars are kept by staff with `schedule.manage` (owner, admin, operations).
 *   - Staff with `reports.operational` can read the upcoming-breaks list (counts only).
 *   - An athlete's schools are picked by whoever may edit that athlete's season
 *     (`canEditSeason`), and seen by whoever may see the season (`canSeeSeason`).
 *   - "My school isn't listed": the same people can type ranges that apply to that athlete only.
 *
 * What a school day off means for training: nothing by itself. It is never a rest day and never
 * rules a day out. The one effect is on the optional owner rule "on school days, do not recommend
 * sessions that start before HH:MM" (src/lib/anywhere/recommend.ts), which a confirmed break or
 * no-school day lifts for that athlete.
 */
import { randomUUID } from "node:crypto";
import { and, asc, eq, gte, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { DB, Tx } from "@/db";
import { athleteSchoolCalendars, athleteSchoolPeriods, athletes, organizations, schoolCalendarPeriods, schoolCalendars, SCHOOL_KINDS, SCHOOL_PERIOD_TYPES, type IcsStagedEvent, type SchoolKind, type SchoolPeriodType } from "@/db/schema";
import { UserError } from "@/lib/actions";
import { audit, type AuditActor } from "@/lib/audit";
import { AuthzError, assertCan, can, isStaff, type Viewer } from "@/lib/authz/policy";
import { addDaysYmd, DEFAULT_TZ, daysBetween, isoWeekday, localYmd } from "@/lib/time";
import { reviewerFirstNames } from "./after-check";
import { maskCalendarUrl } from "./calendar-fetch";
import { checkedUrl, decryptLinkUrl, encryptLinkUrl, fetchCalendarWindow, fetcherOf, keyOf, MANUAL_REFRESH_MINUTES, REFRESH_EVERY_HOURS, type LinkDeps } from "./calendar-links";
import { actorOf, anywhereAccess, ymd } from "./common";

export const SCHOOL_KIND_LABEL: Record<SchoolKind, string> = { k12: "School or school district (K to 12)", college: "College or university", other: "Other" };
export const SCHOOL_KIND_SHORT: Record<SchoolKind, string> = { k12: "K to 12", college: "College", other: "Other" };
export const SCHOOL_PERIOD_LABEL: Record<SchoolPeriodType, string> = { break: "Break", no_school: "No school", early_release: "Early release", other: "Other" };

/** Longest stretch one period may cover, first and last day included. */
export const SCHOOL_PERIOD_MAX_DAYS = 121;
export const MAX_SCHOOLS_PER_ATHLETE = 4;
export const MAX_OWN_PERIODS_PER_ATHLETE = 30;
export const MAX_PERIODS_PER_SCHOOL = 300;
/** How far a school feed is read: a school year ahead, a month back. */
export const SCHOOL_FEED_PAST_DAYS = 30;
export const SCHOOL_FEED_FUTURE_DAYS = 400;
export const SCHOOL_FEED_MAX_REQUESTS_PER_RUN = 30;
export const UPCOMING_BREAK_WEEKS = 8;
const FEED_OUTSIDE_WARNING = "Events more than 30 days back or more than 13 months ahead were left out.";

export type SchoolCalendar = typeof schoolCalendars.$inferSelect;
export type SchoolPeriod = typeof schoolCalendarPeriods.$inferSelect;
export type AthleteSchoolPeriod = typeof athleteSchoolPeriods.$inferSelect;

const SYSTEM_ACTOR = (orgId: string): AuditActor => ({ orgId, actorUserId: null, actorRole: "system" });
const range = (a: string, b: string) => (a === b ? a : `${a} to ${b}`);

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * Does a feed title look like a day off? Only a suggestion for the staff member reviewing the
 * feed. An e-learning or remote day is a school day, so it is never suggested.
 */
export function suggestSchoolPeriodType(title: string | null): SchoolPeriodType | null {
  const t = (title ?? "").toLowerCase();
  if (!t.trim()) return null;
  if (/e-?learning|remote learning|virtual (learning|day)|asynchronous/.test(t)) return null;
  if (/early (release|dismissal)|half[- ]day|minimum day|early out/.test(t)) return "early_release";
  if (/\bbreak\b|\brecess\b|\bvacation\b|intersession/.test(t)) return "break";
  if (/no school|no classes|no students|\bclosed\b|\bholiday\b|teacher work ?day|in-?service|professional development|staff development|records day/.test(t)) return "no_school";
  return null;
}

/** A span of school days off as it applies to one athlete. `shared` false = typed for this athlete only. */
export type SchoolSpan = { key: string; label: string; type: SchoolPeriodType; school: string; startDate: string; endDate: string; shared: boolean };
/** What one calendar day shows. */
export type SchoolDayNote = { key: string; type: SchoolPeriodType; label: string; school: string; text: string };

const isDayOff = (t: SchoolPeriodType) => t === "break" || t === "no_school";

/** The banner text for one span: always words, never colour alone. */
export function schoolSpanText(s: Pick<SchoolSpan, "label" | "type" | "school">): string {
  const plain = s.label.trim();
  if (s.type === "early_release") return /^early (release|dismissal)$/i.test(plain) ? `Early release (${s.school})` : `Early release: ${plain} (${s.school})`;
  if (s.type === "other") return `${plain} (${s.school})`;
  return /^no school$/i.test(plain) ? `No school (${s.school})` : `No school: ${plain} (${s.school})`;
}

/** Pure: what a list of spans says about one date. */
export function schoolNotesOn(spans: readonly SchoolSpan[], date: string): SchoolDayNote[] {
  return spans.filter((s) => s.startDate <= date && s.endDate >= date).map((s) => ({ key: `${s.key}:${date}`, type: s.type, label: s.label, school: s.school, text: schoolSpanText(s) }));
}

/** Pure: the dates in a range that are confirmed days off (break or no school), with the label that says why. */
export function schoolDaysOff(spans: readonly SchoolSpan[], from: string, to: string): { date: string; label: string }[] {
  const out = new Map<string, string>();
  for (const s of spans) {
    if (!isDayOff(s.type)) continue;
    for (let d = s.startDate < from ? from : s.startDate; d <= s.endDate && d <= to; d = addDaysYmd(d, 1)) if (!out.has(d)) out.set(d, s.label);
  }
  return [...out].map(([date, label]) => ({ date, label })).sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Pure: a short text tag for a Monday-to-Sunday week that contains school days off, or null.
 * Counts Monday to Friday only: weekends are not school days.
 */
export function weekSchoolTag(spans: readonly SchoolSpan[], weekStart: string): string | null {
  const weekEnd = addDaysYmd(weekStart, 4);
  const days = schoolDaysOff(spans, weekStart, weekEnd).filter((d) => isoWeekday(d.date) <= 5);
  if (!days.length) return null;
  const labels = [...new Set(days.map((d) => d.label))];
  return `No school: ${labels.slice(0, 2).join(", ")}${labels.length > 2 ? " and more" : ""} (${days.length} ${days.length === 1 ? "day" : "days"})`;
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

const httpsPage = z.preprocess(
  (x) => (typeof x === "string" && x.trim() === "" ? null : x),
  z
    .string()
    .trim()
    .max(500)
    .refine((u) => {
      try {
        return new URL(u).protocol === "https:";
      } catch {
        return false;
      }
    }, "Use a full link that starts with https://")
    .nullable()
    .optional(),
);

export const schoolCalendarInput = z.object({
  name: z.string().trim().min(1, "Give the school a name").max(80),
  kind: z.enum(SCHOOL_KINDS),
  schoolYear: z.string().trim().min(1, "Say which school year, for example 2026-27").max(20),
  sourcePageUrl: httpsPage,
});

const periodFields = {
  label: z.string().trim().min(1, "Say what it is, for example Fall break").max(80),
  type: z.enum(SCHOOL_PERIOD_TYPES),
  startDate: ymd,
  endDate: ymd,
};
function checkDates(startDate: string, endDate: string) {
  if (Number.isNaN(Date.parse(`${startDate}T00:00:00Z`)) || Number.isNaN(Date.parse(`${endDate}T00:00:00Z`))) throw new UserError("Use valid dates.", { startDate: "Use a valid date" });
  if (endDate < startDate) throw new UserError("The last day cannot be before the first day.", { endDate: "On or after the first day" });
  if (daysBetween(startDate, endDate) + 1 > SCHOOL_PERIOD_MAX_DAYS) throw new UserError(`One entry can cover up to ${SCHOOL_PERIOD_MAX_DAYS} days. Split a longer stretch in two.`, { endDate: "Too long" });
}
export const schoolPeriodInput = z.object({ calendarId: z.string().uuid(), ...periodFields });
export const ownPeriodInput = z.object({ athleteId: z.string().uuid(), schoolName: z.string().trim().min(1, "Name the school").max(80), ...periodFields });

// ---------------------------------------------------------------------------
// Shared calendars: staff
// ---------------------------------------------------------------------------

export const canManageSchools = (v: Viewer) => isStaff(v) && can(v, "schedule.manage");
function requireManage(v: Viewer) {
  if (!isStaff(v)) throw new AuthzError();
  assertCan(v, "schedule.manage");
}

async function calendarForManage(tx: Tx, v: Viewer, calendarId: string, lock = false): Promise<SchoolCalendar> {
  requireManage(v);
  const q = tx.select().from(schoolCalendars).where(and(eq(schoolCalendars.id, calendarId), eq(schoolCalendars.orgId, v.orgId)));
  const [row] = lock ? await q.for("update") : await q;
  if (!row) throw new AuthzError("School calendar not found.");
  return row;
}

async function nameTaken(tx: Tx, orgId: string, name: string, schoolYear: string, exceptId?: string) {
  const rows = await tx
    .select({ id: schoolCalendars.id })
    .from(schoolCalendars)
    .where(and(eq(schoolCalendars.orgId, orgId), sql`lower(${schoolCalendars.name}) = ${name.toLowerCase()}`, eq(schoolCalendars.schoolYear, schoolYear)));
  return rows.some((r) => r.id !== exceptId);
}

export async function createSchoolCalendar(tx: Tx, v: Viewer, raw: unknown): Promise<SchoolCalendar> {
  requireManage(v);
  const input = schoolCalendarInput.parse(raw);
  if (await nameTaken(tx, v.orgId, input.name, input.schoolYear)) throw new UserError("That school already has a calendar for that school year.", { name: "Already on the list" });
  const [row] = await tx
    .insert(schoolCalendars)
    .values({ orgId: v.orgId, name: input.name, kind: input.kind, schoolYear: input.schoolYear, sourcePageUrl: input.sourcePageUrl ?? null, createdBy: v.userId })
    .returning();
  await audit(tx, actorOf(v), "anywhere.school_calendar.create", "school_calendar", row.id, { summary: `Added school calendar "${row.name}" (${row.schoolYear})`, after: { name: row.name, kind: row.kind, schoolYear: row.schoolYear } });
  return row;
}

export async function updateSchoolCalendar(tx: Tx, v: Viewer, raw: unknown): Promise<SchoolCalendar> {
  const input = schoolCalendarInput.extend({ calendarId: z.string().uuid() }).parse(raw);
  const cur = await calendarForManage(tx, v, input.calendarId, true);
  if (await nameTaken(tx, v.orgId, input.name, input.schoolYear, cur.id)) throw new UserError("Another calendar already has that name and school year.", { name: "Already on the list" });
  const [row] = await tx
    .update(schoolCalendars)
    .set({ name: input.name, kind: input.kind, schoolYear: input.schoolYear, sourcePageUrl: input.sourcePageUrl ?? null, updatedAt: new Date() })
    .where(eq(schoolCalendars.id, cur.id))
    .returning();
  await audit(tx, actorOf(v), "anywhere.school_calendar.update", "school_calendar", row.id, {
    summary: `Changed school calendar "${row.name}" (${row.schoolYear})`,
    before: { name: cur.name, kind: cur.kind, schoolYear: cur.schoolYear, sourcePageUrl: cur.sourcePageUrl },
    after: { name: row.name, kind: row.kind, schoolYear: row.schoolYear, sourcePageUrl: row.sourcePageUrl },
  });
  return row;
}

/** Archive (or bring back) a calendar. Archived: off every athlete's calendar and off the pick list. Nothing is deleted. */
export async function archiveSchoolCalendar(tx: Tx, v: Viewer, calendarId: string, archived: boolean, now = new Date()): Promise<SchoolCalendar> {
  const cur = await calendarForManage(tx, v, calendarId, true);
  if (!!cur.archivedAt === archived) return cur;
  const [row] = await tx.update(schoolCalendars).set({ archivedAt: archived ? now : null, updatedAt: now }).where(eq(schoolCalendars.id, cur.id)).returning();
  await audit(tx, actorOf(v), archived ? "anywhere.school_calendar.archive" : "anywhere.school_calendar.restore", "school_calendar", row.id, { summary: `${archived ? "Archived" : "Brought back"} school calendar "${row.name}" (${row.schoolYear})` });
  return row;
}

/** A staff member types a period. It is confirmed by that person as it is saved. */
export async function addSchoolPeriod(tx: Tx, v: Viewer, raw: unknown, now = new Date()): Promise<SchoolPeriod> {
  const input = schoolPeriodInput.parse(raw);
  checkDates(input.startDate, input.endDate);
  const cal = await calendarForManage(tx, v, input.calendarId, true);
  const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(schoolCalendarPeriods).where(and(eq(schoolCalendarPeriods.orgId, v.orgId), eq(schoolCalendarPeriods.schoolCalendarId, cal.id)));
  if (n >= MAX_PERIODS_PER_SCHOOL) throw new UserError("This calendar is full. Remove old entries first.");
  const [row] = await tx
    .insert(schoolCalendarPeriods)
    .values({ orgId: v.orgId, schoolCalendarId: cal.id, label: input.label, startDate: input.startDate, endDate: input.endDate, type: input.type, origin: "manual", confirmedBy: v.userId, confirmedAt: now, isDemo: cal.isDemo })
    .returning();
  await audit(tx, actorOf(v), "anywhere.school_period.add", "school_calendar_period", row.id, {
    summary: `Added "${row.label}" (${range(row.startDate, row.endDate)}) to ${cal.name}`,
    after: { label: row.label, type: row.type, startDate: row.startDate, endDate: row.endDate },
  });
  return row;
}

async function periodForManage(tx: Tx, v: Viewer, periodId: string): Promise<{ period: SchoolPeriod; cal: SchoolCalendar }> {
  requireManage(v);
  const [period] = await tx.select().from(schoolCalendarPeriods).where(and(eq(schoolCalendarPeriods.id, periodId), eq(schoolCalendarPeriods.orgId, v.orgId))).for("update");
  if (!period) throw new AuthzError("Entry not found.");
  return { period, cal: await calendarForManage(tx, v, period.schoolCalendarId) };
}

/**
 * Change a period. A typed one: anything. One that came from the feed: its name and type only,
 * because its dates follow the school's calendar at the next refresh.
 */
export async function updateSchoolPeriod(tx: Tx, v: Viewer, raw: unknown, now = new Date()): Promise<SchoolPeriod> {
  const input = z.object({ periodId: z.string().uuid(), ...periodFields }).parse(raw);
  const { period, cal } = await periodForManage(tx, v, input.periodId);
  if (!period.confirmedAt) throw new UserError("Confirm this entry first.");
  const dates = period.origin === "manual" ? { startDate: input.startDate, endDate: input.endDate } : { startDate: period.startDate, endDate: period.endDate };
  checkDates(dates.startDate, dates.endDate);
  const [row] = await tx.update(schoolCalendarPeriods).set({ label: input.label, type: input.type, ...dates, updatedAt: now }).where(eq(schoolCalendarPeriods.id, period.id)).returning();
  await audit(tx, actorOf(v), "anywhere.school_period.update", "school_calendar_period", row.id, {
    summary: `Changed "${row.label}" (${range(row.startDate, row.endDate)}) on ${cal.name}`,
    before: { label: period.label, type: period.type, startDate: period.startDate, endDate: period.endDate },
    after: { label: row.label, type: row.type, startDate: row.startDate, endDate: row.endDate },
  });
  return row;
}

/** Remove a period. A typed one is deleted. One from the feed is set aside, so a refresh does not bring it back. */
export async function removeSchoolPeriod(tx: Tx, v: Viewer, periodId: string, now = new Date()): Promise<void> {
  const { period, cal } = await periodForManage(tx, v, periodId);
  if (period.origin === "manual") await tx.delete(schoolCalendarPeriods).where(eq(schoolCalendarPeriods.id, period.id));
  else await tx.update(schoolCalendarPeriods).set({ confirmedBy: null, confirmedAt: null, dismissedAt: now, updatedAt: now }).where(eq(schoolCalendarPeriods.id, period.id));
  await audit(tx, actorOf(v), "anywhere.school_period.remove", "school_calendar_period", period.id, {
    summary: `Removed "${period.label}" (${range(period.startDate, period.endDate)}) from ${cal.name}`,
    before: { label: period.label, type: period.type, startDate: period.startDate, endDate: period.endDate, origin: period.origin },
  });
}

// ---------------------------------------------------------------------------
// Shared calendars: the feed
// ---------------------------------------------------------------------------

type FeedCandidate = { uid: string; label: string; startDate: string; endDate: string; type: SchoolPeriodType; suggested: boolean };

/** Pure: the all-day events of a parsed feed as candidate periods. Timed and repeating events are never days off. */
export function feedCandidates(events: readonly IcsStagedEvent[]): FeedCandidate[] {
  const out: FeedCandidate[] = [];
  for (const e of events) {
    if (e.startTimeLocal !== null || e.weekdays) continue;
    const suggestion = suggestSchoolPeriodType(e.title);
    out.push({ uid: e.uid, label: (e.title ?? "Untitled").slice(0, 80), startDate: e.startsOn, endDate: e.allDayEndsOn ?? e.startsOn, type: suggestion ?? "other", suggested: suggestion !== null });
  }
  return out;
}

export type SchoolFeedCounts = { added: number; changed: number; confirmedChanged: number; gone: number; toReview: number };

/**
 * Bring a calendar's feed rows in line with what was just read.
 *   - A row already confirmed: only its dates follow the feed. It stays confirmed.
 *   - A row waiting or set aside: its dates and name follow the feed; it stays waiting or set aside.
 *   - A new event: added unconfirmed. It is visible to nobody until a staff member confirms it.
 *   - An event that left the feed: a waiting or set-aside row is dropped; a confirmed one stays
 *     until a person removes it.
 * Typed rows are never read or written here.
 */
export async function applySchoolFeed(tx: Tx, cal: Pick<SchoolCalendar, "id" | "orgId" | "isDemo">, candidates: readonly FeedCandidate[], now: Date): Promise<SchoolFeedCounts> {
  const rows = await tx
    .select()
    .from(schoolCalendarPeriods)
    .where(and(eq(schoolCalendarPeriods.orgId, cal.orgId), eq(schoolCalendarPeriods.schoolCalendarId, cal.id), eq(schoolCalendarPeriods.origin, "feed")))
    .for("update");
  const byUid = new Map(rows.map((r) => [r.feedUid!, r]));
  const seen = new Set<string>();
  const counts: SchoolFeedCounts = { added: 0, changed: 0, confirmedChanged: 0, gone: 0, toReview: 0 };
  for (const c of candidates) {
    if (seen.has(c.uid)) continue;
    seen.add(c.uid);
    const cur = byUid.get(c.uid);
    if (!cur) {
      await tx.insert(schoolCalendarPeriods).values({ orgId: cal.orgId, schoolCalendarId: cal.id, label: c.label, startDate: c.startDate, endDate: c.endDate, type: c.type, origin: "feed", feedUid: c.uid, suggested: c.suggested, isDemo: cal.isDemo });
      counts.added++;
      continue;
    }
    const datesMoved = cur.startDate !== c.startDate || cur.endDate !== c.endDate;
    if (cur.confirmedAt) {
      if (!datesMoved) continue;
      await tx.update(schoolCalendarPeriods).set({ startDate: c.startDate, endDate: c.endDate, updatedAt: now }).where(eq(schoolCalendarPeriods.id, cur.id));
      counts.changed++;
      counts.confirmedChanged++;
    } else if (datesMoved || cur.label !== c.label || cur.suggested !== c.suggested) {
      await tx.update(schoolCalendarPeriods).set({ startDate: c.startDate, endDate: c.endDate, label: c.label, suggested: c.suggested, type: cur.dismissedAt ? cur.type : c.type, updatedAt: now }).where(eq(schoolCalendarPeriods.id, cur.id));
      counts.changed++;
    }
  }
  const gone = rows.filter((r) => !r.confirmedAt && !seen.has(r.feedUid!)).map((r) => r.id);
  if (gone.length) await tx.delete(schoolCalendarPeriods).where(and(eq(schoolCalendarPeriods.orgId, cal.orgId), inArray(schoolCalendarPeriods.id, gone)));
  counts.gone = gone.length;
  const [{ n }] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(schoolCalendarPeriods)
    .where(and(eq(schoolCalendarPeriods.orgId, cal.orgId), eq(schoolCalendarPeriods.schoolCalendarId, cal.id), eq(schoolCalendarPeriods.origin, "feed"), isNull(schoolCalendarPeriods.confirmedAt), isNull(schoolCalendarPeriods.dismissedAt), eq(schoolCalendarPeriods.suggested, true)));
  counts.toReview = n;
  return counts;
}

async function orgTz(tx: Tx | DB, orgId: string): Promise<string> {
  const [o] = await tx.select({ tz: organizations.timezone }).from(organizations).where(eq(organizations.id, orgId));
  return o?.tz || DEFAULT_TZ;
}

const readFeed = (url: string, tz: string, deps: LinkDeps, now: Date) => fetchCalendarWindow(url, tz, fetcherOf(deps), now, { pastDays: SCHOOL_FEED_PAST_DAYS, futureDays: SCHOOL_FEED_FUTURE_DAYS, outsideWarning: FEED_OUTSIDE_WARNING });

/**
 * Set (or replace) a calendar's feed address and read it once. The address goes through the same
 * checks as an athlete's link and is stored encrypted. A read that fails stores nothing. What was
 * read waits in the review list: nothing is published here.
 */
export async function setSchoolFeed(db: DB, v: Viewer, raw: { calendarId: string; url: string }, deps: LinkDeps = {}): Promise<SchoolFeedCounts & { allDay: number }> {
  requireManage(v);
  const now = deps.now ?? new Date();
  const key = keyOf(deps);
  if (!key) throw new UserError("Calendar links are not set up on this server yet. You can still type the dates in.");
  const url = checkedUrl(z.string().trim().min(1, "Paste the calendar's link").max(2_000).parse(raw.url));
  const { cal, tz } = await db.transaction(async (tx) => ({ cal: await calendarForManage(tx, v, raw.calendarId), tz: await orgTz(tx, v.orgId) }));
  const fetched = await readFeed(url.href, tz, deps, now);
  if (!fetched.ok) throw new UserError(fetched.message, { url: fetched.message });
  const candidates = feedCandidates(fetched.events);
  if (!candidates.length) throw new UserError("That calendar has no all-day events in the next 13 months, so there are no days off to read from it.", { url: "No all-day events" });
  return db.transaction(async (tx) => {
    const cur = await calendarForManage(tx, v, cal.id, true);
    const shown = maskCalendarUrl(url);
    const replaced = !!cur.feedUrlEnc;
    await tx
      .update(schoolCalendars)
      .set({ feedUrlEnc: encryptLinkUrl(url.href, key, cur.id), feedHost: shown.host, feedTail: shown.tail, lastRefreshedAt: now, lastRefreshStatus: "ok", lastRefreshMessage: null, updatedAt: now })
      .where(eq(schoolCalendars.id, cur.id));
    const counts = await applySchoolFeed(tx, cur, candidates, now);
    // The address is a secret like any calendar link: the summary names the school and the counts only.
    await audit(tx, actorOf(v), replaced ? "anywhere.school_calendar.feed_replace" : "anywhere.school_calendar.feed_set", "school_calendar", cur.id, {
      summary: `${replaced ? "Replaced" : "Linked"} the calendar feed for ${cur.name}: ${candidates.length} all-day events read, ${counts.toReview} waiting for review`,
    });
    return { ...counts, allDay: candidates.length };
  });
}

/** Take the feed off a calendar: the address is erased and unconfirmed feed rows go. Confirmed periods stay. */
export async function removeSchoolFeed(tx: Tx, v: Viewer, calendarId: string, now = new Date()): Promise<void> {
  const cur = await calendarForManage(tx, v, calendarId, true);
  if (!cur.feedUrlEnc) return;
  await tx.update(schoolCalendars).set({ feedUrlEnc: null, feedHost: null, feedTail: null, lastRefreshStatus: null, lastRefreshMessage: null, updatedAt: now }).where(eq(schoolCalendars.id, cur.id));
  await tx.delete(schoolCalendarPeriods).where(and(eq(schoolCalendarPeriods.orgId, v.orgId), eq(schoolCalendarPeriods.schoolCalendarId, cur.id), eq(schoolCalendarPeriods.origin, "feed"), isNull(schoolCalendarPeriods.confirmedAt)));
  await audit(tx, actorOf(v), "anywhere.school_calendar.feed_remove", "school_calendar", cur.id, { summary: `Removed the calendar feed from ${cur.name}. Confirmed entries were kept.` });
}

export type SchoolFeedRefresh = ({ ok: true } & SchoolFeedCounts & { requests: number }) | { ok: false; message: string; requests: number };

/** Read one calendar's feed again. Used by the nightly job and by "Refresh now". */
export async function refreshSchoolFeed(db: DB, cal: SchoolCalendar, deps: LinkDeps = {}, actor?: AuditActor): Promise<SchoolFeedRefresh> {
  const now = deps.now ?? new Date();
  const key = keyOf(deps);
  const who = actor ?? SYSTEM_ACTOR(cal.orgId);
  const failed = async (message: string, requests: number): Promise<SchoolFeedRefresh> => {
    await db.transaction(async (tx) => {
      await tx.update(schoolCalendars).set({ lastRefreshedAt: now, lastRefreshStatus: "failed", lastRefreshMessage: message.slice(0, 300), updatedAt: now }).where(and(eq(schoolCalendars.id, cal.id), eq(schoolCalendars.orgId, cal.orgId)));
      if (cal.lastRefreshStatus !== "failed") await audit(tx, who, "anywhere.school_calendar.refresh_failed", "school_calendar", cal.id, { summary: `The calendar feed for ${cal.name} could not be read: ${message}` });
    });
    return { ok: false, message, requests };
  };
  if (!cal.feedUrlEnc || cal.archivedAt) return { ok: false, message: "No feed is linked to this calendar.", requests: 0 };
  if (!key) return { ok: false, message: "Calendar links are not set up on this server.", requests: 0 };
  let url: string;
  try {
    url = decryptLinkUrl(cal.feedUrlEnc, key, cal.id);
  } catch {
    return failed("The stored address could not be read. Paste the feed link again.", 0);
  }
  const fetched = await readFeed(url, await orgTz(db, cal.orgId), deps, now);
  if (!fetched.ok) return failed(fetched.message, fetched.requests);
  const candidates = feedCandidates(fetched.events);
  const counts = await db.transaction(async (tx) => {
    const [cur] = await tx.select().from(schoolCalendars).where(and(eq(schoolCalendars.id, cal.id), eq(schoolCalendars.orgId, cal.orgId))).for("update");
    // Archived, or its feed changed or removed, while the old address was being read: leave it alone.
    if (!cur || cur.archivedAt || cur.feedUrlEnc !== cal.feedUrlEnc) return null;
    const c = await applySchoolFeed(tx, cur, candidates, now);
    await tx.update(schoolCalendars).set({ lastRefreshedAt: now, lastRefreshStatus: "ok", lastRefreshMessage: null, updatedAt: now }).where(eq(schoolCalendars.id, cur.id));
    if (c.confirmedChanged || c.added || cal.lastRefreshStatus === "failed")
      await audit(tx, who, "anywhere.school_calendar.refresh", "school_calendar", cur.id, { summary: `Read the calendar feed for ${cur.name}: ${c.confirmedChanged} confirmed ${c.confirmedChanged === 1 ? "entry" : "entries"} changed dates, ${c.added} new, ${c.toReview} waiting for review` });
    return c;
  });
  if (!counts) return { ok: false, message: "This calendar changed while its feed was being read.", requests: fetched.requests };
  return { ok: true, ...counts, requests: fetched.requests };
}

/** "Refresh now" for one school feed, at most once in ten minutes. */
export async function refreshSchoolFeedNow(db: DB, v: Viewer, calendarId: string, deps: LinkDeps = {}): Promise<SchoolFeedRefresh> {
  requireManage(v);
  const now = deps.now ?? new Date();
  if (!keyOf(deps)) throw new UserError("Calendar links are not set up on this server yet.");
  const cal = await db.transaction((tx) => calendarForManage(tx, v, calendarId));
  if (!cal.feedUrlEnc) throw new UserError("No feed is linked to this calendar.");
  if (cal.lastRefreshedAt && now.getTime() - cal.lastRefreshedAt.getTime() < MANUAL_REFRESH_MINUTES * 60_000) throw new UserError(`This feed was just read. Try again in ${MANUAL_REFRESH_MINUTES} minutes.`);
  return refreshSchoolFeed(db, cal, deps, actorOf(v));
}

export type SchoolFeedRunResult = { schoolFeedsDue: number; schoolFeedsRead: number; schoolFeedsNotRead: number; schoolEntriesToReview: number };

/** The nightly pass over one organization's school feeds. Reads each due feed once; publishes nothing. */
export async function runSchoolFeedRefresh(db: DB, orgId: string, opts: LinkDeps & { maxRequests?: number } = {}): Promise<SchoolFeedRunResult> {
  const now = opts.now ?? new Date();
  const dueBefore = new Date(now.getTime() - REFRESH_EVERY_HOURS * 3_600_000);
  const due = await db
    .select()
    .from(schoolCalendars)
    .where(and(eq(schoolCalendars.orgId, orgId), isNull(schoolCalendars.archivedAt), isNotNull(schoolCalendars.feedUrlEnc), or(isNull(schoolCalendars.lastRefreshedAt), lte(schoolCalendars.lastRefreshedAt, dueBefore))))
    .orderBy(sql`${schoolCalendars.lastRefreshedAt} asc nulls first`, asc(schoolCalendars.id));
  const out: SchoolFeedRunResult = { schoolFeedsDue: due.length, schoolFeedsRead: 0, schoolFeedsNotRead: 0, schoolEntriesToReview: 0 };
  if (!due.length || !keyOf(opts)) return out;
  const maxRequests = opts.maxRequests ?? SCHOOL_FEED_MAX_REQUESTS_PER_RUN;
  let requests = 0;
  for (const cal of due) {
    if (requests >= maxRequests) break;
    try {
      const r = await refreshSchoolFeed(db, cal, opts);
      requests += r.requests;
      if (r.ok) {
        out.schoolFeedsRead++;
        out.schoolEntriesToReview += r.toReview;
      } else out.schoolFeedsNotRead++;
    } catch {
      out.schoolFeedsNotRead++;
    }
  }
  return out;
}

const idList = z.array(z.string().uuid()).min(1, "Tick at least one entry").max(200);

/** A staff member confirms feed entries. Only now can anyone else see them. */
export async function confirmSchoolPeriods(tx: Tx, v: Viewer, raw: { calendarId: string; periodIds: readonly string[]; types?: Record<string, string> }, now = new Date()): Promise<{ confirmed: number }> {
  const ids = idList.parse(raw.periodIds);
  const cal = await calendarForManage(tx, v, raw.calendarId, true);
  const rows = await tx
    .select()
    .from(schoolCalendarPeriods)
    .where(and(eq(schoolCalendarPeriods.orgId, v.orgId), eq(schoolCalendarPeriods.schoolCalendarId, cal.id), eq(schoolCalendarPeriods.origin, "feed"), isNull(schoolCalendarPeriods.confirmedAt), inArray(schoolCalendarPeriods.id, ids)))
    .for("update");
  for (const r of rows) {
    const asked = raw.types?.[r.id];
    const type = (SCHOOL_PERIOD_TYPES as readonly string[]).includes(asked ?? "") ? (asked as SchoolPeriodType) : r.type;
    await tx.update(schoolCalendarPeriods).set({ type, confirmedBy: v.userId, confirmedAt: now, dismissedAt: null, updatedAt: now }).where(eq(schoolCalendarPeriods.id, r.id));
    await audit(tx, actorOf(v), "anywhere.school_period.confirm", "school_calendar_period", r.id, { summary: `Confirmed "${r.label}" (${range(r.startDate, r.endDate)}) from the feed for ${cal.name}`, after: { label: r.label, type, startDate: r.startDate, endDate: r.endDate } });
  }
  return { confirmed: rows.length };
}

/** Set feed entries aside: they leave the review list and a refresh does not bring them back. */
export async function dismissSchoolPeriods(tx: Tx, v: Viewer, raw: { calendarId: string; periodIds: readonly string[] }, now = new Date()): Promise<{ dismissed: number }> {
  const ids = idList.parse(raw.periodIds);
  const cal = await calendarForManage(tx, v, raw.calendarId, true);
  const rows = await tx
    .update(schoolCalendarPeriods)
    .set({ dismissedAt: now, updatedAt: now })
    .where(and(eq(schoolCalendarPeriods.orgId, v.orgId), eq(schoolCalendarPeriods.schoolCalendarId, cal.id), eq(schoolCalendarPeriods.origin, "feed"), isNull(schoolCalendarPeriods.confirmedAt), isNull(schoolCalendarPeriods.dismissedAt), inArray(schoolCalendarPeriods.id, ids)))
    .returning({ id: schoolCalendarPeriods.id });
  if (rows.length) await audit(tx, actorOf(v), "anywhere.school_period.dismiss", "school_calendar", cal.id, { summary: `Set aside ${rows.length} feed ${rows.length === 1 ? "entry" : "entries"} for ${cal.name} without publishing` });
  return { dismissed: rows.length };
}

// ---------------------------------------------------------------------------
// Staff views
// ---------------------------------------------------------------------------

export type SchoolPeriodView = { id: string; label: string; type: SchoolPeriodType; startDate: string; endDate: string; origin: "manual" | "feed"; confirmedBy: string | null; confirmedAt: Date | null };
export type SchoolCalendarAdmin = {
  id: string;
  name: string;
  kind: SchoolKind;
  schoolYear: string;
  sourcePageUrl: string | null;
  archived: boolean;
  /** Host and last four characters only. The address itself is never returned. */
  feed: { host: string; tail: string; lastRefreshedAt: Date | null; status: "ok" | "failed" | null; message: string | null } | null;
  athletes: number;
  periods: SchoolPeriodView[];
  review: SchoolPeriodView[];
  /** Other all-day events on the feed whose titles do not look like days off. */
  others: SchoolPeriodView[];
};

/** Everything the settings screen shows. Staff with schedule.manage only. */
export async function schoolCalendarsAdmin(tx: Tx, v: Viewer): Promise<SchoolCalendarAdmin[]> {
  requireManage(v);
  const cals = await tx.select().from(schoolCalendars).where(eq(schoolCalendars.orgId, v.orgId)).orderBy(sql`${schoolCalendars.archivedAt} asc nulls first`, sql`lower(${schoolCalendars.name})`, schoolCalendars.schoolYear);
  if (!cals.length) return [];
  const ids = cals.map((c) => c.id);
  const rows = await tx
    .select()
    .from(schoolCalendarPeriods)
    .where(and(eq(schoolCalendarPeriods.orgId, v.orgId), inArray(schoolCalendarPeriods.schoolCalendarId, ids), isNull(schoolCalendarPeriods.dismissedAt)))
    .orderBy(schoolCalendarPeriods.startDate, schoolCalendarPeriods.endDate, schoolCalendarPeriods.id);
  const counts = await tx
    .select({ id: athleteSchoolCalendars.schoolCalendarId, n: sql<number>`count(*)::int` })
    .from(athleteSchoolCalendars)
    .where(and(eq(athleteSchoolCalendars.orgId, v.orgId), inArray(athleteSchoolCalendars.schoolCalendarId, ids)))
    .groupBy(athleteSchoolCalendars.schoolCalendarId);
  const names = await reviewerFirstNames(tx, v.orgId, rows.map((r) => r.confirmedBy));
  const view = (r: SchoolPeriod): SchoolPeriodView => ({ id: r.id, label: r.label, type: r.type, startDate: r.startDate, endDate: r.endDate, origin: r.origin, confirmedBy: r.confirmedBy ? (names.get(r.confirmedBy) ?? "staff") : null, confirmedAt: r.confirmedAt });
  return cals.map((c) => {
    const mine = rows.filter((r) => r.schoolCalendarId === c.id);
    return {
      id: c.id,
      name: c.name,
      kind: c.kind,
      schoolYear: c.schoolYear,
      sourcePageUrl: c.sourcePageUrl,
      archived: !!c.archivedAt,
      feed: c.feedUrlEnc ? { host: c.feedHost ?? "", tail: c.feedTail ?? "", lastRefreshedAt: c.lastRefreshedAt, status: c.lastRefreshStatus, message: c.lastRefreshMessage } : null,
      athletes: counts.find((x) => x.id === c.id)?.n ?? 0,
      periods: mine.filter((r) => r.confirmedAt).map(view),
      review: mine.filter((r) => !r.confirmedAt && r.suggested).map(view),
      others: mine.filter((r) => !r.confirmedAt && !r.suggested).slice(0, 60).map(view),
    };
  });
}

export type UpcomingBreak = { calendarId: string; school: string; kind: SchoolKind; label: string; type: SchoolPeriodType; startDate: string; endDate: string; athletes: number };

/** Confirmed entries in the next eight weeks, by school, with how many athletes are linked. Counts only, no names. */
export async function upcomingSchoolBreaks(tx: Tx, v: Viewer, now = new Date()): Promise<{ from: string; to: string; rows: UpcomingBreak[]; canManage: boolean }> {
  if (!isStaff(v)) throw new AuthzError();
  assertCan(v, "reports.operational");
  const from = localYmd(now, await orgTz(tx, v.orgId));
  const to = addDaysYmd(from, UPCOMING_BREAK_WEEKS * 7 - 1);
  const rows = await tx
    .select({
      calendarId: schoolCalendars.id,
      school: schoolCalendars.name,
      kind: schoolCalendars.kind,
      label: schoolCalendarPeriods.label,
      type: schoolCalendarPeriods.type,
      startDate: schoolCalendarPeriods.startDate,
      endDate: schoolCalendarPeriods.endDate,
      athletes: sql<number>`(select count(*) from athlete_school_calendars a where a.school_calendar_id = ${schoolCalendars.id} and a.org_id = ${v.orgId})::int`,
    })
    .from(schoolCalendarPeriods)
    .innerJoin(schoolCalendars, eq(schoolCalendars.id, schoolCalendarPeriods.schoolCalendarId))
    .where(and(eq(schoolCalendarPeriods.orgId, v.orgId), eq(schoolCalendars.orgId, v.orgId), isNull(schoolCalendars.archivedAt), isNotNull(schoolCalendarPeriods.confirmedAt), lte(schoolCalendarPeriods.startDate, to), gte(schoolCalendarPeriods.endDate, from)))
    .orderBy(schoolCalendarPeriods.startDate, sql`lower(${schoolCalendars.name})`, schoolCalendarPeriods.id);
  return { from, to, rows, canManage: canManageSchools(v) };
}

export type TypedSchool = { name: string; athletes: number; entries: number };

/** School names families typed because their school was not on the list. Counts only. */
export async function familyTypedSchools(tx: Tx, v: Viewer): Promise<TypedSchool[]> {
  requireManage(v);
  const rows = await tx
    .select({ name: sql<string>`min(${athleteSchoolPeriods.schoolName})`, athletes: sql<number>`count(distinct ${athleteSchoolPeriods.athleteId})::int`, entries: sql<number>`count(*)::int` })
    .from(athleteSchoolPeriods)
    .where(eq(athleteSchoolPeriods.orgId, v.orgId))
    .groupBy(sql`lower(btrim(${athleteSchoolPeriods.schoolName}))`)
    .orderBy(sql`lower(btrim(${athleteSchoolPeriods.schoolName}))`);
  return rows;
}

/**
 * Turn a school that families typed into a shared calendar: the distinct date ranges become
 * periods confirmed by this staff member, the athletes who typed them are linked to the new
 * calendar, and their own copies are removed so nothing shows twice.
 */
export async function promoteTypedSchool(tx: Tx, v: Viewer, raw: unknown, now = new Date()): Promise<{ calendar: SchoolCalendar; periods: number; athletes: number }> {
  requireManage(v);
  const input = z.object({ typedName: z.string().trim().min(1).max(80), kind: z.enum(SCHOOL_KINDS), schoolYear: schoolCalendarInput.shape.schoolYear }).parse(raw);
  const own = await tx
    .select()
    .from(athleteSchoolPeriods)
    .where(and(eq(athleteSchoolPeriods.orgId, v.orgId), sql`lower(btrim(${athleteSchoolPeriods.schoolName})) = ${input.typedName.toLowerCase()}`))
    .for("update");
  if (!own.length) throw new UserError("Nobody has typed dates for that school.");
  const name = own[0].schoolName.trim();
  if (await nameTaken(tx, v.orgId, name, input.schoolYear)) throw new UserError("That school already has a calendar for that school year. Add the dates to it instead.");
  const [calendar] = await tx.insert(schoolCalendars).values({ orgId: v.orgId, name, kind: input.kind, schoolYear: input.schoolYear, createdBy: v.userId }).returning();
  const seen = new Set<string>();
  for (const p of own) {
    const k = `${p.label.toLowerCase()}|${p.startDate}|${p.endDate}|${p.type}`;
    if (seen.has(k)) continue;
    seen.add(k);
    await tx.insert(schoolCalendarPeriods).values({ orgId: v.orgId, schoolCalendarId: calendar.id, label: p.label, startDate: p.startDate, endDate: p.endDate, type: p.type, origin: "manual", confirmedBy: v.userId, confirmedAt: now });
  }
  const athleteIds = [...new Set(own.map((p) => p.athleteId))];
  for (const athleteId of athleteIds) await tx.insert(athleteSchoolCalendars).values({ orgId: v.orgId, athleteId, schoolCalendarId: calendar.id, createdBy: v.userId }).onConflictDoNothing();
  await tx.delete(athleteSchoolPeriods).where(and(eq(athleteSchoolPeriods.orgId, v.orgId), inArray(athleteSchoolPeriods.id, own.map((p) => p.id))));
  await audit(tx, actorOf(v), "anywhere.school_calendar.promote", "school_calendar", calendar.id, { summary: `Made "${name}" a shared school calendar from dates families typed: ${seen.size} ${seen.size === 1 ? "entry" : "entries"}, ${athleteIds.length} ${athleteIds.length === 1 ? "athlete" : "athletes"} linked` });
  return { calendar, periods: seen.size, athletes: athleteIds.length };
}

// ---------------------------------------------------------------------------
// One athlete's schools: family and staff
// ---------------------------------------------------------------------------

async function requireEdit(tx: Tx, v: Viewer, athleteId: string) {
  const access = await anywhereAccess(tx, v, athleteId);
  if (!access?.canEditSeason) throw new AuthzError();
  return access;
}

export type AthleteSchools = {
  linked: { id: string; name: string; kind: SchoolKind; schoolYear: string }[];
  /** Shared calendars this athlete could add. Empty for a viewer who may not edit. */
  available: { id: string; name: string; kind: SchoolKind; schoolYear: string }[];
  own: { id: string; schoolName: string; label: string; type: SchoolPeriodType; startDate: string; endDate: string }[];
  canEdit: boolean;
};

export async function athleteSchools(tx: Tx, v: Viewer, athleteId: string, today?: string): Promise<AthleteSchools> {
  const access = await anywhereAccess(tx, v, athleteId, today);
  if (!access?.canSeeSeason) throw new AuthzError();
  const live = await tx
    .select({ id: schoolCalendars.id, name: schoolCalendars.name, kind: schoolCalendars.kind, schoolYear: schoolCalendars.schoolYear })
    .from(schoolCalendars)
    .where(and(eq(schoolCalendars.orgId, v.orgId), isNull(schoolCalendars.archivedAt)))
    .orderBy(sql`lower(${schoolCalendars.name})`, schoolCalendars.schoolYear);
  const links = await tx.select({ id: athleteSchoolCalendars.schoolCalendarId }).from(athleteSchoolCalendars).where(and(eq(athleteSchoolCalendars.orgId, v.orgId), eq(athleteSchoolCalendars.athleteId, athleteId)));
  const mine = new Set(links.map((l) => l.id));
  const own = await tx
    .select({ id: athleteSchoolPeriods.id, schoolName: athleteSchoolPeriods.schoolName, label: athleteSchoolPeriods.label, type: athleteSchoolPeriods.type, startDate: athleteSchoolPeriods.startDate, endDate: athleteSchoolPeriods.endDate })
    .from(athleteSchoolPeriods)
    .where(and(eq(athleteSchoolPeriods.orgId, v.orgId), eq(athleteSchoolPeriods.athleteId, athleteId)))
    .orderBy(athleteSchoolPeriods.startDate, athleteSchoolPeriods.id);
  return { linked: live.filter((c) => mine.has(c.id)), available: access.canEditSeason ? live.filter((c) => !mine.has(c.id)) : [], own, canEdit: access.canEditSeason };
}

export async function linkAthleteSchool(tx: Tx, v: Viewer, raw: unknown): Promise<{ athleteId: string; school: string }> {
  const input = z.object({ athleteId: z.string().uuid(), calendarId: z.string().uuid("Choose a school") }).parse(raw);
  await requireEdit(tx, v, input.athleteId);
  // The calendar is looked up inside the viewer's own organization: an id from anywhere else is simply not found.
  const [cal] = await tx.select().from(schoolCalendars).where(and(eq(schoolCalendars.id, input.calendarId), eq(schoolCalendars.orgId, v.orgId), isNull(schoolCalendars.archivedAt)));
  if (!cal) throw new UserError("That school is not on the list.", { calendarId: "Choose a school" });
  const links = await tx.select({ id: athleteSchoolCalendars.schoolCalendarId }).from(athleteSchoolCalendars).where(and(eq(athleteSchoolCalendars.orgId, v.orgId), eq(athleteSchoolCalendars.athleteId, input.athleteId)));
  if (links.some((l) => l.id === cal.id)) return { athleteId: input.athleteId, school: cal.name };
  if (links.length >= MAX_SCHOOLS_PER_ATHLETE) throw new UserError(`An athlete can have up to ${MAX_SCHOOLS_PER_ATHLETE} schools. Remove one first.`);
  const id = randomUUID();
  await tx.insert(athleteSchoolCalendars).values({ id, orgId: v.orgId, athleteId: input.athleteId, schoolCalendarId: cal.id, createdBy: v.userId });
  await audit(tx, actorOf(v), "anywhere.athlete_school.link", "athlete", input.athleteId, { summary: `Added school "${cal.name}" (${cal.schoolYear}) to the athlete's calendar`, after: { schoolCalendarId: cal.id } });
  return { athleteId: input.athleteId, school: cal.name };
}

export async function unlinkAthleteSchool(tx: Tx, v: Viewer, raw: unknown): Promise<{ athleteId: string }> {
  const input = z.object({ athleteId: z.string().uuid(), calendarId: z.string().uuid() }).parse(raw);
  await requireEdit(tx, v, input.athleteId);
  const gone = await tx
    .delete(athleteSchoolCalendars)
    .where(and(eq(athleteSchoolCalendars.orgId, v.orgId), eq(athleteSchoolCalendars.athleteId, input.athleteId), eq(athleteSchoolCalendars.schoolCalendarId, input.calendarId)))
    .returning({ id: athleteSchoolCalendars.id });
  if (gone.length) {
    const [cal] = await tx.select({ name: schoolCalendars.name }).from(schoolCalendars).where(and(eq(schoolCalendars.id, input.calendarId), eq(schoolCalendars.orgId, v.orgId)));
    await audit(tx, actorOf(v), "anywhere.athlete_school.unlink", "athlete", input.athleteId, { summary: `Removed school "${cal?.name ?? "a school"}" from the athlete's calendar`, before: { schoolCalendarId: input.calendarId } });
  }
  return { athleteId: input.athleteId };
}

/** "My school isn't listed": a date range that applies to this athlete only. */
export async function addOwnSchoolPeriod(tx: Tx, v: Viewer, raw: unknown): Promise<AthleteSchoolPeriod> {
  const input = ownPeriodInput.parse(raw);
  checkDates(input.startDate, input.endDate);
  await requireEdit(tx, v, input.athleteId);
  const [a] = await tx.select({ isDemo: athletes.isDemo }).from(athletes).where(and(eq(athletes.id, input.athleteId), eq(athletes.orgId, v.orgId)));
  const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(athleteSchoolPeriods).where(and(eq(athleteSchoolPeriods.orgId, v.orgId), eq(athleteSchoolPeriods.athleteId, input.athleteId)));
  if (n >= MAX_OWN_PERIODS_PER_ATHLETE) throw new UserError(`An athlete can have up to ${MAX_OWN_PERIODS_PER_ATHLETE} typed entries. Remove old ones first.`);
  const [row] = await tx
    .insert(athleteSchoolPeriods)
    .values({ orgId: v.orgId, athleteId: input.athleteId, schoolName: input.schoolName, label: input.label, startDate: input.startDate, endDate: input.endDate, type: input.type, createdBy: v.userId, isDemo: a?.isDemo ?? false })
    .returning();
  await audit(tx, actorOf(v), "anywhere.athlete_school_period.add", "athlete", input.athleteId, { summary: `Typed school days off "${row.label}" (${range(row.startDate, row.endDate)}) at ${row.schoolName} for this athlete only`, after: { label: row.label, type: row.type, startDate: row.startDate, endDate: row.endDate, schoolName: row.schoolName } });
  return row;
}

export async function removeOwnSchoolPeriod(tx: Tx, v: Viewer, periodId: string): Promise<{ athleteId: string }> {
  const id = z.string().uuid().parse(periodId);
  const [row] = await tx.select().from(athleteSchoolPeriods).where(and(eq(athleteSchoolPeriods.id, id), eq(athleteSchoolPeriods.orgId, v.orgId))).for("update");
  if (!row) throw new AuthzError("Entry not found.");
  await requireEdit(tx, v, row.athleteId);
  await tx.delete(athleteSchoolPeriods).where(eq(athleteSchoolPeriods.id, row.id));
  await audit(tx, actorOf(v), "anywhere.athlete_school_period.remove", "athlete", row.athleteId, { summary: `Removed typed school days off "${row.label}" (${range(row.startDate, row.endDate)})`, before: { label: row.label, type: row.type, startDate: row.startDate, endDate: row.endDate, schoolName: row.schoolName } });
  return { athleteId: row.athleteId };
}

// ---------------------------------------------------------------------------
// Read model for calendars, the activity record and the workload board
// ---------------------------------------------------------------------------

export type AthleteSchoolDays = { spans: SchoolSpan[]; /** Linked to at least one shared K to 12 calendar that is not archived. */ k12: boolean };

/**
 * School days off for a set of athletes between two local dates. No access check here: every
 * caller has already checked that the viewer may see each athlete's season calendar. Shared
 * calendars contribute confirmed periods only; archived calendars contribute nothing.
 */
export async function schoolDaysFor(tx: Tx, orgId: string, athleteIds: readonly string[], from: string, to: string): Promise<Map<string, AthleteSchoolDays>> {
  const out = new Map<string, AthleteSchoolDays>(athleteIds.map((id) => [id, { spans: [], k12: false }]));
  if (!athleteIds.length) return out;
  const ids = [...athleteIds];
  const links = await tx
    .select({ athleteId: athleteSchoolCalendars.athleteId, calendarId: schoolCalendars.id, school: schoolCalendars.name, kind: schoolCalendars.kind })
    .from(athleteSchoolCalendars)
    .innerJoin(schoolCalendars, eq(schoolCalendars.id, athleteSchoolCalendars.schoolCalendarId))
    .where(and(eq(athleteSchoolCalendars.orgId, orgId), eq(schoolCalendars.orgId, orgId), isNull(schoolCalendars.archivedAt), inArray(athleteSchoolCalendars.athleteId, ids)));
  for (const l of links) if (l.kind === "k12") out.get(l.athleteId)!.k12 = true;
  const calIds = [...new Set(links.map((l) => l.calendarId))];
  if (calIds.length) {
    const periods = await tx
      .select()
      .from(schoolCalendarPeriods)
      .where(and(eq(schoolCalendarPeriods.orgId, orgId), inArray(schoolCalendarPeriods.schoolCalendarId, calIds), isNotNull(schoolCalendarPeriods.confirmedAt), lte(schoolCalendarPeriods.startDate, to), gte(schoolCalendarPeriods.endDate, from)))
      .orderBy(schoolCalendarPeriods.startDate, schoolCalendarPeriods.id);
    for (const l of links) for (const p of periods) if (p.schoolCalendarId === l.calendarId) out.get(l.athleteId)!.spans.push({ key: `s:${p.id}`, label: p.label, type: p.type, school: l.school, startDate: p.startDate, endDate: p.endDate, shared: true });
  }
  const own = await tx
    .select()
    .from(athleteSchoolPeriods)
    .where(and(eq(athleteSchoolPeriods.orgId, orgId), inArray(athleteSchoolPeriods.athleteId, ids), lte(athleteSchoolPeriods.startDate, to), gte(athleteSchoolPeriods.endDate, from)))
    .orderBy(athleteSchoolPeriods.startDate, athleteSchoolPeriods.id);
  for (const p of own) out.get(p.athleteId)?.spans.push({ key: `o:${p.id}`, label: p.label, type: p.type, school: p.schoolName, startDate: p.startDate, endDate: p.endDate, shared: false });
  for (const v of out.values()) v.spans.sort((a, b) => a.startDate.localeCompare(b.startDate) || a.key.localeCompare(b.key));
  return out;
}
