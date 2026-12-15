import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { DB, Tx } from "@/db";
import {
  CALENDAR_LINK_CONTENTS,
  SEASON_EVENT_KINDS,
  anywhereAfterChecks,
  anywhereCalendarLinks,
  anywhereSeasonEvents,
  anywhereSportLogs,
  athletes,
  organizations,
  type CalendarLinkContent,
  type CalendarLinkStaged,
  type IcsStagedEvent,
  type MarkedDayKind,
  type SeasonEventKind,
} from "@/db/schema";
import { AuthzError, type Viewer } from "@/lib/authz/policy";
import { audit, type AuditActor } from "@/lib/audit";
import { UserError } from "@/lib/actions";
import { decryptToken, deriveTokenKey, encryptToken } from "@/lib/calendar/crypto";
import { enqueue } from "@/lib/jobs";
import { log } from "@/lib/observability";
import { addDaysYmd, DEFAULT_TZ, localYmd } from "@/lib/time";
import { createRateLimiter } from "@/lib/showcase/rate-limit";
import { defaultCalendarFetcher, isDemoCalendarUrl } from "./calendar-demo-feed";
import { checkCalendarUrl, fetchFailureMessage, maskCalendarUrl, type CalendarFetcher } from "./calendar-fetch";
import { actorOf, anywhereAccess, EVENT_KIND_LABEL } from "./common";
import { applyMarkedDays, guessKind, IcsError, ICS_MAX_EVENTS, parseIcs } from "./ics";

/**
 * Calendar links: a family pastes the address of an online calendar (a team schedule, a school
 * weights calendar, a private coach) and its events show in My Season and stay up to date.
 *
 * Data model. A link owns its events directly (`anywhere_season_events.calendar_link_id`), next
 * to the seasons a family types in by hand. A link has no season dates: every refresh reads a
 * rolling window (30 days back, the furthest back anything can be logged, to 180 days ahead).
 *
 * Sync rules, in `applyFeed`:
 * - idempotent by the event's UID: the same feed twice changes nothing;
 * - an event whose time or title changed is updated in place;
 * - an event that is gone from the feed and still ahead is removed; a repeating one is ended
 *   yesterday instead, so the days that already happened stay;
 * - a one-off event that is already in the past is never changed or removed by a refresh, and an
 *   event day that has a log or an after-activity check is never deleted by anything here.
 *
 * The address is a secret (it carries a private token). It is stored only encrypted, shown only
 * as host and last four characters, and never written to a log line or an audit entry. The
 * functions that fetch take the root `db`, not a transaction, so no transaction is held open
 * while waiting for someone else's server.
 */
export const CALENDAR_REFRESH_JOB = "anywhere.calendar.refresh.nightly";

/** Technical limits, not policy. */
export const MAX_LINKS_PER_ATHLETE = 6;
export const LINK_WINDOW_PAST_DAYS = 30;
export const LINK_WINDOW_FUTURE_DAYS = 180;
/** A link is due when its last fetch is older than this ("about daily", with room for a late worker). */
export const REFRESH_EVERY_HOURS = 20;
/** "Refresh now" is allowed once per link in this many minutes. */
export const MANUAL_REFRESH_MINUTES = 10;
/** Outbound requests one job run may make for one organization (a redirect counts as a request). */
export const MAX_REQUESTS_PER_RUN = 120;
const MAX_CONTINUATIONS = 20;
/** Addresses one person may have fetched for a preview in an hour (new links and replaced addresses together). */
export const PREVIEW_FETCHES_PER_HOUR = 12;
/** A fetched preview nobody confirmed is thrown away after this long. */
export const PENDING_PREVIEW_HOURS = 24;
/** Past one-off events from a link with no log are dropped once they can no longer be logged. */
const PRUNE_AFTER_DAYS = 60;
const LINK_KEY_INFO = "teamwork-hub/anywhere-calendar-links/v1";
const OUTSIDE_WARNING = "Events more than 30 days back or more than 6 months ahead were left out.";

/** Hours to wait after N failures in a row: 6, 12, 24, 48 ... capped at 7 days. */
export const linkBackoffMinutes = (failures: number) => Math.min(7 * 24 * 60, 6 * 60 * 2 ** Math.max(0, failures - 1));

export type CalendarLink = typeof anywhereCalendarLinks.$inferSelect;
type SeasonEventRow = typeof anywhereSeasonEvents.$inferSelect;
export type LinkDeps = { fetcher?: CalendarFetcher; key?: Buffer | null; now?: Date };

/** The AES key for link addresses, or null when CALENDAR_TOKEN_KEY is missing or malformed. */
export function calendarLinkKey(raw: string | undefined | null = process.env.CALENDAR_TOKEN_KEY): Buffer | null {
  try {
    return deriveTokenKey(raw, LINK_KEY_INFO);
  } catch {
    return null;
  }
}
export const calendarLinksConfigured = () => calendarLinkKey() !== null;

export const keyOf = (deps: LinkDeps) => (deps.key === undefined ? calendarLinkKey() : deps.key);
export const fetcherOf = (deps: LinkDeps) => deps.fetcher ?? defaultCalendarFetcher();

export const encryptLinkUrl = (url: string, key: Buffer, linkId: string) => encryptToken(url, key, linkId);
export const decryptLinkUrl = (payload: string, key: Buffer, linkId: string) => decryptToken(payload, key, linkId);

/** How a link's content type turns a title into an event kind. */
export function kindForContent(content: CalendarLinkContent): (title: string | null) => SeasonEventKind {
  if (content === "private_training") return () => "private_training";
  if (content === "school_workout") return () => "school_workout";
  if (content === "team") {
    // A team schedule holds practices, games and tournaments. Travel and rest days are never guessed.
    return (title) => {
      const k = guessKind(title);
      return k === "private_training" || k === "school_workout" ? "practice" : k;
    };
  }
  return guessKind;
}

