import { and, asc, desc, eq, gte, inArray, isNull, lt, lte } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "@/db";
import {
  activitySessions,
  anywhereAfterChecks,
  anywhereCalendarLinks,
  anywhereSeasonEvents,
  anywhereSeasons,
  anywhereSportLogs,
  athletes,
  bodyRegionReports,
  deviceWorkouts,
  people,
  tasks,
  users,
  type AfterCheckParticipated,
  type LoggableEventKind,
} from "@/db/schema";
import { accessibleAthleteIds, athleteCapabilities, athleteScopeFilter, AuthzError, isStaff, requireOnAthlete, type Viewer } from "@/lib/authz/policy";
import { audit } from "@/lib/audit";
import { UserError } from "@/lib/actions";
import { spotSchema, writableSections } from "@/lib/checkins/core";
import { isValidSpot } from "@/lib/science/body-regions";
import { recordBodyReport } from "@/lib/science/bodymap";
import { addDaysYmd, localDayBounds, localYmd, startOfWeekYmd } from "@/lib/time";
import { athleteNames } from "@/lib/training/common";
import { AFTER_CHECK_VERSION } from "./after-check-questions";
import { orgCalendarSettings } from "./calendar-settings";
import { actorOf, anywhereAccess, EVENT_KIND_LABEL, isLoggableKind, optText, ymd } from "./common";
import { workoutMinutes } from "./device-common";
import { releaseWorkoutsFromEventDay } from "./device-reconcile";
import { ASSUMED_EVENT_MINUTES } from "./recommend";
import { eventLabel, eventOccurrences, upsertEventLoad, type Occurrence, type SeasonEvent } from "./season";

/**
 * After-activity check: the short questionnaire that opens once an outside event (practice, game,
 * tournament, private training, school workout) has ended. It replaces and extends the old
 * "How was practice?" form and keeps its load behaviour.
 *
 * Nothing is stored twice:
 * - minutes and effort go to the ONE `activity_sessions` row for that event day (source "sport"),
 *   written by `upsertEventLoad`, the same function the old form uses. Answering again updates
 *   that row in place, so sRPE, ACWR, monotony and strain need no change;
 * - a body spot goes to the existing body map (`recordBodyReport`), which also creates the
 *   existing coach review task for a pain report;
 * - everything else is one `anywhere_after_checks` row per event day.
 *
 * "It was cancelled" and "I did not go" write no load row and remove one that was logged for that
 * event day earlier. A day nobody answers stays unknown. Nothing here ever writes a zero.
 *
 * Who may answer: the athlete; a coach or staff member who may log training for them; and, for an
 * athlete under 13, a guardian who meets the existing `training.log_at_home` rule (stored and
 * shown as "logged by a parent"). Hurt, soreness and tiredness are health answers: writing them
 * needs the same rights the session check-ins ask for, and reading them needs health.read.
 * Effort, minutes and the self-review text follow training.read, like session RPE.
 */
export const AFTER_CHECK_MAX_DAYS_BACK = 30;

export type AfterCheckRow = typeof anywhereAfterChecks.$inferSelect;
export type AfterCheckSections = { effort: boolean; body: boolean; as: "athlete" | "guardian" | "staff" };

/** Which parts of the check this viewer may answer for this athlete. Everything comes from policy.ts. */
export async function afterCheckSections(tx: Tx, v: Viewer, athleteId: string, today: string): Promise<AfterCheckSections> {
  if (isStaff(v)) {
    const caps = await athleteCapabilities(tx, v, athleteId, { today });
    const effort = caps.has("training.log");
    return { effort, body: effort && caps.has("health.write"), as: "staff" };
  }
  // Athletes and guardians: the same rule the session check-ins use (src/lib/checkins/core.ts).
  const s = await writableSections(tx, v, athleteId, today);
  return { effort: s.has("effort"), body: s.has("effort") && s.has("body"), as: v.role === "guardian" ? "guardian" : "athlete" };
}

/** When answering opens: at the end if known, else at the start, else at the start of that local day. */
export function answerableFrom(o: Pick<Occurrence, "date" | "startsAt" | "endsAt">, tz: string): Date {
  return o.endsAt ?? o.startsAt ?? localDayBounds(o.date, tz).start;
}

/** When the event counts as over, for the open window and the reminder. */
export function endedAt(o: Pick<Occurrence, "date" | "startsAt" | "endsAt">, tz: string): Date {
  if (o.endsAt) return o.endsAt;
  if (o.startsAt) return new Date(o.startsAt.getTime() + ASSUMED_EVENT_MINUTES * 60_000);
  return localDayBounds(o.date, tz).end;
}

const optInt = (min: number, max: number, message: string) => z.preprocess((x) => (x === "" || x == null ? null : x), z.coerce.number({ message }).int(message).min(min, message).max(max, message).nullable()).optional();

