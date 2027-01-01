import { sql } from "drizzle-orm";
import { boolean, date, index, integer, jsonb, pgTable, text, uniqueIndex, uuid, type AnyPgColumn } from "drizzle-orm/pg-core";
import { createdAt, id, isDemo, orgId, ts, updatedAt } from "./_common";
import { athletes, groups, users } from "./core";
import { bookings } from "./scheduling";
import { activitySessions, bodyRegionReports } from "./science";
import { exercises, workouts } from "./training";

/**
 * Anywhere module (docs/modules/anywhere.md): what an athlete does on days they are NOT in the
 * gym. On Your Own sessions (coach-curated, built from the existing exercise library), the
 * athlete's own sport season, and logs of outside practice and games. No health values live
 * here; RPE and duration follow the same access as the existing load data (training.read/log).
 */

export const ANYWHERE_CATEGORIES = ["mobility", "recovery", "core", "speed_agility", "bodyweight_strength", "travel", "pre_game_warmup"] as const;
export type AnywhereCategory = (typeof ANYWHERE_CATEGORIES)[number];
export const ANYWHERE_EQUIPMENT = ["none", "band", "ball", "field"] as const;
export type AnywhereEquipment = (typeof ANYWHERE_EQUIPMENT)[number];
export type AnywhereSessionStatus = "draft" | "published" | "archived";