async function orgTz(tx: Tx, orgId: string): Promise<string> {
  const [o] = await tx.select({ tz: organizations.timezone }).from(organizations).where(eq(organizations.id, orgId));
  return o?.tz || DEFAULT_TZ;
}

async function requireEdit(tx: Tx, v: Viewer, athleteId: string) {
  const access = await anywhereAccess(tx, v, athleteId);
  if (!access?.canEditSeason) throw new AuthzError();
  return access;
}

async function linkForEdit(tx: Tx, v: Viewer, linkId: string, lock = false): Promise<CalendarLink> {
  const q = tx.select().from(anywhereCalendarLinks).where(and(eq(anywhereCalendarLinks.id, linkId), eq(anywhereCalendarLinks.orgId, v.orgId)));
  const [row] = lock ? await q.for("update") : await q;
  if (!row || row.status === "removed") throw new AuthzError("Calendar link not found.");
  await requireEdit(tx, v, row.athleteId);
  return row;
}

/** The parser's messages speak of an uploaded file. These say the same thing about a link. */
function linkIcsMessage(message: string): string {
  if (/does not look like a calendar/.test(message)) return "That address did not return a calendar. Use the link named iCal, ICS or Subscribe.";
  if (/too large/.test(message)) return "That calendar is larger than 256 KB. Share a calendar with fewer events.";
  if (/too long/.test(message)) return "That calendar is too long to read. Share a calendar with fewer events.";
  if (/more than \d+ events/.test(message)) return `That calendar has more than ${ICS_MAX_EVENTS} events. Share a calendar with fewer events, for example this season only.`;
  if (/cut off|damaged|not laid out/.test(message)) return "That calendar's file is damaged or incomplete.";
  return "That calendar could not be read.";
}

type Fetched = { ok: true; staged: CalendarLinkStaged; requests: number } | { ok: false; message: string; requests: number };
export type FetchedCalendar = { ok: true; events: IcsStagedEvent[]; warnings: string[]; skipped: number; requests: number } | { ok: false; message: string; requests: number };

/**
 * Fetch one calendar address with the safe fetcher and read it with the bounded parser. The one
 * way any calendar address is read (athlete links and school calendars). Never throws for a bad
 * feed; never returns or logs the address.
 */
export async function fetchCalendarWindow(
  url: string,
  tz: string,
  fetcher: CalendarFetcher,
  now: Date,
  window: { pastDays: number; futureDays: number; kindFor?: (title: string | null) => SeasonEventKind; outsideWarning?: string },
): Promise<FetchedCalendar> {
  let res: Awaited<ReturnType<CalendarFetcher>>;
  try {
    res = await fetcher(url);
  } catch (e) {
    // An unexpected failure inside the fetcher. The message may not be shown or logged in full
    // (it could quote the address), so only its type is kept.
    log("warn", "calendar_link_fetch_threw", { error: e instanceof Error ? e.name : "unknown" });
    return { ok: false, message: "The calendar could not be reached.", requests: 1 };
  }
  if (!res.ok) return { ok: false, message: fetchFailureMessage(res), requests: Math.max(1, res.requests) };
  const today = localYmd(now, tz);
  try {
    const parsed = parseIcs(res.text, { tz, seasonStart: addDaysYmd(today, -window.pastDays), seasonEnd: addDaysYmd(today, window.futureDays), kindFor: window.kindFor, outsideWarning: window.outsideWarning });
    return { ok: true, events: parsed.events.slice(0, ICS_MAX_EVENTS), warnings: parsed.warnings.slice(0, 10), skipped: parsed.skipped, requests: Math.max(1, res.requests) };
  } catch (e) {
    if (e instanceof IcsError) return { ok: false, message: linkIcsMessage(e.message), requests: Math.max(1, res.requests) };
    throw e;
  }
}

async function fetchFeed(url: string, content: CalendarLinkContent, tz: string, fetcher: CalendarFetcher, now: Date): Promise<Fetched> {
  const r = await fetchCalendarWindow(url, tz, fetcher, now, { pastDays: LINK_WINDOW_PAST_DAYS, futureDays: LINK_WINDOW_FUTURE_DAYS, kindFor: kindForContent(content), outsideWarning: OUTSIDE_WARNING });
  if (!r.ok) return r;
  return { ok: true, staged: { events: r.events, warnings: r.warnings, skipped: r.skipped, fetchedAt: now.toISOString() }, requests: r.requests };
}

// ---------------------------------------------------------------------------
// Add (fetch, preview, confirm), replace, remove
// ---------------------------------------------------------------------------

export const linkInput = z.object({
  athleteId: z.string().uuid(),
  label: z.string().trim().min(1, "Give this calendar a name").max(60),
  content: z.enum(CALENDAR_LINK_CONTENTS),
  url: z.string().trim().min(1, "Paste the calendar's link").max(2_000),
});

export function checkedUrl(raw: string): URL {
  const c = checkCalendarUrl(raw);
  if (!c.ok) throw new UserError(c.message, { url: c.message });
  return c.url;
}

const previewLimiter = createRateLimiter({ limit: PREVIEW_FETCHES_PER_HOUR, windowMs: 3_600_000 });

/** True while this person may have another address fetched for a preview this hour. Counts the attempt. */
export const previewFetchAllowed = (userId: string, nowMs = Date.now()) => previewLimiter.check(userId, nowMs);

/**
 * A preview makes this server open an address a person typed, whether or not anything is saved
 * afterwards, so it is counted before the fetch: per person, in memory, per server process. An
 * injected fetcher (tests, seeds) and the demo generator never reach the network and are not counted.
 */