export const afterCheckInput = z.object({
  eventId: z.string().uuid(),
  occurrenceDate: ymd,
  participated: z.enum(["yes", "cancelled", "did_not_go"], { message: "Choose one" }),
  durationMinutes: optInt(1, 600, "Enter the minutes (1 to 600)"),
  rpe: optInt(0, 10, "Choose how hard it felt"),
  wentWell: optText(300),
  improve: optText(300),
  playedRating: optInt(1, 5, "Choose 1 to 5"),
  /** "yes" / "no"; anything else is unanswered. */
  hurt: z.preprocess((x) => (x === "yes" ? true : x === "no" ? false : null), z.boolean().nullable()).optional(),
  spotView: z.string().optional(),
  spotRegion: z.string().optional(),
  spotSide: z.string().optional(),
  spotType: z.string().optional(),
  spotLevel: z.string().optional(),
  /** An untouched slider posts nothing, so missing means unanswered, never 0. */
  soreness: optInt(0, 10, "Choose 0 to 10"),
  fatigue: optInt(1, 5, "Choose 1 to 5"),
  coachNote: optText(300),
});

export type AfterCheckResult = { checkId: string; status: "created" | "updated"; participated: AfterCheckParticipated; load: number | null; sharpPain: boolean; loggedAs: "athlete" | "guardian" | "staff" };

async function eventFor(tx: Tx, v: Viewer, eventId: string): Promise<SeasonEvent> {
  const [e] = await tx.select().from(anywhereSeasonEvents).where(and(eq(anywhereSeasonEvents.id, eventId), eq(anywhereSeasonEvents.orgId, v.orgId)));
  if (!e) throw new AuthzError("Event not found.");
  return e;
}

/** Close a body report that the check replaced or withdrew before anyone reviewed it (same as the session check-ins do). */
async function closeReplacedReport(tx: Tx, orgId: string, reportId: string, now: Date) {
  const [r] = await tx.select().from(bodyRegionReports).where(and(eq(bodyRegionReports.id, reportId), eq(bodyRegionReports.orgId, orgId)));
  if (!r || r.reviewStatus !== "new") return;
  await tx.update(bodyRegionReports).set({ reviewStatus: "reviewed", reviewedAt: now, reviewNote: "Changed in the after-activity check (auto)" }).where(eq(bodyRegionReports.id, r.id));
  if (r.reviewTaskId) await tx.update(tasks).set({ status: "cancelled" }).where(and(eq(tasks.id, r.reviewTaskId), eq(tasks.orgId, orgId), inArray(tasks.status, ["open", "in_progress"])));
}

/**
 * Save (or change) the after-activity check for one event day. Idempotent per event day: a
 * second save updates the same check row and the same load row.
 */