/** A short coach-curated session an athlete can do anywhere. */
export const anywhereSessions = pgTable(
  "anywhere_sessions",
  {
    id: id(),
    orgId: orgId(),
    title: text("title").notNull(),
    description: text("description"),
    category: text("category").$type<AnywhereCategory>().notNull(),
    durationMinutes: integer("duration_minutes").notNull(),
    /** Everything the athlete needs. ["none"] means no equipment at all. */
    equipment: jsonb("equipment").$type<AnywhereEquipment[]>().notNull().default(["none"]),
    /** Athletes under 13 (or with no birthday on file) only ever see sessions with this set. */
    suitableUnder13: boolean("suitable_under_13").notNull().default(false),
    status: text("status").$type<AnywhereSessionStatus>().notNull().default("draft"),
    /** Seeded starting points for coaches to edit; labelled "Sample" everywhere. */
    isSample: boolean("is_sample").notNull().default(false),
    createdBy: uuid("created_by").references(() => users.id),
    isDemo: isDemo(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("anywhere_sessions_org_idx").on(t.orgId, t.status, t.category)],
);

/** One step = one exercise from the existing library, plus what to do. Cues and media come from the exercise. */
export const anywhereSessionSteps = pgTable(
  "anywhere_session_steps",
  {
    id: id(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => anywhereSessions.id, { onDelete: "cascade" }),
    sortOrder: integer("sort_order").notNull(),
    exerciseId: uuid("exercise_id")
      .notNull()
      .references(() => exercises.id),
    /** Plain text, e.g. "2 rounds of 30 seconds each side". */
    prescription: text("prescription").notNull(),
    /** Optional extra cue for this session; the exercise's own coaching notes are shown as well. */
    cue: text("cue"),
  },
  (t) => [index("anywhere_steps_session_idx").on(t.sessionId, t.sortOrder)],
);

/**
 * "Do this on your own": one specific session, or any session from a category, a number of
 * times inside a date window, for one athlete or one group.
 */
export const anywhereAssignments = pgTable(
  "anywhere_assignments",
  {
    id: id(),
    orgId: orgId(),
    sessionId: uuid("session_id").references(() => anywhereSessions.id),
    category: text("category").$type<AnywhereCategory>(),
    athleteId: uuid("athlete_id").references(() => athletes.id),
    groupId: uuid("group_id").references(() => groups.id),
    startDate: date("start_date").notNull(),
    endDate: date("end_date").notNull(),
    targetCount: integer("target_count").notNull().default(1),
    note: text("note"),
    assignedBy: uuid("assigned_by").references(() => users.id),
    cancelledAt: ts("cancelled_at"),
    isDemo: isDemo(),
    createdAt: createdAt(),
  },
  (t) => [index("anywhere_assign_athlete_idx").on(t.orgId, t.athleteId, t.endDate), index("anywhere_assign_group_idx").on(t.orgId, t.groupId, t.endDate)],
);

/**
 * A finished On Your Own session. Its own record (never a workout or a booking). `clientKey`
 * comes from the device so an offline retry can never create a second row.
 */
export const anywhereCompletions = pgTable(
  "anywhere_completions",
  {
    id: id(),
    orgId: orgId(),
    athleteId: uuid("athlete_id")
      .notNull()
      .references(() => athletes.id),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => anywhereSessions.id),
    /** Snapshots, so history reads the same after a coach edits or archives the session. */
    sessionTitle: text("session_title").notNull(),
    category: text("category").$type<AnywhereCategory>().notNull(),
    clientKey: text("client_key").notNull(),
    completedAt: ts("completed_at").notNull(),
    /** Facility-local calendar date of completion. */
    localDate: date("local_date").notNull(),
    stepsDone: integer("steps_done").notNull(),
    stepsTotal: integer("steps_total").notNull(),
    /** Optional. Null means "not given", never 0. */
    durationMinutes: integer("duration_minutes"),
    rpe: integer("rpe"),
    /** Set only when both RPE and duration were given: the load row with source "on_your_own". */
    activitySessionId: uuid("activity_session_id").references(() => activitySessions.id, { onDelete: "set null" }),
    loggedBy: uuid("logged_by").references(() => users.id),
    /** Who entered it: the athlete, a guardian on behalf of an athlete under 13, or staff. */
    loggedAs: text("logged_as").$type<"athlete" | "guardian" | "staff">().notNull().default("athlete"),
    reviewedAt: ts("reviewed_at"),
    reviewedBy: uuid("reviewed_by").references(() => users.id),
    isDemo: isDemo(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("anywhere_completions_key_uq").on(t.orgId, t.clientKey), index("anywhere_completions_athlete_idx").on(t.orgId, t.athleteId, t.localDate)],
);

/** An athlete's outside sport season, typed in by the family. */
export const anywhereSeasons = pgTable(
  "anywhere_seasons",
  {
    id: id(),
    orgId: orgId(),
    athleteId: uuid("athlete_id")
      .notNull()
      .references(() => athletes.id),
    teamName: text("team_name").notNull(),
    sport: text("sport").notNull(),
    startsOn: date("starts_on").notNull(),
    endsOn: date("ends_on").notNull(),
    createdBy: uuid("created_by").references(() => users.id),
    isDemo: isDemo(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("anywhere_seasons_athlete_idx").on(t.orgId, t.athleteId, t.endsOn)],
);

/**
 * "travel" and "rest" exist only when a person marks them (owner decision 2026-12-14): an import
 * or a calendar refresh never produces them. "other" is the neutral kind for an imported event
 * that is none of the rest: it is shown, it is not an activity and it blocks nothing.
 */
export const SEASON_EVENT_KINDS = ["game", "practice", "tournament", "travel", "rest", "private_training", "school_workout", "other"] as const;
/** The two kinds only a person can set. */
export const MARKED_DAY_KINDS = ["travel", "rest"] as const;
export type MarkedDayKind = (typeof MARKED_DAY_KINDS)[number];
export type SeasonEventKind = (typeof SEASON_EVENT_KINDS)[number];
/** Kinds an athlete takes part in, so they can carry an after-activity check and a load row. */
export const LOGGABLE_EVENT_KINDS = ["practice", "game", "tournament", "private_training", "school_workout"] as const;
export type LoggableEventKind = (typeof LOGGABLE_EVENT_KINDS)[number];

export const CALENDAR_LINK_CONTENTS = ["team", "private_training", "school_workout", "mixed"] as const;
export type CalendarLinkContent = (typeof CALENDAR_LINK_CONTENTS)[number];
export type CalendarLinkStatus = "pending" | "active" | "removed";

/** What a fetch of a linked calendar found, held until a person confirms it. */
export type CalendarLinkStaged = { events: IcsStagedEvent[]; warnings: string[]; skipped: number; fetchedAt: string };

/**
 * A link to an online calendar (a team schedule, a school weights calendar, a private coach).
 * The link owns its events directly (see `anywhereSeasonEvents.calendarLinkId`), with a rolling
 * window instead of season dates, so adding a link never asks the family to invent a season.
 *
 * The address is a secret: these URLs carry private tokens. It is stored only encrypted
 * (AES-256-GCM, key derived from CALENDAR_TOKEN_KEY, this row's id bound in). `urlHost` and
 * `urlTail` are the only parts kept in clear, for display ("calendar.example ... 4f2a").
 */
export const anywhereCalendarLinks = pgTable(
  "anywhere_calendar_links",
  {
    id: id(),
    orgId: orgId(),
    athleteId: uuid("athlete_id")
      .notNull()
      .references(() => athletes.id),
    label: text("label").notNull(),
    content: text("content").$type<CalendarLinkContent>().notNull(),
    /** pending = fetched and waiting for the family to confirm the preview. removed = kept only as the label of past, logged events. */
    status: text("status").$type<CalendarLinkStatus>().notNull().default("pending"),
    /** Encrypted address. Null once the link is removed (the secret is erased), or when the server has no key. */
    urlEnc: text("url_enc"),
    urlHost: text("url_host").notNull(),
    /** Last four characters of the address, for telling two links apart. Never more. */
    urlTail: text("url_tail").notNull(),
    /** A replacement address that was fetched and is waiting for confirmation. */
    pendingUrlEnc: text("pending_url_enc"),
    pendingUrlHost: text("pending_url_host"),
    pendingUrlTail: text("pending_url_tail"),
    staged: jsonb("staged").$type<CalendarLinkStaged>(),
    lastFetchedAt: ts("last_fetched_at"),
    lastOkAt: ts("last_ok_at"),
    /** Plain words for the family. Never contains the address. */
    lastError: text("last_error"),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    backoffUntil: ts("backoff_until"),
    lastManualRefreshAt: ts("last_manual_refresh_at"),
    createdBy: uuid("created_by").references(() => users.id),
    removedAt: ts("removed_at"),
    isDemo: isDemo(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("anywhere_cal_links_athlete_idx").on(t.orgId, t.athleteId, t.status), index("anywhere_cal_links_due_idx").on(t.orgId, t.status, t.lastFetchedAt)],
);

/**
 * An outside event. It belongs to exactly one container: a season the family typed in
 * (`seasonId`) or a linked calendar (`calendarLinkId`). One-off when `weekdays` is null (happens on `startsOn`), otherwise weekly on
 * those ISO weekdays between `startsOn` and `endsOn`. Times are local to `timezone` and each
 * occurrence is converted on its own, so a 4:00 PM practice stays 4:00 PM across DST.
 * Opponent and location are free text the family typed. Never geocoded, never looked up.
 */
export const anywhereSeasonEvents = pgTable(
  "anywhere_season_events",
  {
    id: id(),
    orgId: orgId(),
    seasonId: uuid("season_id").references(() => anywhereSeasons.id, { onDelete: "cascade" }),
    calendarLinkId: uuid("calendar_link_id").references(() => anywhereCalendarLinks.id, { onDelete: "cascade" }),
    athleteId: uuid("athlete_id")
      .notNull()
      .references(() => athletes.id),
    kind: text("kind").$type<SeasonEventKind>().notNull(),
    /** A person chose this kind for an event from a linked calendar, so a refresh keeps it. */
    kindPinned: boolean("kind_pinned").notNull().default(false),
    title: text("title"),
    opponent: text("opponent"),
    location: text("location"),
    weekdays: jsonb("weekdays").$type<number[]>(),
    startsOn: date("starts_on").notNull(),
    endsOn: date("ends_on").notNull(),
    /** "HH:MM" local. Null = no time given (all day). */
    startTimeLocal: text("start_time_local"),
    durationMinutes: integer("duration_minutes"),
    timezone: text("timezone").notNull(),
    /** Local dates of a weekly event that were removed. */
    skipDates: jsonb("skip_dates").$type<string[]>().notNull().default([]),
    /** UID from an imported .ics file: re-importing the same file updates instead of duplicating. */
    icsUid: text("ics_uid"),
    createdBy: uuid("created_by").references(() => users.id),
    isDemo: isDemo(),
    createdAt: createdAt(),
  },
  (t) => [
    index("anywhere_events_athlete_idx").on(t.orgId, t.athleteId, t.startsOn),
    uniqueIndex("anywhere_events_uid_uq").on(t.seasonId, t.icsUid),
    uniqueIndex("anywhere_events_link_uid_uq").on(t.calendarLinkId, t.icsUid),
  ],
);

export type IcsStagedEvent = {
  uid: string;
  kind: SeasonEventKind;
  title: string | null;
  location: string | null;
  weekdays: number[] | null;
  startsOn: string;
  endsOn: string;
  startTimeLocal: string | null;
  durationMinutes: number | null;
  /** Local dates a weekly event does not happen on (EXDATE). */
  skipDates?: string[];
  /** Last local day of an all-day event that covers more than one day. Read by school calendars only. */
  allDayEndsOn?: string;
  /** The title looks like a travel or rest day. Only a suggestion: it is applied when a person ticks it at confirm. */
  suggest?: MarkedDayKind;
};

/** An uploaded .ics file, parsed and held for preview. Nothing reaches the season until confirmed. */
export const anywhereIcsImports = pgTable(
  "anywhere_ics_imports",
  {
    id: id(),
    orgId: orgId(),
    seasonId: uuid("season_id")
      .notNull()
      .references(() => anywhereSeasons.id, { onDelete: "cascade" }),
    uploadedBy: uuid("uploaded_by").references(() => users.id),
    fileName: text("file_name").notNull(),
    status: text("status").$type<"staged" | "imported" | "discarded">().notNull().default("staged"),
    events: jsonb("events").$type<IcsStagedEvent[]>().notNull(),
    warnings: jsonb("warnings").$type<string[]>().notNull().default([]),
    createdAt: createdAt(),
  },
  (t) => [index("anywhere_ics_season_idx").on(t.seasonId, t.status)],
);

/**
 * Duration + RPE for an outside practice or game. Each one owns an activity_sessions row with
 * source "sport", which is what the load and ACWR views read. No row = not logged (never zero).
 */
export const anywhereSportLogs = pgTable(
  "anywhere_sport_logs",
  {
    id: id(),
    orgId: orgId(),
    athleteId: uuid("athlete_id")
      .notNull()
      .references(() => athletes.id),
    eventId: uuid("event_id").references(() => anywhereSeasonEvents.id, { onDelete: "set null" }),
    occurrenceDate: date("occurrence_date").notNull(),
    kind: text("kind").$type<"practice" | "game" | "private_training" | "school_workout">().notNull(),
    clientKey: text("client_key").notNull(),
    activitySessionId: uuid("activity_session_id")
      .notNull()
      .references(() => activitySessions.id, { onDelete: "cascade" }),
    loggedBy: uuid("logged_by").references(() => users.id),
    isDemo: isDemo(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("anywhere_sport_logs_key_uq").on(t.orgId, t.clientKey),
    uniqueIndex("anywhere_sport_logs_event_uq").on(t.eventId, t.occurrenceDate),
    index("anywhere_sport_logs_athlete_idx").on(t.orgId, t.athleteId, t.occurrenceDate),
  ],
);

export type AfterCheckParticipated = "yes" | "cancelled" | "did_not_go";

/**
 * The after-activity check for one outside event day. Nothing is stored twice: minutes and effort
 * live in the one `activity_sessions` row behind `sportLogId` (so sRPE, ACWR, monotony and strain
 * include it with no formula change), and a body spot lives in `body_region_reports` behind
 * `bodyReportId`. Everything else is here. Unanswered is NULL, never 0.
 *
 * Access: `hurt`, `bodyReportId`, `soreness` and `fatigue` are health answers (health.read).
 * The rest follows the capability session RPE uses (training.read).
 */
export const anywhereAfterChecks = pgTable(
  "anywhere_after_checks",
  {
    id: id(),
    orgId: orgId(),
    athleteId: uuid("athlete_id")
      .notNull()
      .references(() => athletes.id),
    eventId: uuid("event_id").references(() => anywhereSeasonEvents.id, { onDelete: "set null" }),
    occurrenceDate: date("occurrence_date").notNull(),
    /** Snapshots, so history reads the same after the event changes or its calendar is removed. */
    kind: text("kind").$type<LoggableEventKind>().notNull(),
    title: text("title").notNull(),
    participated: text("participated").$type<AfterCheckParticipated>().notNull(),
    sportLogId: uuid("sport_log_id").references(() => anywhereSportLogs.id, { onDelete: "set null" }),
    wentWell: text("went_well"),
    improve: text("improve"),
    /** Games and tournaments only: "How do you feel you played?" 1 to 5. */
    playedRating: integer("played_rating"),
    /** null = not answered. */
    hurt: boolean("hurt"),
    bodyReportId: uuid("body_report_id").references(() => bodyRegionReports.id, { onDelete: "set null" }),
    soreness: integer("soreness"),
    fatigue: integer("fatigue"),
    coachNote: text("coach_note"),
    questionSetVersion: integer("question_set_version").notNull(),
    loggedBy: uuid("logged_by").references(() => users.id),
    /** Who entered it: the athlete, a guardian on behalf of an athlete under 13, or staff. */
    loggedAs: text("logged_as").$type<"athlete" | "guardian" | "staff">().notNull().default("athlete"),
    reviewedAt: ts("reviewed_at"),
    reviewedBy: uuid("reviewed_by").references(() => users.id),
    /** Optional short note from the reviewing coach to the athlete. Only ever set together with reviewedAt. */
    reviewNote: text("review_note"),
    isDemo: isDemo(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("anywhere_after_checks_event_uq").on(t.eventId, t.occurrenceDate),
    index("anywhere_after_checks_athlete_idx").on(t.orgId, t.athleteId, t.occurrenceDate),
    index("anywhere_after_checks_review_idx").on(t.orgId, t.reviewedAt),
  ],
);

/** A coach's weekly gym-session target for one athlete. No row = the organization default applies. */
export const anywhereTrainingTargets = pgTable(
  "anywhere_training_targets",
  {
    id: id(),
    orgId: orgId(),
    athleteId: uuid("athlete_id")
      .notNull()
      .references(() => athletes.id),
    weeklySessions: integer("weekly_sessions").notNull(),
    setBy: uuid("set_by").references(() => users.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("anywhere_training_targets_athlete_uq").on(t.orgId, t.athleteId)],
);

// ---------------------------------------------------------------------------
// School calendars: days off by school, so an athlete's calendar can say "No school"
// ---------------------------------------------------------------------------

export const SCHOOL_KINDS = ["k12", "college", "other"] as const;
export type SchoolKind = (typeof SCHOOL_KINDS)[number];
export const SCHOOL_PERIOD_TYPES = ["break", "no_school", "early_release", "other"] as const;
export type SchoolPeriodType = (typeof SCHOOL_PERIOD_TYPES)[number];
export type SchoolPeriodOrigin = "manual" | "feed";

/**
 * A school or school system whose days off staff keep for the whole organization. Dates come
 * only from a staff member typing them or confirming an event read from the school's own
 * calendar feed. No school's dates are built into the code.
 *
 * The feed address is treated like an athlete's calendar link: stored only encrypted, shown as
 * host and last four characters. `sourcePageUrl` is the public page where the school publishes
 * its calendar. It is shown as a link and never fetched.
 */
export const schoolCalendars = pgTable(
  "school_calendars",
  {
    id: id(),
    orgId: orgId(),
    name: text("name").notNull(),
    kind: text("kind").$type<SchoolKind>().notNull(),
    /** A label staff type, for example "2026-27". Never parsed. */
    schoolYear: text("school_year").notNull(),
    feedUrlEnc: text("feed_url_enc"),
    feedHost: text("feed_host"),
    feedTail: text("feed_tail"),
    sourcePageUrl: text("source_page_url"),
    lastRefreshedAt: ts("last_refreshed_at"),
    lastRefreshStatus: text("last_refresh_status").$type<"ok" | "failed">(),
    /** Plain words for staff. Never contains the address. */
    lastRefreshMessage: text("last_refresh_message"),
    archivedAt: ts("archived_at"),
    createdBy: uuid("created_by").references(() => users.id),
    isDemo: isDemo(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("school_calendars_name_uq").on(t.orgId, sql`lower(${t.name})`, t.schoolYear), index("school_calendars_org_idx").on(t.orgId, t.archivedAt)],
);

/**
 * One stretch of days off (or an early release) at a school, first and last day included, as
 * local calendar dates. Only a row with `confirmedAt` is shown to anyone outside the settings
 * screen. A typed-in row is confirmed by the person who typed it. A row read from the feed waits
 * unconfirmed until a staff member confirms it, or sets it aside (`dismissedAt`).
 */
export const schoolCalendarPeriods = pgTable(
  "school_calendar_periods",
  {
    id: id(),
    orgId: orgId(),
    schoolCalendarId: uuid("school_calendar_id")
      .notNull()
      .references(() => schoolCalendars.id),
    label: text("label").notNull(),
    startDate: date("start_date").notNull(),
    endDate: date("end_date").notNull(),
    type: text("type").$type<SchoolPeriodType>().notNull(),
    origin: text("origin").$type<SchoolPeriodOrigin>().notNull(),
    feedUid: text("feed_uid"),
    /** The title looked like a day off when it was read. Only decides which list it waits in. */
    suggested: boolean("suggested").notNull().default(false),
    confirmedBy: uuid("confirmed_by").references(() => users.id),
    confirmedAt: ts("confirmed_at"),
    dismissedAt: ts("dismissed_at"),
    isDemo: isDemo(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("school_periods_feed_uid_uq").on(t.schoolCalendarId, t.feedUid),
    index("school_periods_calendar_idx").on(t.orgId, t.schoolCalendarId, t.startDate),
    index("school_periods_dates_idx").on(t.orgId, t.startDate, t.endDate),
  ],
);

/** Which shared school calendars apply to an athlete. An athlete may have more than one. */
export const athleteSchoolCalendars = pgTable(
  "athlete_school_calendars",
  {
    id: id(),
    orgId: orgId(),
    athleteId: uuid("athlete_id")
      .notNull()
      .references(() => athletes.id),
    schoolCalendarId: uuid("school_calendar_id")
      .notNull()
      .references(() => schoolCalendars.id),
    createdBy: uuid("created_by").references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("athlete_school_calendars_uq").on(t.athleteId, t.schoolCalendarId), index("athlete_school_calendars_org_idx").on(t.orgId, t.schoolCalendarId)],
);

/**
 * "My school isn't listed": days off a family typed for one athlete only. Shown on that
 * athlete's calendar and nobody else's. Staff see the school names (with counts) so they can
 * turn one into a shared calendar.
 */
export const athleteSchoolPeriods = pgTable(
  "athlete_school_periods",
  {
    id: id(),
    orgId: orgId(),
    athleteId: uuid("athlete_id")
      .notNull()
      .references(() => athletes.id),
    schoolName: text("school_name").notNull(),
    label: text("label").notNull(),
    startDate: date("start_date").notNull(),
    endDate: date("end_date").notNull(),
    type: text("type").$type<SchoolPeriodType>().notNull(),
    createdBy: uuid("created_by").references(() => users.id),
    isDemo: isDemo(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("athlete_school_periods_athlete_idx").on(t.orgId, t.athleteId, t.startDate)],
);

// ---------------------------------------------------------------------------
// Watches and trackers: connections, pairing codes and workout summaries
// ---------------------------------------------------------------------------

/**
 * Where a device workout can come from. Open on purpose: Fitbit, Garmin, Google and Samsung are
 * listed so the tables need no change later, but only `apple_health` can be paired today
 * (`PAIRABLE_DEVICE_PROVIDERS` in src/lib/anywhere/device-common.ts).
 */
export const DEVICE_PROVIDERS = ["apple_health", "fitbit", "garmin", "google_health", "samsung_health"] as const;
export type DeviceProvider = (typeof DEVICE_PROVIDERS)[number];

/**
 * The fixed list a device workout's activity type is mapped to. Anything the Hub does not
 * recognise is stored as "other" with the text the phone sent kept beside it.
 */
export const DEVICE_ACTIVITY_TYPES = [
  "running",
  "walking",
  "hiking",
  "cycling",
  "swimming",
  "rowing",
  "strength_training",
  "core_training",
  "hiit",
  "cross_training",
  "flexibility",
  "jump_rope",
  "stair_climbing",
  "elliptical",
  "basketball",
  "soccer",
  "football",
  "baseball",
  "softball",
  "volleyball",
  "tennis",
  "pickleball",
  "lacrosse",
  "hockey",
  "track_and_field",
  "wrestling",
  "martial_arts",
  "gymnastics",
  "golf",
  "dance",
  "other",
] as const;
export type DeviceActivityType = (typeof DEVICE_ACTIVITY_TYPES)[number];

/**
 * One phone (or, later, one provider account) allowed to post an athlete's workouts. The token
 * the phone holds is shown once at pairing and is never stored: only its SHA-256. Disconnecting
 * sets `revokedAt` and erases the hash in the same statement (CHECK), so a revoked connection
 * cannot be used again by any means.
 *
 * Consent is recorded on the row: who agreed, when, in which role, and which version of the
 * wording they were shown.
 */
export const deviceConnections = pgTable(
  "device_connections",
  {
    id: id(),
    orgId: orgId(),
    athleteId: uuid("athlete_id")
      .notNull()
      .references(() => athletes.id),
    provider: text("provider").$type<DeviceProvider>().notNull(),
    /** What the person called the phone while pairing ("Ava's iPhone"). Free text, capped. */
    deviceLabel: text("device_label").notNull(),
    /** SHA-256 (hex) of the bearer token. Null once revoked. */
    tokenHash: text("token_hash"),
    consentBy: uuid("consent_by")
      .notNull()
      .references(() => users.id),
    consentAs: text("consent_as").$type<"athlete" | "guardian">().notNull(),
    consentVersion: text("consent_version").notNull(),
    consentAt: ts("consent_at").notNull(),
    pairedAt: ts("paired_at").notNull(),
    /** Last request of any kind with this token. */
    lastSeenAt: ts("last_seen_at"),
    /** Last accepted batch of workouts. */
    lastSyncAt: ts("last_sync_at"),
    revokedAt: ts("revoked_at"),
    /** Null when the phone app ended its own connection. */
    revokedBy: uuid("revoked_by").references(() => users.id),
    revokedVia: text("revoked_via").$type<"family" | "staff" | "app">(),
    isDemo: isDemo(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("device_connections_token_uq").on(t.tokenHash), index("device_connections_athlete_idx").on(t.orgId, t.athleteId, t.revokedAt)],
);

/**
 * A one-time code that lets the phone app trade for a token. Stored hashed, good for ten minutes,
 * used once. It carries the consent that was given on the page, so the connection it creates
 * records the same person and wording version.
 */
export const devicePairingCodes = pgTable(
  "device_pairing_codes",
  {
    id: id(),
    orgId: orgId(),
    athleteId: uuid("athlete_id")
      .notNull()
      .references(() => athletes.id),
    provider: text("provider").$type<DeviceProvider>().notNull(),
    /** SHA-256 (hex) of the code. The code itself is shown once and never stored. */
    codeHash: text("code_hash").notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id),
    consentAs: text("consent_as").$type<"athlete" | "guardian">().notNull(),
    consentVersion: text("consent_version").notNull(),
    consentAt: ts("consent_at").notNull(),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
    connectionId: uuid("connection_id").references(() => deviceConnections.id),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("device_pairing_codes_hash_uq").on(t.codeHash), index("device_pairing_codes_athlete_idx").on(t.orgId, t.athleteId, t.createdAt)],
);

/**
 * How a device workout relates to the rest of the record (device_workout_match_v1):
 * - `unmatched`: its own entry. A later sync may still attach it.
 * - `auto`: attached by the rule, because exactly one timed item overlapped it. A later sync may
 *   re-evaluate it.
 * - `person`: attached by a person. Never changed by a sync.
 * - `detached`: a person said it is its own activity. Never changed by a sync.
 */
export type DeviceMatchState = "unmatched" | "auto" | "person" | "detached";

/**
 * One workout summary from a watch or tracker. Summary only: no heart rate series, no route, no
 * sleep, no resting heart rate. Unique per athlete, provider and the phone's own id, so the same
 * workout sent twice is one row.
 *
 * A workout attached to something already on the record (an outside event day, a Teamwork
 * booking, a load row someone typed, or a logged workout) adds facts beside it and never a second
 * load row. A workout that stands alone has no load until a person rates its effort; that answer
 * writes the one `activity_sessions` row behind `activitySessionId` (source "device").
 *
 * Access: type, times, minutes and distance follow training.read. Heart rate and calories follow
 * health.read. Missing values are NULL; the CHECK constraints refuse a zero.
 */
export const deviceWorkouts = pgTable(
  "device_workouts",
  {
    id: id(),
    orgId: orgId(),
    athleteId: uuid("athlete_id")
      .notNull()
      .references(() => athletes.id),
    /** The connection that last sent it. Kept when that connection is disconnected. */
    connectionId: uuid("connection_id").references(() => deviceConnections.id),
    provider: text("provider").$type<DeviceProvider>().notNull(),
    externalId: text("external_id").notNull(),
    activityType: text("activity_type").$type<DeviceActivityType>().notNull(),
    /** Only when the type was not recognised: what the phone sent, capped. */
    activityTypeRaw: text("activity_type_raw"),
    startedAt: ts("started_at").notNull(),
    endedAt: ts("ended_at").notNull(),
    /** Facility-local date of the start. The day it is matched and counted on. */
    localDate: date("local_date").notNull(),
    durationSeconds: integer("duration_seconds").notNull(),
    avgHeartRate: integer("avg_heart_rate"),
    maxHeartRate: integer("max_heart_rate"),
    activeEnergyKcal: integer("active_energy_kcal"),
    distanceMeters: integer("distance_meters"),
    /** The watch or app that recorded it, as the phone names it. */
    sourceName: text("source_name"),

    matchState: text("match_state").$type<DeviceMatchState>().notNull().default("unmatched"),
    matchedEventId: uuid("matched_event_id").references(() => anywhereSeasonEvents.id, { onDelete: "set null" }),
    matchedEventDate: date("matched_event_date"),
    matchedBookingId: uuid("matched_booking_id").references(() => bookings.id, { onDelete: "set null" }),
    matchedActivitySessionId: uuid("matched_activity_session_id").references(() => activitySessions.id, { onDelete: "set null" }),
    matchedWorkoutId: uuid("matched_workout_id").references(() => workouts.id, { onDelete: "set null" }),
    /** The person behind a `person` or `detached` state. */
    matchDecidedBy: uuid("match_decided_by").references(() => users.id),
    matchDecidedAt: ts("match_decided_at"),
    /**
     * Another recording of the same stretch of time (two apps wrote the same workout to the
     * phone). A row with this set is never listed, matched, rated or counted on its own.
     */
    duplicateOfId: uuid("duplicate_of_id").references((): AnyPgColumn => deviceWorkouts.id, { onDelete: "set null" }),
    /** The one load row written when a person rated the effort of a workout that stands alone. */
    activitySessionId: uuid("activity_session_id").references(() => activitySessions.id, { onDelete: "set null" }),
    ratedBy: uuid("rated_by").references(() => users.id),
    ratedAs: text("rated_as").$type<"athlete" | "guardian" | "staff">(),
    ratedAt: ts("rated_at"),
    receivedAt: ts("received_at").notNull(),
    isDemo: isDemo(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("device_workouts_external_uq").on(t.orgId, t.athleteId, t.provider, t.externalId),
    uniqueIndex("device_workouts_activity_uq").on(t.activitySessionId),
    index("device_workouts_athlete_idx").on(t.orgId, t.athleteId, t.localDate),
    index("device_workouts_event_idx").on(t.matchedEventId, t.matchedEventDate),
  ],
);