function takePreviewFetch(v: Viewer, deps: LinkDeps, url: URL) {
  if (deps.fetcher) return;
  if ((process.env.APP_MODE ?? "demo") === "demo" && isDemoCalendarUrl(url.href)) return;
  if (!previewFetchAllowed(v.userId)) throw new UserError("You have tried a lot of calendar links in the last hour. Wait a while, then try again.");
}

export function requireKey(deps: LinkDeps): Buffer {
  const key = keyOf(deps);
  if (!key) throw new UserError("Calendar links are not set up on this server yet. You can still upload a calendar file.");
  return key;
}

/**
 * Step 1 of adding a link: check the address, fetch it and hold what was found for preview.
 * Nothing shows in the calendar until `confirmLink`. A fetch that fails stores nothing.
 */
export async function stageLink(db: DB, v: Viewer, raw: unknown, deps: LinkDeps = {}): Promise<CalendarLink> {
  const input = linkInput.parse(raw);
  const now = deps.now ?? new Date();
  const key = requireKey(deps);
  const url = checkedUrl(input.url);
  const tz = await db.transaction(async (tx) => {
    await requireEdit(tx, v, input.athleteId);
    const live = await tx.select({ id: anywhereCalendarLinks.id }).from(anywhereCalendarLinks).where(and(eq(anywhereCalendarLinks.orgId, v.orgId), eq(anywhereCalendarLinks.athleteId, input.athleteId), ne(anywhereCalendarLinks.status, "removed")));
    if (live.length >= MAX_LINKS_PER_ATHLETE) throw new UserError(`An athlete can have up to ${MAX_LINKS_PER_ATHLETE} linked calendars. Remove one first.`);
    return orgTz(tx, v.orgId);
  });
  takePreviewFetch(v, deps, url);
  const fetched = await fetchFeed(url.href, input.content, tz, fetcherOf(deps), now);
  if (!fetched.ok) throw new UserError(fetched.message, { url: fetched.message });
  if (!fetched.staged.events.length) throw new UserError("That calendar has no events in the next 6 months.", { url: "No upcoming events" });
  return db.transaction(async (tx) => {
    // Access and the cap are checked again: time passed while the calendar was fetched.
    await requireEdit(tx, v, input.athleteId);
    const live = await tx.select({ id: anywhereCalendarLinks.id }).from(anywhereCalendarLinks).where(and(eq(anywhereCalendarLinks.orgId, v.orgId), eq(anywhereCalendarLinks.athleteId, input.athleteId), ne(anywhereCalendarLinks.status, "removed")));
    if (live.length >= MAX_LINKS_PER_ATHLETE) throw new UserError(`An athlete can have up to ${MAX_LINKS_PER_ATHLETE} linked calendars. Remove one first.`);
    const [a] = await tx.select({ isDemo: athletes.isDemo }).from(athletes).where(and(eq(athletes.id, input.athleteId), eq(athletes.orgId, v.orgId)));
    const id = randomUUID();
    const shown = maskCalendarUrl(url);
    const [row] = await tx
      .insert(anywhereCalendarLinks)
      .values({ id, orgId: v.orgId, athleteId: input.athleteId, label: input.label, content: input.content, status: "pending", urlEnc: encryptLinkUrl(url.href, key, id), urlHost: shown.host, urlTail: shown.tail, staged: fetched.staged, createdBy: v.userId, isDemo: a?.isDemo ?? false, updatedAt: now })
      .returning();
    await audit(tx, actorOf(v), "anywhere.calendar_link.stage", "anywhere_calendar_link", row.id, { summary: `Fetched linked calendar "${row.label}" for preview: ${fetched.staged.events.length} events` });
    return row;
  });
}

/** Fetch a replacement address for an existing link and hold it for preview. The old address stays in use until confirmed. */
export async function stageReplacement(db: DB, v: Viewer, raw: { linkId: string; url: string }, deps: LinkDeps = {}): Promise<CalendarLink> {
  const now = deps.now ?? new Date();
  const key = requireKey(deps);
  const url = checkedUrl(z.string().trim().min(1, "Paste the calendar's link").max(2_000).parse(raw.url));
  const { link, tz } = await db.transaction(async (tx) => ({ link: await linkForEdit(tx, v, raw.linkId), tz: await orgTz(tx, v.orgId) }));
  if (link.status !== "active") throw new UserError("Confirm or discard this calendar's preview first.");
  takePreviewFetch(v, deps, url);
  const fetched = await fetchFeed(url.href, link.content, tz, fetcherOf(deps), now);
  if (!fetched.ok) throw new UserError(fetched.message, { url: fetched.message });
  return db.transaction(async (tx) => {
    const cur = await linkForEdit(tx, v, raw.linkId, true);
    const shown = maskCalendarUrl(url);
    const [row] = await tx
      .update(anywhereCalendarLinks)
      .set({ pendingUrlEnc: encryptLinkUrl(url.href, key, cur.id), pendingUrlHost: shown.host, pendingUrlTail: shown.tail, staged: fetched.staged, updatedAt: now })
      .where(eq(anywhereCalendarLinks.id, cur.id))
      .returning();
    await audit(tx, actorOf(v), "anywhere.calendar_link.stage_replace", "anywhere_calendar_link", row.id, { summary: `Fetched a new address for linked calendar "${row.label}" for preview: ${fetched.staged.events.length} events` });
    return row;
  });
}

export type SyncCounts = { added: number; updated: number; removed: number };