export async function saveAfterCheck(tx: Tx, v: Viewer, raw: unknown, now = new Date()): Promise<AfterCheckResult> {
  const input = afterCheckInput.parse(raw);
  const e = await eventFor(tx, v, input.eventId);
  const { tz } = await orgCalendarSettings(tx, v.orgId);
  const today = localYmd(now, tz);
  const access = await anywhereAccess(tx, v, e.athleteId, today);
  if (!access) throw new AuthzError();
  const sections = await afterCheckSections(tx, v, e.athleteId, today);
  if (!sections.effort) throw new AuthzError();
  if (!isLoggableKind(e.kind)) throw new UserError("There is no check for a travel day or a rest day.");
  const [occ] = eventOccurrences(e, input.occurrenceDate, input.occurrenceDate);
  if (!occ) throw new UserError("That event is not on that day.");
  if (answerableFrom(occ, tz) > now) throw new UserError("You can answer once it has happened.");
  if (input.occurrenceDate < addDaysYmd(today, -AFTER_CHECK_MAX_DAYS_BACK)) throw new UserError(`Checks can be answered for up to ${AFTER_CHECK_MAX_DAYS_BACK} days back.`);

  const [existing] = await tx.select().from(anywhereAfterChecks).where(and(eq(anywhereAfterChecks.eventId, e.id), eq(anywhereAfterChecks.occurrenceDate, input.occurrenceDate), eq(anywhereAfterChecks.orgId, v.orgId))).for("update");
  const [priorLog] = await tx.select().from(anywhereSportLogs).where(and(eq(anywhereSportLogs.eventId, e.id), eq(anywhereSportLogs.occurrenceDate, input.occurrenceDate), eq(anywhereSportLogs.orgId, v.orgId)));
  const [a] = await tx.select({ isDemo: athletes.isDemo }).from(athletes).where(and(eq(athletes.id, e.athleteId), eq(athletes.orgId, v.orgId)));
  const kind = e.kind as LoggableEventKind;
  const base = { kind, title: eventLabel(e).slice(0, 120), questionSetVersion: AFTER_CHECK_VERSION, loggedBy: v.userId, loggedAs: sections.as, coachNote: input.coachNote ?? null, updatedAt: now, reviewedAt: null, reviewedBy: null, reviewNote: null };

  type Answers = Omit<typeof anywhereAfterChecks.$inferInsert, "orgId" | "athleteId" | "eventId" | "occurrenceDate" | "isDemo" | "id" | "createdAt">;
  let values: Answers;
  let load: number | null = null;
  let sharpPain = false;
  if (input.participated !== "yes") {
    // Cancelled or did not go: no load row, and never a zero. A row logged earlier for this day goes.
    if (priorLog) {
      await tx.delete(activitySessions).where(and(eq(activitySessions.id, priorLog.activitySessionId), eq(activitySessions.orgId, v.orgId)));
      await audit(tx, actorOf(v), "anywhere.sport.log_remove", "activity_session", priorLog.activitySessionId, { summary: `Removed the ${EVENT_KIND_LABEL[e.kind].toLowerCase()} load row for ${input.occurrenceDate}: ${input.participated === "cancelled" ? "it was cancelled" : "the athlete did not go"}` });
    }
    if (existing?.bodyReportId) await closeReplacedReport(tx, v.orgId, existing.bodyReportId, now);
    // Whatever a watch recorded at that time was something else: it stands alone again.
    await releaseWorkoutsFromEventDay(tx, { orgId: v.orgId, eventId: e.id, date: input.occurrenceDate, now });
    values = { ...base, participated: input.participated, sportLogId: null, wentWell: null, improve: null, playedRating: null, hurt: null, bodyReportId: null, soreness: null, fatigue: null };
  } else {
    const fieldErrors: Record<string, string> = {};
    if (input.durationMinutes == null) fieldErrors.durationMinutes = "Enter the minutes";
    if (input.rpe == null) fieldErrors.rpe = "Choose how hard it felt";
    if (Object.keys(fieldErrors).length) throw new UserError("Add how long it was and how hard it felt.", fieldErrors);
    const res = await upsertEventLoad(tx, v, { event: e, occurrenceDate: input.occurrenceDate, durationMinutes: input.durationMinutes!, rpe: input.rpe! });
    load = res.load;
    values = { ...base, participated: "yes", sportLogId: res.sportLogId, wentWell: input.wentWell ?? null, improve: input.improve ?? null, playedRating: kind === "game" || kind === "tournament" ? (input.playedRating ?? null) : null };
    if (sections.body) {
      const hurt = input.hurt ?? null;
      let bodyReportId = existing?.bodyReportId ?? null;
      const spot = hurt ? spotSchema.safeParse({ view: input.spotView, region: input.spotRegion, side: input.spotSide, type: input.spotType, level: input.spotLevel }) : null;
      const wanted = spot?.success ? spot.data : null;
      const [current] = bodyReportId ? await tx.select().from(bodyRegionReports).where(and(eq(bodyRegionReports.id, bodyReportId), eq(bodyRegionReports.orgId, v.orgId))) : [];
      const wantedKind = wanted ? (wanted.type === "sharp" ? "pain" : "soreness") : null;
      const same = !!current && !!wanted && current.view === wanted.view && current.region === wanted.region && current.side === wanted.side && current.kind === wantedKind && current.severity === wanted.level;
      if (!same) {
        if (current) await closeReplacedReport(tx, v.orgId, current.id, now);
        bodyReportId = null;
        if (wanted && wantedKind) {
          if (!isValidSpot(wanted.view, wanted.region, wanted.side)) throw new UserError("Please tap the spot again.", { spot: "That spot is not valid" });
          // The existing body map storage, which also raises the existing coach review task for a pain report.
          const rep = await recordBodyReport(tx, { orgId: v.orgId, athleteId: e.athleteId, view: wanted.view, region: wanted.region, side: wanted.side, kind: wantedKind, severity: wanted.level, note: null, reportedBy: v.userId, auditActor: actorOf(v) }, now);
          bodyReportId = rep.id;
        }
      }
      sharpPain = wanted?.type === "sharp";
      values = { ...values, hurt, bodyReportId: hurt ? bodyReportId : null, soreness: input.soreness ?? null, fatigue: input.fatigue ?? null };
    }
    // Without the right to answer the health part, what the athlete answered there is left as it is.
  }

  let id: string;
  if (existing) {
    await tx.update(anywhereAfterChecks).set(values).where(eq(anywhereAfterChecks.id, existing.id));
    id = existing.id;
  } else {
    const [row] = await tx
      .insert(anywhereAfterChecks)
      .values({ ...values, orgId: v.orgId, athleteId: e.athleteId, eventId: e.id, occurrenceDate: input.occurrenceDate, isDemo: a?.isDemo ?? false })
      .returning({ id: anywhereAfterChecks.id });
    id = row.id;
  }
  // The audit line names what was answered, never the health answers themselves.
  await audit(tx, actorOf(v), existing ? "anywhere.after_check.update" : "anywhere.after_check.save", "anywhere_after_check", id, {
    summary: `After-activity check for ${EVENT_KIND_LABEL[e.kind].toLowerCase()} on ${input.occurrenceDate}: ${input.participated === "yes" ? "took part" : input.participated === "cancelled" ? "cancelled" : "did not go"}${sections.as === "guardian" ? " (logged by a parent)" : sections.as === "staff" ? " (entered by staff)" : ""}`,
  });
  return { checkId: id, status: existing ? "updated" : "created", participated: input.participated, load, sharpPain, loggedAs: sections.as };
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

export type AfterCheckAnswers = {
  participated: AfterCheckParticipated;
  durationMinutes: number | null;
  rpe: number | null;
  wentWell: string | null;
  improve: string | null;
  playedRating: number | null;
  coachNote: string | null;
  loggedAs: "athlete" | "guardian" | "staff";
  /** Set only when a staff member marked this check reviewed. */
  review: CheckReview | null;
  /** undefined = the viewer may not see health answers. */
  health: { hurt: boolean | null; soreness: number | null; fatigue: number | null; spot: { view: "front" | "back"; region: string; side: string; type: "ache" | "sharp"; level: number } | null } | undefined;
};

export type AfterCheckTarget = {
  athleteId: string;
  firstName: string;
  eventId: string;
  date: string;
  kind: LoggableEventKind;
  title: string;
  source: string;
  startsAt: Date | null;
  defaultMinutes: number | null;
  /**
   * Minutes a watch or tracker recorded for this event day (workouts attached to it). null = none.
   * undefined = the viewer may not see training data. Offered as a visible, editable starting
   * value while the check is unanswered; what a person types always wins.
   */
  watchMinutes: number | null | undefined;
  state: "open" | "not_yet" | "too_old" | "not_allowed";
  sections: AfterCheckSections;
  canSeeTraining: boolean;
  canSeeHealth: boolean;
  /** null = no check yet; undefined = the viewer may not see it. */
  answers: AfterCheckAnswers | null | undefined;
};

/** Everything the check page needs for one event day, already filtered to what this viewer may see. */
export async function afterCheckTarget(tx: Tx, v: Viewer, eventId: string, date: string, now = new Date()): Promise<AfterCheckTarget> {
  if (!ymd.safeParse(date).success || !z.string().uuid().safeParse(eventId).success) throw new AuthzError("Event not found.");
  const e = await eventFor(tx, v, eventId);
  const { tz } = await orgCalendarSettings(tx, v.orgId);
  const today = localYmd(now, tz);
  const access = await anywhereAccess(tx, v, e.athleteId, today);
  if (!access?.canSeeSeason) throw new AuthzError();
  if (!isLoggableKind(e.kind)) throw new AuthzError("Event not found.");
  const [occ] = eventOccurrences(e, date, date);
  if (!occ) throw new AuthzError("Event not found.");
  const sections = await afterCheckSections(tx, v, e.athleteId, today);
  const canSeeHealth = access.caps.has("health.read");
  const [src] = await tx
    .select({ team: anywhereSeasons.teamName, link: anywhereCalendarLinks.label })
    .from(anywhereSeasonEvents)
    .leftJoin(anywhereSeasons, eq(anywhereSeasons.id, anywhereSeasonEvents.seasonId))
    .leftJoin(anywhereCalendarLinks, eq(anywhereCalendarLinks.id, anywhereSeasonEvents.calendarLinkId))
    .where(and(eq(anywhereSeasonEvents.id, e.id), eq(anywhereSeasonEvents.orgId, v.orgId)));
  let answers: AfterCheckAnswers | null | undefined = undefined;
  if (access.canSeeTraining) {
    const [row] = await tx.select().from(anywhereAfterChecks).where(and(eq(anywhereAfterChecks.eventId, e.id), eq(anywhereAfterChecks.occurrenceDate, date), eq(anywhereAfterChecks.orgId, v.orgId)));
    const [log] = await tx
      .select({ min: activitySessions.durationMinutes, rpe: activitySessions.sessionRpe })
      .from(anywhereSportLogs)
      .innerJoin(activitySessions, eq(activitySessions.id, anywhereSportLogs.activitySessionId))
      .where(and(eq(anywhereSportLogs.eventId, e.id), eq(anywhereSportLogs.occurrenceDate, date), eq(anywhereSportLogs.orgId, v.orgId)));
    if (!row && !log) answers = null;
    else {
      let spot: NonNullable<AfterCheckAnswers["health"]>["spot"] = null;
      if (canSeeHealth && row?.bodyReportId) {
        const [r] = await tx.select().from(bodyRegionReports).where(and(eq(bodyRegionReports.id, row.bodyReportId), eq(bodyRegionReports.orgId, v.orgId)));
        if (r) spot = { view: r.view, region: r.region, side: r.side, type: r.kind === "pain" ? "sharp" : "ache", level: r.severity };
      }
      answers = {
        // A day logged with the old "How was practice?" form has a load row and no check: that is a yes.
        participated: row?.participated ?? "yes",
        durationMinutes: log?.min ?? null,
        rpe: log?.rpe ?? null,
        wentWell: row?.wentWell ?? null,
        improve: row?.improve ?? null,
        playedRating: row?.playedRating ?? null,
        coachNote: row?.coachNote ?? null,
        loggedAs: row?.loggedAs ?? "athlete",
        review: row ? reviewOf(row, await reviewerFirstNames(tx, v.orgId, [row.reviewedBy])) : null,
        health: canSeeHealth ? { hurt: row?.hurt ?? null, soreness: row?.soreness ?? null, fatigue: row?.fatigue ?? null, spot } : undefined,
      };
    }
  }
  const state: AfterCheckTarget["state"] = !sections.effort ? "not_allowed" : answerableFrom(occ, tz) > now ? "not_yet" : date < addDaysYmd(today, -AFTER_CHECK_MAX_DAYS_BACK) ? "too_old" : "open";
  return {
    athleteId: e.athleteId,
    firstName: access.firstName,
    eventId: e.id,
    date,
    kind: e.kind,
    title: eventLabel(e),
    source: src?.team ?? src?.link ?? "",
    startsAt: occ.startsAt,
    defaultMinutes: e.durationMinutes,
    watchMinutes: access.canSeeTraining ? await watchMinutesOn(tx, v.orgId, e.id, date) : undefined,
    state,
    sections,
    canSeeTraining: access.canSeeTraining,
    canSeeHealth,
    answers,
  };
}

/** Minutes from watch workouts attached to one event day. Kept here (not imported from device-workouts.ts) to avoid an import cycle. */
async function watchMinutesOn(tx: Tx, orgId: string, eventId: string, date: string): Promise<number | null> {
  const rows = await tx
    .select({ s: deviceWorkouts.durationSeconds })
    .from(deviceWorkouts)
    .where(and(eq(deviceWorkouts.orgId, orgId), eq(deviceWorkouts.matchedEventId, eventId), eq(deviceWorkouts.matchedEventDate, date), inArray(deviceWorkouts.matchState, ["auto", "person"]), isNull(deviceWorkouts.duplicateOfId)));
  return rows.length ? rows.reduce((n, r) => n + workoutMinutes(r.s), 0) : null;
}

export type OpenCheck = { eventId: string; date: string; kind: LoggableEventKind; title: string; source: string; startsAt: Date | null; endedAt: Date; /** When the last loggable event of that event day is over (the reminder waits for it). */ dayEndsAt: Date; /** Inside the configured window (shown on Athlete Home). Later ones stay answerable from the calendar. */ inWindow: boolean };

/**
 * Event days that are over and have no check and no load row yet, newest first, back to the
 * 30-day limit. Returns null when the viewer may not see training data for this athlete.
 */
export async function openAfterChecks(tx: Tx, v: Viewer, athleteId: string, now = new Date()): Promise<{ items: OpenCheck[]; canAnswer: boolean; windowHours: number } | null> {
  const { settings, tz } = await orgCalendarSettings(tx, v.orgId);
  const today = localYmd(now, tz);
  const access = await anywhereAccess(tx, v, athleteId, today);
  if (!access?.canSeeTraining) return null;
  const sections = await afterCheckSections(tx, v, athleteId, today);
  const items = await dueChecksFor(tx, v.orgId, athleteId, now, tz, settings.afterCheck.windowHours);
  return { items, canAnswer: sections.effort, windowHours: settings.afterCheck.windowHours };
}

/** Shared by the pages and the reminder job. No access check here: callers have done it (or are the system). */
export async function dueChecksFor(tx: Tx, orgId: string, athleteId: string, now: Date, tz: string, windowHours: number): Promise<OpenCheck[]> {
  const today = localYmd(now, tz);
  const from = addDaysYmd(today, -AFTER_CHECK_MAX_DAYS_BACK);
  const rows = await tx
    .select({ e: anywhereSeasonEvents, team: anywhereSeasons.teamName, link: anywhereCalendarLinks.label })
    .from(anywhereSeasonEvents)
    .leftJoin(anywhereSeasons, eq(anywhereSeasons.id, anywhereSeasonEvents.seasonId))
    .leftJoin(anywhereCalendarLinks, eq(anywhereCalendarLinks.id, anywhereSeasonEvents.calendarLinkId))
    .where(and(eq(anywhereSeasonEvents.orgId, orgId), eq(anywhereSeasonEvents.athleteId, athleteId), lte(anywhereSeasonEvents.startsOn, today), gte(anywhereSeasonEvents.endsOn, from)));
  const loggable = rows.filter((r) => isLoggableKind(r.e.kind));
  if (!loggable.length) return [];
  const done = new Set<string>();
  const checks = await tx.select({ eventId: anywhereAfterChecks.eventId, date: anywhereAfterChecks.occurrenceDate }).from(anywhereAfterChecks).where(and(eq(anywhereAfterChecks.orgId, orgId), eq(anywhereAfterChecks.athleteId, athleteId), gte(anywhereAfterChecks.occurrenceDate, from)));
  const logs = await tx.select({ eventId: anywhereSportLogs.eventId, date: anywhereSportLogs.occurrenceDate }).from(anywhereSportLogs).where(and(eq(anywhereSportLogs.orgId, orgId), eq(anywhereSportLogs.athleteId, athleteId), gte(anywhereSportLogs.occurrenceDate, from)));
  for (const r of [...checks, ...logs]) if (r.eventId) done.add(`${r.eventId}:${r.date}`);
  const out: OpenCheck[] = [];
  const dayEnd = new Map<string, Date>();
  for (const r of loggable) {
    for (const o of eventOccurrences(r.e, from, today)) {
      const ended = endedAt(o, tz);
      const prev = dayEnd.get(o.date);
      if (!prev || ended > prev) dayEnd.set(o.date, ended);
      if (done.has(`${o.eventId}:${o.date}`) || answerableFrom(o, tz) > now) continue;
      out.push({ eventId: o.eventId, date: o.date, kind: o.kind as LoggableEventKind, title: eventLabel(r.e), source: r.team ?? r.link ?? "", startsAt: o.startsAt, endedAt: ended, dayEndsAt: ended, inWindow: now.getTime() - ended.getTime() <= windowHours * 3_600_000 });
    }
  }
  for (const o of out) o.dayEndsAt = dayEnd.get(o.date) ?? o.endedAt;
  return out.sort((a, b) => b.date.localeCompare(a.date) || (b.startsAt?.getTime() ?? 0) - (a.startsAt?.getTime() ?? 0) || a.eventId.localeCompare(b.eventId));
}

export type AfterCheckHistoryRow = {
  id: string;
  athleteId: string;
  date: string;
  kind: LoggableEventKind;
  title: string;
  eventId: string | null;
  participated: AfterCheckParticipated;
  durationMinutes: number | null;
  rpe: number | null;
  /** minutes x effort (srpe_load_v1). Null when either is missing. */
  load: number | null;
  wentWell: string | null;
  improve: string | null;
  playedRating: number | null;
  coachNote: string | null;
  loggedAs: "athlete" | "guardian" | "staff";
  reviewedAt: Date | null;
  /**
   * Set only when a staff member marked the check reviewed (never by opening a page, never by a
   * job). `by` is the reviewer's first name.
   */
  review: CheckReview | null;
  createdAt: Date;
  /** When the answers shown here were sent (a changed check counts from the change). */
  answeredAt: Date;
  /** undefined = the viewer may not see health answers for this athlete. */
  health: { hurt: boolean | null; soreness: number | null; fatigue: number | null; sharp: boolean } | undefined;
};

export type CheckReview = { at: Date; by: string; note: string | null };

/** First names of the staff who reviewed, for "Reviewed by <first name>". Falls back to the account name without a title. */
export async function reviewerFirstNames(tx: Tx, orgId: string, userIds: readonly (string | null)[]): Promise<Map<string, string>> {
  const ids = [...new Set(userIds.filter((x): x is string => !!x))];
  if (!ids.length) return new Map();
  const rows = await tx
    .select({ id: users.id, display: users.displayName, first: people.firstName, preferred: people.preferredName })
    .from(users)
    .leftJoin(people, eq(people.id, users.personId))
    .where(and(eq(users.orgId, orgId), inArray(users.id, ids)));
  return new Map(rows.map((r) => [r.id, r.preferred ?? r.first ?? (r.display.replace(/^coach\s+/i, "").split(/\s+/)[0] || "a coach")]));
}

/** Pure: the review of one check row, or null. A row with no reviewer is never shown as reviewed. */
export function reviewOf(r: Pick<AfterCheckRow, "reviewedAt" | "reviewedBy" | "reviewNote">, names: ReadonlyMap<string, string>): CheckReview | null {
  if (!r.reviewedAt || !r.reviewedBy) return null;
  return { at: r.reviewedAt, by: names.get(r.reviewedBy) ?? "a coach", note: r.reviewNote };
}

async function toHistory(tx: Tx, orgId: string, rows: AfterCheckRow[], health: (athleteId: string) => boolean): Promise<AfterCheckHistoryRow[]> {
  if (!rows.length) return [];
  const reviewers = await reviewerFirstNames(tx, orgId, rows.map((r) => r.reviewedBy));
  const logIds = rows.map((r) => r.sportLogId).filter((x): x is string => !!x);
  const logs = logIds.length
    ? await tx
        .select({ id: anywhereSportLogs.id, min: activitySessions.durationMinutes, rpe: activitySessions.sessionRpe })
        .from(anywhereSportLogs)
        .innerJoin(activitySessions, eq(activitySessions.id, anywhereSportLogs.activitySessionId))
        .where(and(eq(anywhereSportLogs.orgId, orgId), inArray(anywhereSportLogs.id, logIds)))
    : [];
  const byLog = new Map(logs.map((l) => [l.id, l]));
  const reportIds = rows.filter((r) => r.bodyReportId && health(r.athleteId)).map((r) => r.bodyReportId!);
  const reports = reportIds.length ? await tx.select({ id: bodyRegionReports.id, kind: bodyRegionReports.kind }).from(bodyRegionReports).where(and(eq(bodyRegionReports.orgId, orgId), inArray(bodyRegionReports.id, reportIds))) : [];
  const sharp = new Set(reports.filter((r) => r.kind === "pain").map((r) => r.id));
  return rows.map((r) => {
    const log = r.sportLogId ? byLog.get(r.sportLogId) : undefined;
    const min = log?.min ?? null;
    const rpe = log?.rpe ?? null;
    return {
      id: r.id,
      athleteId: r.athleteId,
      date: r.occurrenceDate,
      kind: r.kind,
      title: r.title,
      eventId: r.eventId,
      participated: r.participated,
      durationMinutes: min,
      rpe,
      load: min != null && rpe != null ? min * rpe : null,
      wentWell: r.wentWell,
      improve: r.improve,
      playedRating: r.playedRating,
      coachNote: r.coachNote,
      loggedAs: r.loggedAs,
      reviewedAt: r.reviewedAt,
      review: reviewOf(r, reviewers),
      createdAt: r.createdAt,
      answeredAt: r.updatedAt,
      health: health(r.athleteId) ? { hurt: r.hurt, soreness: r.soreness, fatigue: r.fatigue, sharp: !!r.bodyReportId && sharp.has(r.bodyReportId) } : undefined,
    };
  });
}

/** An athlete's checks, newest first. Needs training.read; health answers only with health.read. */
export async function afterCheckHistory(tx: Tx, v: Viewer, athleteId: string, opts: { days?: number; limit?: number; now?: Date } = {}): Promise<AfterCheckHistoryRow[]> {
  await requireOnAthlete(tx, v, athleteId, "training.read");
  const { tz } = await orgCalendarSettings(tx, v.orgId);
  const today = localYmd(opts.now ?? new Date(), tz);
  const caps = await athleteCapabilities(tx, v, athleteId, { today });
  const rows = await tx
    .select()
    .from(anywhereAfterChecks)
    .where(and(eq(anywhereAfterChecks.orgId, v.orgId), eq(anywhereAfterChecks.athleteId, athleteId), gte(anywhereAfterChecks.occurrenceDate, addDaysYmd(today, -(opts.days ?? 90)))))
    .orderBy(desc(anywhereAfterChecks.occurrenceDate), desc(anywhereAfterChecks.createdAt))
    .limit(opts.limit ?? 200);
  return toHistory(tx, v.orgId, rows, () => caps.has("health.read"));
}

export type TrendRow = { weekStart: string; kind: LoggableEventKind; sessions: number; minutes: number; avgEffort: number | null };

/** Pure: effort and minutes per kind per week (Monday start), from checks where the athlete took part. Weeks with nothing logged have no row (unknown, not zero). */
export function afterCheckTrends(rows: readonly Pick<AfterCheckHistoryRow, "date" | "kind" | "participated" | "durationMinutes" | "rpe">[]): TrendRow[] {
  const map = new Map<string, { weekStart: string; kind: LoggableEventKind; sessions: number; minutes: number; effort: number[] }>();
  for (const r of rows) {
    if (r.participated !== "yes" || r.durationMinutes == null) continue;
    const weekStart = startOfWeekYmd(r.date);
    const key = `${weekStart}:${r.kind}`;
    const cur = map.get(key) ?? { weekStart, kind: r.kind, sessions: 0, minutes: 0, effort: [] };
    cur.sessions++;
    cur.minutes += r.durationMinutes;
    if (r.rpe != null) cur.effort.push(r.rpe);
    map.set(key, cur);
  }
  return [...map.values()]
    .map((x) => ({ weekStart: x.weekStart, kind: x.kind, sessions: x.sessions, minutes: x.minutes, avgEffort: x.effort.length ? Math.round((x.effort.reduce((a, b) => a + b, 0) / x.effort.length) * 10) / 10 : null }))
    .sort((a, b) => b.weekStart.localeCompare(a.weekStart) || a.kind.localeCompare(b.kind));
}

export type ReviewQueueRow = AfterCheckHistoryRow & { athleteName: string; loggedByName: string | null; /** Waiting longer than the configured number of days. Shown first. */ stale: boolean };

/**
 * Coach review queue: after-activity checks for athletes in the viewer's training scope. Staff
 * only. Checks that have waited longer than the configured number of days come first (longest
 * wait first), then the rest, newest first. Reading the queue never marks anything reviewed.
 */
export async function afterCheckReviewQueue(tx: Tx, v: Viewer, opts: { includeReviewed?: boolean; limit?: number; now?: Date; athleteId?: string } = {}): Promise<ReviewQueueRow[]> {
  if (!isStaff(v)) throw new AuthzError();
  const scope = await accessibleAthleteIds(tx, v, "training.read");
  const now = opts.now ?? new Date();
  const limit = opts.limit ?? 30;
  const { settings, tz } = await orgCalendarSettings(tx, v.orgId);
  const staleBefore = new Date(now.getTime() - settings.afterCheck.reviewStaleDays * 86_400_000);
  const base = and(eq(anywhereAfterChecks.orgId, v.orgId), athleteScopeFilter(scope, anywhereAfterChecks.athleteId), opts.athleteId ? eq(anywhereAfterChecks.athleteId, opts.athleteId) : undefined);
  const staleRows = await tx
    .select()
    .from(anywhereAfterChecks)
    .where(and(base, isNull(anywhereAfterChecks.reviewedAt), lt(anywhereAfterChecks.updatedAt, staleBefore)))
    .orderBy(asc(anywhereAfterChecks.updatedAt), asc(anywhereAfterChecks.id))
    .limit(limit);
  const staleIds = new Set(staleRows.map((r) => r.id));
  const recent = await tx
    .select()
    .from(anywhereAfterChecks)
    .where(and(base, opts.includeReviewed ? undefined : isNull(anywhereAfterChecks.reviewedAt)))
    .orderBy(desc(anywhereAfterChecks.updatedAt), desc(anywhereAfterChecks.id))
    .limit(limit + staleRows.length);
  const rows = [...staleRows, ...recent.filter((r) => !staleIds.has(r.id))].slice(0, limit);
  const today = localYmd(now, tz);
  const healthOk = new Map<string, boolean>();
  for (const id of new Set(rows.map((r) => r.athleteId))) healthOk.set(id, (await athleteCapabilities(tx, v, id, { today })).has("health.read"));
  const names = await athleteNames(tx, v.orgId, rows.map((r) => r.athleteId));
  const parentIds = [...new Set(rows.filter((r) => r.loggedAs === "guardian" && r.loggedBy).map((r) => r.loggedBy!))];
  const parents = parentIds.length ? await tx.select({ id: users.id, name: users.displayName }).from(users).where(and(eq(users.orgId, v.orgId), inArray(users.id, parentIds))) : [];
  const history = await toHistory(tx, v.orgId, rows, (id) => healthOk.get(id) === true);
  return history.map((h, i) => ({ ...h, athleteName: names.get(h.athleteId) ?? "Athlete", loggedByName: h.loggedAs === "guardian" ? (parents.find((p) => p.id === rows[i].loggedBy)?.name ?? null) : null, stale: staleIds.has(h.id) }));
}

export const reviewNoteInput = z.preprocess((x) => (typeof x === "string" && x.trim() === "" ? null : x), z.string().trim().max(300, "Keep the note to 300 characters").nullable().optional());

/**
 * A staff member marks one check reviewed, with an optional short note to the athlete. This is
 * the ONLY way a check becomes reviewed: it needs a signed-in staff member who may write training
 * for that athlete, and it stores who and when. Opening a page, a scheduled job or a seed without
 * a staff actor never sets it. Changing the answers afterwards clears the review (saveAfterCheck).
 */
export async function markAfterCheckReviewed(tx: Tx, v: Viewer, checkId: string, now = new Date(), opts: { note?: string | null } = {}): Promise<boolean> {
  if (!isStaff(v)) throw new AuthzError();
  const note = reviewNoteInput.parse(opts.note) ?? null;
  const [c] = await tx.select().from(anywhereAfterChecks).where(and(eq(anywhereAfterChecks.id, checkId), eq(anywhereAfterChecks.orgId, v.orgId))).for("update");
  if (!c) throw new AuthzError();
  await requireOnAthlete(tx, v, c.athleteId, "training.write");
  // Already reviewed and nothing new to say: leave the first reviewer and time as they are.
  if (c.reviewedAt && (note === null || note === c.reviewNote)) return false;
  await tx.update(anywhereAfterChecks).set({ reviewedAt: now, reviewedBy: v.userId, reviewNote: note ?? c.reviewNote }).where(eq(anywhereAfterChecks.id, c.id));
  await audit(tx, actorOf(v), "anywhere.after_check.review", "anywhere_after_check", c.id, {
    summary: `Reviewed the after-activity check for ${EVENT_KIND_LABEL[c.kind].toLowerCase()} on ${c.occurrenceDate}${note ? " and left a note for the athlete" : ""}`,
  });
  return true;
}

export const reviewWeekInput = z.object({ athleteId: z.string().uuid(), weekStart: ymd, note: reviewNoteInput });

/**
 * "Mark all for this athlete this week": every unreviewed check of that athlete whose event day
 * falls in the Monday-to-Sunday week. Each one is marked and audited on its own. A note, when
 * given, goes on the newest check of the week only, so the athlete reads it once.
 */
export async function markWeekReviewed(tx: Tx, v: Viewer, raw: unknown, now = new Date()): Promise<{ marked: number }> {
  if (!isStaff(v)) throw new AuthzError();
  const input = reviewWeekInput.parse(raw);
  await requireOnAthlete(tx, v, input.athleteId, "training.write");
  const weekStart = startOfWeekYmd(input.weekStart);
  const rows = await tx
    .select({ id: anywhereAfterChecks.id })
    .from(anywhereAfterChecks)
    .where(and(eq(anywhereAfterChecks.orgId, v.orgId), eq(anywhereAfterChecks.athleteId, input.athleteId), isNull(anywhereAfterChecks.reviewedAt), gte(anywhereAfterChecks.occurrenceDate, weekStart), lte(anywhereAfterChecks.occurrenceDate, addDaysYmd(weekStart, 6))))
    .orderBy(desc(anywhereAfterChecks.occurrenceDate), desc(anywhereAfterChecks.updatedAt));
  let marked = 0;
  for (const [i, r] of rows.entries()) if (await markAfterCheckReviewed(tx, v, r.id, now, { note: i === 0 ? input.note : null })) marked++;
  return { marked };
}