/** Step 2: the family looked at the preview and said yes. Events appear now, from what was fetched. */
export async function confirmLink(tx: Tx, v: Viewer, linkId: string, now = new Date(), opts: { mark?: readonly string[] } = {}): Promise<SyncCounts & { link: CalendarLink; marked: number }> {
  const link = await linkForEdit(tx, v, linkId, true);
  if (!link.staged) throw new UserError("There is nothing waiting to be confirmed for this calendar.");
  const replacing = !!link.pendingUrlEnc;
  const tz = await orgTz(tx, v.orgId);
  const counts = await applyFeed(tx, link, link.staged.events, localYmd(now, tz), tz, v.userId);
  // Travel and rest days: only the suggestions this person ticked. They are pinned, so a refresh keeps them.
  const picked = applyMarkedDays(link.staged.events, new Set(opts.mark ?? []));
  for (const e of picked.events) {
    if (!picked.markedUids.has(e.uid)) continue;
    await tx.update(anywhereSeasonEvents).set({ kind: e.kind, kindPinned: true }).where(and(eq(anywhereSeasonEvents.calendarLinkId, link.id), eq(anywhereSeasonEvents.orgId, v.orgId), eq(anywhereSeasonEvents.icsUid, e.uid)));
  }
  const marked = picked.markedUids.size;
  const fetchedAt = new Date(link.staged.fetchedAt);
  const [row] = await tx
    .update(anywhereCalendarLinks)
    .set({
      status: "active",
      ...(replacing ? { urlEnc: link.pendingUrlEnc, urlHost: link.pendingUrlHost ?? link.urlHost, urlTail: link.pendingUrlTail ?? link.urlTail } : {}),
      pendingUrlEnc: null,
      pendingUrlHost: null,
      pendingUrlTail: null,
      staged: null,
      lastFetchedAt: fetchedAt,
      lastOkAt: fetchedAt,
      lastError: null,
      consecutiveFailures: 0,
      backoffUntil: null,
      updatedAt: now,
    })
    .where(eq(anywhereCalendarLinks.id, link.id))
    .returning();
  await audit(tx, actorOf(v), replacing ? "anywhere.calendar_link.replace" : "anywhere.calendar_link.add", "anywhere_calendar_link", link.id, {
    summary: `${replacing ? "Replaced the address of" : "Added"} linked calendar "${link.label}": ${counts.added} events added, ${counts.updated} updated, ${counts.removed} removed${marked ? `, ${marked} marked as travel or rest days by the person confirming` : ""}`,
  });
  return { ...counts, link: row, marked };
}

/** Throw the preview away. A link that was never confirmed disappears with its stored address. */
export async function discardLinkPreview(tx: Tx, v: Viewer, linkId: string): Promise<{ athleteId: string }> {
  const link = await linkForEdit(tx, v, linkId, true);
  if (link.status === "pending") await tx.delete(anywhereCalendarLinks).where(eq(anywhereCalendarLinks.id, link.id));
  else await tx.update(anywhereCalendarLinks).set({ pendingUrlEnc: null, pendingUrlHost: null, pendingUrlTail: null, staged: null }).where(eq(anywhereCalendarLinks.id, link.id));
  await audit(tx, actorOf(v), "anywhere.calendar_link.discard_preview", "anywhere_calendar_link", link.id, { summary: `Discarded the preview of linked calendar "${link.label}"` });
  return { athleteId: link.athleteId };
}

async function loggedEventIds(tx: Tx, orgId: string, eventIds: string[]): Promise<Set<string>> {
  if (!eventIds.length) return new Set();
  const logs = await tx.select({ id: anywhereSportLogs.eventId }).from(anywhereSportLogs).where(and(eq(anywhereSportLogs.orgId, orgId), inArray(anywhereSportLogs.eventId, eventIds)));
  const checks = await tx.select({ id: anywhereAfterChecks.eventId }).from(anywhereAfterChecks).where(and(eq(anywhereAfterChecks.orgId, orgId), inArray(anywhereAfterChecks.eventId, eventIds)));
  return new Set([...logs, ...checks].map((r) => r.id).filter((x): x is string => !!x));
}

/**
 * Remove a link. The stored address is erased, upcoming events go, and event days that were
 * logged stay in the calendar under the link's name (the link row is kept only as their label).
 */
export async function removeLink(tx: Tx, v: Viewer, linkId: string, now = new Date()): Promise<{ athleteId: string; kept: number; removed: number }> {
  const link = await linkForEdit(tx, v, linkId, true);
  const tz = await orgTz(tx, v.orgId);
  const today = localYmd(now, tz);
  const events = await tx.select().from(anywhereSeasonEvents).where(and(eq(anywhereSeasonEvents.calendarLinkId, link.id), eq(anywhereSeasonEvents.orgId, v.orgId)));
  const logged = await loggedEventIds(tx, v.orgId, events.map((e) => e.id));
  let kept = 0;
  let removed = 0;
  for (const e of events) {
    if (logged.has(e.id)) {
      // Nothing can be logged for a day that has not happened, so a logged event started today or earlier.
      if (e.endsOn > today && e.startsOn <= today) await tx.update(anywhereSeasonEvents).set({ endsOn: today }).where(eq(anywhereSeasonEvents.id, e.id));
      kept++;
    } else {
      await tx.delete(anywhereSeasonEvents).where(eq(anywhereSeasonEvents.id, e.id));
      removed++;
    }
  }
  if (kept === 0) await tx.delete(anywhereCalendarLinks).where(eq(anywhereCalendarLinks.id, link.id));
  else
    await tx
      .update(anywhereCalendarLinks)
      .set({ status: "removed", urlEnc: null, pendingUrlEnc: null, pendingUrlHost: null, pendingUrlTail: null, staged: null, removedAt: now, lastError: null, backoffUntil: null, updatedAt: now })
      .where(eq(anywhereCalendarLinks.id, link.id));
  await audit(tx, actorOf(v), "anywhere.calendar_link.remove", "anywhere_calendar_link", link.id, { summary: `Removed linked calendar "${link.label}": ${removed} events removed, ${kept} logged days kept` });
  return { athleteId: link.athleteId, kept, removed };
}

/** Rename a link or change what it holds. A new content type re-reads the kinds at the next refresh. */
export async function updateLink(tx: Tx, v: Viewer, raw: unknown): Promise<CalendarLink> {
  const input = z.object({ linkId: z.string().uuid(), label: linkInput.shape.label, content: linkInput.shape.content }).parse(raw);
  const link = await linkForEdit(tx, v, input.linkId, true);
  const [row] = await tx.update(anywhereCalendarLinks).set({ label: input.label, content: input.content, updatedAt: new Date() }).where(eq(anywhereCalendarLinks.id, link.id)).returning();
  await audit(tx, actorOf(v), "anywhere.calendar_link.update", "anywhere_calendar_link", link.id, { summary: `Changed linked calendar "${link.label}"`, before: { label: link.label, content: link.content }, after: { label: row.label, content: row.content } });
  return row;
}

/** A person corrects the kind of one event from a linked calendar. Refreshes keep the correction. */
export async function setLinkEventKind(tx: Tx, v: Viewer, raw: unknown): Promise<{ athleteId: string }> {
  const input = z.object({ eventId: z.string().uuid(), kind: z.enum(SEASON_EVENT_KINDS) }).parse(raw);
  const [e] = await tx.select().from(anywhereSeasonEvents).where(and(eq(anywhereSeasonEvents.id, input.eventId), eq(anywhereSeasonEvents.orgId, v.orgId)));
  if (!e) throw new AuthzError("Event not found.");
  await requireEdit(tx, v, e.athleteId);
  if (!e.calendarLinkId) throw new UserError("Only events from a linked calendar can be changed this way.");
  await tx.update(anywhereSeasonEvents).set({ kind: input.kind, kindPinned: true }).where(eq(anywhereSeasonEvents.id, e.id));
  await audit(tx, actorOf(v), "anywhere.calendar_link.event_kind", "anywhere_season_event", e.id, { summary: `Changed a linked calendar event from ${EVENT_KIND_LABEL[e.kind].toLowerCase()} to ${EVENT_KIND_LABEL[input.kind].toLowerCase()}`, before: { kind: e.kind }, after: { kind: input.kind } });
  return { athleteId: e.athleteId };
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

const sameList = (a: readonly unknown[] | null | undefined, b: readonly unknown[] | null | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Bring a link's events in line with what its feed says now. See the rules at the top of the
 * file. `today` is the facility-local date. Returns what changed in a way a person would notice.
 */
export async function applyFeed(tx: Tx, link: Pick<CalendarLink, "id" | "orgId" | "athleteId" | "isDemo">, feed: IcsStagedEvent[], today: string, tz: string, actorUserId: string | null): Promise<SyncCounts> {
  const windowStart = addDaysYmd(today, -LINK_WINDOW_PAST_DAYS);
  const windowEnd = addDaysYmd(today, LINK_WINDOW_FUTURE_DAYS);
  const yesterday = addDaysYmd(today, -1);
  const existing = await tx.select().from(anywhereSeasonEvents).where(and(eq(anywhereSeasonEvents.calendarLinkId, link.id), eq(anywhereSeasonEvents.orgId, link.orgId)));
  const byUid = new Map(existing.filter((e) => e.icsUid).map((e) => [e.icsUid!, e]));
  const logged = await loggedEventIds(tx, link.orgId, existing.map((e) => e.id));
  // Logged days a removed link left behind for this athlete. When the same calendar is linked
  // again its events carry the same UIDs, and they take those days back instead of making a second
  // event for a day that already has a check and a load row.
  const leftBehind = await tx
    .select({ event: anywhereSeasonEvents })
    .from(anywhereSeasonEvents)
    .innerJoin(anywhereCalendarLinks, eq(anywhereCalendarLinks.id, anywhereSeasonEvents.calendarLinkId))
    .where(and(eq(anywhereSeasonEvents.orgId, link.orgId), eq(anywhereSeasonEvents.athleteId, link.athleteId), eq(anywhereCalendarLinks.orgId, link.orgId), eq(anywhereCalendarLinks.status, "removed"), isNotNull(anywhereSeasonEvents.icsUid)));
  const adoptable = new Map<string, SeasonEventRow>();
  for (const r of leftBehind) if (!adoptable.has(r.event.icsUid!)) adoptable.set(r.event.icsUid!, r.event);
  const emptied = new Set<string>();
  const counts: SyncCounts = { added: 0, updated: 0, removed: 0 };
  const inFeed = new Set<string>();
  for (const e of feed.slice(0, ICS_MAX_EVENTS)) {
    inFeed.add(e.uid);
    let prior = byUid.get(e.uid);
    if (!prior) {
      const kept = adoptable.get(e.uid);
      if (kept) {
        await tx.update(anywhereSeasonEvents).set({ calendarLinkId: link.id }).where(and(eq(anywhereSeasonEvents.id, kept.id), eq(anywhereSeasonEvents.orgId, link.orgId)));
        adoptable.delete(e.uid);
        if (kept.calendarLinkId) emptied.add(kept.calendarLinkId);
        logged.add(kept.id);
        prior = { ...kept, calendarLinkId: link.id };
      }
    }
    if (!prior) {
      await tx.insert(anywhereSeasonEvents).values({
        orgId: link.orgId,
        calendarLinkId: link.id,
        athleteId: link.athleteId,
        kind: e.kind,
        title: e.title,
        location: e.location,
        weekdays: e.weekdays,
        startsOn: e.startsOn,
        endsOn: e.endsOn,
        startTimeLocal: e.startTimeLocal,
        durationMinutes: e.durationMinutes,
        timezone: tz,
        skipDates: e.skipDates ?? [],
        icsUid: e.uid,
        createdBy: actorUserId,
        isDemo: link.isDemo,
      });
      counts.added++;
      continue;
    }
    // A one-off day that has already happened is history: a refresh never rewrites it.
    if (!prior.weekdays && prior.startsOn < today) continue;
    // The window moves a day forward every day. A repeating event that was cut at the window's
    // start keeps the earliest start we have seen, so the days already in the calendar stay.
    const startsOn = e.weekdays && prior.weekdays && e.startsOn <= windowStart && prior.startsOn < e.startsOn ? prior.startsOn : e.startsOn;
    const kind = prior.kindPinned ? prior.kind : e.kind;
    const skipDates = e.skipDates ?? [];
    const material =
      kind !== prior.kind ||
      e.title !== prior.title ||
      e.location !== prior.location ||
      !sameList(e.weekdays, prior.weekdays) ||
      e.startTimeLocal !== prior.startTimeLocal ||
      e.durationMinutes !== prior.durationMinutes ||
      !sameList(skipDates, prior.skipDates) ||
      startsOn !== prior.startsOn ||
      // An end that only moved because the window moved is not a change anyone made.
      (e.endsOn !== prior.endsOn && !(e.weekdays && e.endsOn === windowEnd && prior.endsOn >= addDaysYmd(windowEnd, -14)));
    if (material || e.endsOn !== prior.endsOn || tz !== prior.timezone) {
      await tx
        .update(anywhereSeasonEvents)
        .set({ kind, title: e.title, location: e.location, weekdays: e.weekdays, startsOn, endsOn: e.endsOn, startTimeLocal: e.startTimeLocal, durationMinutes: e.durationMinutes, timezone: tz, skipDates })
        .where(eq(anywhereSeasonEvents.id, prior.id));
    }
    if (material) counts.updated++;
  }
  for (const prior of existing) {
    if (prior.icsUid && inFeed.has(prior.icsUid)) continue;
    if (prior.endsOn < today) {
      // Already over. Kept as history; tidied away once it is too old to log and nobody logged it.
      if (!logged.has(prior.id) && prior.endsOn < addDaysYmd(today, -PRUNE_AFTER_DAYS)) await tx.delete(anywhereSeasonEvents).where(eq(anywhereSeasonEvents.id, prior.id));
      continue;
    }
    if (prior.weekdays && prior.startsOn < today) {
      // A repeating event that left the feed: the days that already happened stay.
      await tx.update(anywhereSeasonEvents).set({ endsOn: yesterday }).where(eq(anywhereSeasonEvents.id, prior.id));
      counts.removed++;
      continue;
    }
    if (logged.has(prior.id)) continue; // today's event, already logged
    await tx.delete(anywhereSeasonEvents).where(eq(anywhereSeasonEvents.id, prior.id));
    counts.removed++;
  }
  // A removed link is kept only as the label of its logged days. With none left it goes.
  for (const oldId of emptied) {
    const [left] = await tx.select({ id: anywhereSeasonEvents.id }).from(anywhereSeasonEvents).where(and(eq(anywhereSeasonEvents.calendarLinkId, oldId), eq(anywhereSeasonEvents.orgId, link.orgId))).limit(1);
    if (!left) await tx.delete(anywhereCalendarLinks).where(and(eq(anywhereCalendarLinks.id, oldId), eq(anywhereCalendarLinks.orgId, link.orgId), eq(anywhereCalendarLinks.status, "removed")));
  }
  return counts;
}

export type RefreshResult = ({ ok: true } & SyncCounts & { requests: number }) | { ok: false; message: string; requests: number };

const SYSTEM_ACTOR = (orgId: string): AuditActor => ({ orgId, actorUserId: null, actorRole: "system" });

/**
 * Fetch one active link and sync it. Used by the nightly job and by "Refresh now". The outcome is
 * written to the link (last refreshed, last error in plain words, failures in a row, when to try
 * again). A failure never removes events.
 */
export async function refreshOne(db: DB, link: CalendarLink, deps: LinkDeps = {}, actor?: AuditActor): Promise<RefreshResult> {
  const now = deps.now ?? new Date();
  const key = keyOf(deps);
  const who = actor ?? SYSTEM_ACTOR(link.orgId);
  const failed = async (message: string, requests: number): Promise<RefreshResult> => {
    const failures = link.consecutiveFailures + 1;
    await db.transaction(async (tx) => {
      await tx
        .update(anywhereCalendarLinks)
        .set({ lastFetchedAt: now, lastError: message.slice(0, 300), consecutiveFailures: failures, backoffUntil: new Date(now.getTime() + linkBackoffMinutes(failures) * 60_000), updatedAt: now })
        .where(and(eq(anywhereCalendarLinks.id, link.id), eq(anywhereCalendarLinks.orgId, link.orgId)));
      if (link.consecutiveFailures === 0) await audit(tx, who, "anywhere.calendar_link.refresh_failed", "anywhere_calendar_link", link.id, { summary: `Linked calendar "${link.label}" could not be refreshed: ${message}` });
    });
    return { ok: false, message, requests };
  };
  if (link.status !== "active" || !link.urlEnc) return { ok: false, message: "No address is stored for this calendar.", requests: 0 };
  if (!key) return { ok: false, message: "Calendar links are not set up on this server.", requests: 0 };
  let url: string;
  try {
    url = decryptLinkUrl(link.urlEnc, key, link.id);
  } catch {
    return failed("The stored address could not be read. Replace the address to link this calendar again.", 0);
  }
  const tz = await orgTz(db, link.orgId);
  const fetched = await fetchFeed(url, link.content, tz, fetcherOf(deps), now);
  if (!fetched.ok) return failed(fetched.message, fetched.requests);
  const counts = await db.transaction(async (tx) => {
    const [cur] = await tx.select().from(anywhereCalendarLinks).where(and(eq(anywhereCalendarLinks.id, link.id), eq(anywhereCalendarLinks.orgId, link.orgId))).for("update");
    // Removed, or its address replaced, while the old one was being fetched: leave it alone.
    if (!cur || cur.status !== "active" || cur.urlEnc !== link.urlEnc) return null;
    const c = await applyFeed(tx, cur, fetched.staged.events, localYmd(now, tz), tz, null);
    await tx.update(anywhereCalendarLinks).set({ lastFetchedAt: now, lastOkAt: now, lastError: null, consecutiveFailures: 0, backoffUntil: null, updatedAt: now }).where(eq(anywhereCalendarLinks.id, cur.id));
    if (c.added || c.updated || c.removed || link.consecutiveFailures > 0)
      await audit(tx, who, "anywhere.calendar_link.refresh", "anywhere_calendar_link", cur.id, { summary: `Refreshed linked calendar "${cur.label}": ${c.added} added, ${c.updated} updated, ${c.removed} removed` });
    return c;
  });
  if (!counts) return { ok: false, message: "This calendar changed while it was being refreshed.", requests: fetched.requests };
  return { ok: true, ...counts, requests: fetched.requests };
}

/** "Refresh now" for one link. Rate limited per link; the limit is taken before the fetch starts. */
export async function refreshLinkNow(db: DB, v: Viewer, linkId: string, deps: LinkDeps = {}): Promise<RefreshResult & { athleteId: string }> {
  const now = deps.now ?? new Date();
  if (!keyOf(deps)) throw new UserError("Calendar links are not set up on this server yet.");
  const link = await db.transaction(async (tx) => {
    const row = await linkForEdit(tx, v, linkId, true);
    if (row.status !== "active") throw new UserError("Confirm this calendar's preview first.");
    if (!row.urlEnc) throw new UserError("No address is stored for this calendar. Replace the address to refresh it.");
    if (row.lastManualRefreshAt && now.getTime() - row.lastManualRefreshAt.getTime() < MANUAL_REFRESH_MINUTES * 60_000) {
      const wait = Math.ceil((MANUAL_REFRESH_MINUTES * 60_000 - (now.getTime() - row.lastManualRefreshAt.getTime())) / 60_000);
      throw new UserError(`This calendar was just refreshed. You can refresh it again in ${wait} minute${wait === 1 ? "" : "s"}.`);
    }
    await tx.update(anywhereCalendarLinks).set({ lastManualRefreshAt: now }).where(eq(anywhereCalendarLinks.id, row.id));
    return row;
  });
  const res = await refreshOne(db, link, deps, actorOf(v));
  return { ...res, athleteId: link.athleteId };
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

/** A title that looks like a travel or rest day. Offered as an unticked box; nothing is marked unless the person ticks it. */
export type DaySuggestion = { uid: string; title: string; date: string; weekly: boolean; suggest: MarkedDayKind };
export type LinkPreview = { suggestions: DaySuggestion[]; total: number; byKind: { kind: SeasonEventKind; label: string; count: number }[]; first: { title: string; kind: SeasonEventKind; kindLabel: string; date: string; time: string | null; weekly: boolean }[]; warnings: string[]; skipped: number; fetchedAt: string };

export function previewOf(staged: CalendarLinkStaged, today: string): LinkPreview {
  const counts = new Map<SeasonEventKind, number>();
  for (const e of staged.events) counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1);
  const upcoming = staged.events.filter((e) => e.endsOn >= today);
  const first = (upcoming.length ? upcoming : staged.events).slice(0, 8).map((e) => ({ title: e.title ?? EVENT_KIND_LABEL[e.kind], kind: e.kind, kindLabel: EVENT_KIND_LABEL[e.kind], date: e.startsOn < today && e.weekdays ? today : e.startsOn, time: e.startTimeLocal, weekly: !!e.weekdays }));
  const suggestions: DaySuggestion[] = staged.events.filter((e) => e.suggest).slice(0, 40).map((e) => ({ uid: e.uid, title: e.title ?? "Untitled event", date: e.startsOn < today && e.weekdays ? today : e.startsOn, weekly: !!e.weekdays, suggest: e.suggest! }));
  return { suggestions, total: staged.events.length, byKind: SEASON_EVENT_KINDS.filter((k) => counts.has(k)).map((k) => ({ kind: k, label: EVENT_KIND_LABEL[k], count: counts.get(k)! })), first, warnings: staged.warnings, skipped: staged.skipped, fetchedAt: staged.fetchedAt };
}

/** What the page may show about a link. The address itself is never part of this. */
export type LinkView = {
  id: string;
  label: string;
  content: CalendarLinkContent;
  status: "pending" | "active";
  host: string;
  tail: string;
  hasAddress: boolean;
  lastFetchedAt: Date | null;
  lastOkAt: Date | null;
  lastError: string | null;
  retryAt: Date | null;
  canRefreshAt: Date | null;
  preview: (LinkPreview & { replacing: boolean; host: string; tail: string }) | null;
};

/** The athlete's linked calendars, for people who may edit the season. Others get an empty list. */
export async function linksForAthlete(tx: Tx, v: Viewer, athleteId: string, now = new Date()): Promise<LinkView[]> {
  const access = await anywhereAccess(tx, v, athleteId);
  if (!access?.canEditSeason) return [];
  const tz = await orgTz(tx, v.orgId);
  const today = localYmd(now, tz);
  const rows = await tx
    .select()
    .from(anywhereCalendarLinks)
    .where(and(eq(anywhereCalendarLinks.orgId, v.orgId), eq(anywhereCalendarLinks.athleteId, athleteId), ne(anywhereCalendarLinks.status, "removed")))
    .orderBy(asc(anywhereCalendarLinks.createdAt), asc(anywhereCalendarLinks.id));
  return rows.map((r) => ({
    id: r.id,
    label: r.label,
    content: r.content,
    status: r.status === "pending" ? "pending" : "active",
    host: r.urlHost,
    tail: r.urlTail,
    hasAddress: !!r.urlEnc,
    lastFetchedAt: r.lastFetchedAt,
    lastOkAt: r.lastOkAt,
    lastError: r.lastError,
    retryAt: r.lastError && r.backoffUntil && r.backoffUntil > now ? r.backoffUntil : null,
    canRefreshAt: r.lastManualRefreshAt && now.getTime() - r.lastManualRefreshAt.getTime() < MANUAL_REFRESH_MINUTES * 60_000 ? new Date(r.lastManualRefreshAt.getTime() + MANUAL_REFRESH_MINUTES * 60_000) : null,
    preview: r.staged ? { ...previewOf(r.staged, today), replacing: !!r.pendingUrlEnc, host: r.pendingUrlHost ?? r.urlHost, tail: r.pendingUrlTail ?? r.urlTail } : null,
  }));
}

// ---------------------------------------------------------------------------
// Nightly job
// ---------------------------------------------------------------------------

export type CalendarRefreshResult =
  | { skipped: string }
  | { date: string; linksDue: number; linksRefreshed: number; linksNotRead: number; eventsAdded: number; eventsUpdated: number; eventsRemoved: number; calendarRequests: number; linksLeft: number; previewsCleared: number };

/**
 * Refresh every due link of one organization: active, has an address, last fetched more than
 * `REFRESH_EVERY_HOURS` ago, and not waiting out a backoff after failures. Links are taken
 * stalest first and one at a time. A run stops at `MAX_REQUESTS_PER_RUN` outbound requests and,
 * when links are left, puts a continuation on the queue. One link failing never stops the rest.
 */
export async function runCalendarRefresh(db: DB, orgId: string, opts: LinkDeps & { maxRequests?: number; continuation?: number } = {}): Promise<CalendarRefreshResult> {
  const [org] = await db.select({ tz: organizations.timezone }).from(organizations).where(eq(organizations.id, orgId));
  if (!org) return { skipped: "organization not found" };
  const now = opts.now ?? new Date();
  const tz = org.tz || DEFAULT_TZ;
  const stale = new Date(now.getTime() - PENDING_PREVIEW_HOURS * 3_600_000);
  // Previews nobody confirmed: drop them, and with them the address that was stored for them.
  const cleared = await db.transaction(async (tx) => {
    const gone = await tx.delete(anywhereCalendarLinks).where(and(eq(anywhereCalendarLinks.orgId, orgId), eq(anywhereCalendarLinks.status, "pending"), lt(anywhereCalendarLinks.updatedAt, stale))).returning({ id: anywhereCalendarLinks.id });
    const reset = await tx
      .update(anywhereCalendarLinks)
      .set({ pendingUrlEnc: null, pendingUrlHost: null, pendingUrlTail: null, staged: null })
      .where(and(eq(anywhereCalendarLinks.orgId, orgId), eq(anywhereCalendarLinks.status, "active"), isNotNull(anywhereCalendarLinks.staged), lt(anywhereCalendarLinks.updatedAt, stale)))
      .returning({ id: anywhereCalendarLinks.id });
    return gone.length + reset.length;
  });
  const dueBefore = new Date(now.getTime() - REFRESH_EVERY_HOURS * 3_600_000);
  const due = await db
    .select()
    .from(anywhereCalendarLinks)
    .where(
      and(
        eq(anywhereCalendarLinks.orgId, orgId),
        eq(anywhereCalendarLinks.status, "active"),
        isNotNull(anywhereCalendarLinks.urlEnc),
        or(isNull(anywhereCalendarLinks.lastFetchedAt), lte(anywhereCalendarLinks.lastFetchedAt, dueBefore)),
        or(isNull(anywhereCalendarLinks.backoffUntil), lte(anywhereCalendarLinks.backoffUntil, now)),
      ),
    )
    .orderBy(sql`${anywhereCalendarLinks.lastFetchedAt} asc nulls first`, asc(anywhereCalendarLinks.id));
  const out = { date: localYmd(now, tz), linksDue: due.length, linksRefreshed: 0, linksNotRead: 0, eventsAdded: 0, eventsUpdated: 0, eventsRemoved: 0, calendarRequests: 0, linksLeft: 0, previewsCleared: cleared };
  if (!due.length) return out;
  if (!keyOf(opts)) return { skipped: "calendar links are not set up on this server (CALENDAR_TOKEN_KEY)" };
  const maxRequests = opts.maxRequests ?? MAX_REQUESTS_PER_RUN;
  let done = 0;
  for (const link of due) {
    if (out.calendarRequests >= maxRequests) break;
    done++;
    try {
      const r = await refreshOne(db, link, opts);
      out.calendarRequests += r.requests;
      if (r.ok) {
        out.linksRefreshed++;
        out.eventsAdded += r.added;
        out.eventsUpdated += r.updated;
        out.eventsRemoved += r.removed;
      } else out.linksNotRead++;
    } catch (e) {
      // Unexpected (a database error, say). Recorded without the address; the rest still run.
      out.linksNotRead++;
      log("warn", "calendar_link_refresh_failed", { linkId: link.id, error: e instanceof Error ? e.name : "unknown" });
    }
  }
  out.linksLeft = due.length - done;
  const n = opts.continuation ?? 0;
  if (out.linksLeft > 0 && n < MAX_CONTINUATIONS) {
    await db.transaction((tx) => enqueue(tx, { type: CALENDAR_REFRESH_JOB, orgId, payload: { orgId, continuation: n + 1 }, dedupeKey: `${CALENDAR_REFRESH_JOB}:${orgId}:${out.date}:more:${n + 1}`, maxAttempts: 3 }));
  }
  return out;
}
