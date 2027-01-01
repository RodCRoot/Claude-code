import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "@/db";
import { anywhereTrainingTargets, organizations } from "@/db/schema";
import { assertCan, requireOnAthlete, type Viewer } from "@/lib/authz/policy";
import { audit } from "@/lib/audit";
import { DEFAULT_TZ } from "@/lib/time";
import { actorOf } from "./common";

/**
 * Owner-editable settings for the training calendar: the rules behind recommended training times
 * and the after-activity check. Stored at `organizations.settings.anywhereCalendar`. Until an
 * owner or admin saves them, the values below are SAMPLE values and are labelled as such on every
 * screen that uses them. Nothing here is policy until someone saves it.
 */
export type RecommendationRules = {
  /**
   * Recommend a primer lift the day before a game (owner decision 2026-12-14: training the day
   * before a game is encouraged). On: that day is ranked up and labelled "Primer lift". Off: the
   * day is treated like any other day, with no label.
   */
  primerLift: boolean;
  /** Least time between an outside event and a gym session on the same day. */
  minGapHours: number;
  /** Most days in a row with any activity (outside event or gym session). */
  maxDaysInARow: number;
  /** Gym sessions per week to aim for when a coach has not set one for the athlete. */
  weeklyTarget: number;
  /**
   * "On school days, do not recommend sessions that start before HH:MM." Null = the rule is off.
   * It has no default: it is off until an owner or admin types a time. Applies only to athletes
   * linked to a K to 12 school calendar, Monday to Friday, and a confirmed break or no-school
   * day lifts it (src/lib/anywhere/school-calendars.ts).
   */
  schoolDayNotBefore: string | null;
};

export type AfterCheckSettings = {
  /** How long after an event ends its check is shown as open on Athlete Home. Later entry stays possible from the calendar. */
  windowHours: number;
  /** Send one reminder message per athlete per day. Off by default. */
  reminderOn: boolean;
  reminderEmail: boolean;
  reminderSms: boolean;
  reminderSubject: string;
  reminderBody: string;
  /** An unreviewed check that has waited longer than this many days is shown first in the coach queue. */
  reviewStaleDays: number;
};

export type CalendarSettings = { rules: RecommendationRules; afterCheck: AfterCheckSettings; /** False until an owner or admin saves: everything shown is a sample value. */ saved: boolean; /** True while the reminder wording is still the sample text. */ reminderTextIsSample: boolean };

export const SAMPLE_REMINDER_SUBJECT = "How did it go?";
export const SAMPLE_REMINDER_BODY = "Hi {first_name}, how did {activities} go for {athlete_first_name}? The after-activity check takes about two minutes and helps the coaches plan the week: {link}";

export const DEFAULT_CALENDAR_SETTINGS: Omit<CalendarSettings, "saved" | "reminderTextIsSample"> = {
  rules: { primerLift: true, minGapHours: 3, maxDaysInARow: 6, weeklyTarget: 2, schoolDayNotBefore: null },
  afterCheck: { windowHours: 48, reminderOn: false, reminderEmail: false, reminderSms: false, reminderSubject: SAMPLE_REMINDER_SUBJECT, reminderBody: SAMPLE_REMINDER_BODY, reviewStaleDays: 3 },
};

const int = (v: unknown, min: number, max: number, fallback: number) => (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : fallback);
export const isHm = (v: unknown): v is string => typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
const text = (v: unknown, max: number, fallback: string) => (typeof v === "string" && v.trim() && v.length <= max ? v : fallback);

export function calendarSettingsOf(settings: Record<string, unknown> | null | undefined): CalendarSettings {
  const raw = (settings?.anywhereCalendar ?? null) as { rules?: Partial<RecommendationRules>; afterCheck?: Partial<AfterCheckSettings> } | null;
  const d = DEFAULT_CALENDAR_SETTINGS;
  const r = raw?.rules ?? {};
  const a = raw?.afterCheck ?? {};
  const afterCheck: AfterCheckSettings = {
    windowHours: int(a.windowHours, 1, 168, d.afterCheck.windowHours),
    reminderOn: a.reminderOn === true,
    reminderEmail: a.reminderEmail === true,
    reminderSms: a.reminderSms === true,
    reminderSubject: text(a.reminderSubject, 120, d.afterCheck.reminderSubject),
    reminderBody: text(a.reminderBody, 600, d.afterCheck.reminderBody),
    reviewStaleDays: int(a.reviewStaleDays, 1, 30, d.afterCheck.reviewStaleDays),
  };
  return {
    rules: {
      // On unless an owner saved it off. (An older saved value, "avoid the day before a game", is not read any more.)
      primerLift: r.primerLift !== false,
      minGapHours: int(r.minGapHours, 0, 12, d.rules.minGapHours),
      maxDaysInARow: int(r.maxDaysInARow, 1, 14, d.rules.maxDaysInARow),
      weeklyTarget: int(r.weeklyTarget, 0, 7, d.rules.weeklyTarget),
      schoolDayNotBefore: isHm(r.schoolDayNotBefore) ? r.schoolDayNotBefore : null,
    },
    afterCheck,
    saved: raw !== null,
    reminderTextIsSample: afterCheck.reminderSubject === SAMPLE_REMINDER_SUBJECT && afterCheck.reminderBody === SAMPLE_REMINDER_BODY,
  };
}

export async function orgCalendarSettings(tx: Tx, orgId: string): Promise<{ settings: CalendarSettings; tz: string; orgName: string }> {
  const [o] = await tx.select({ settings: organizations.settings, tz: organizations.timezone, name: organizations.name }).from(organizations).where(eq(organizations.id, orgId));
  return { settings: calendarSettingsOf(o?.settings as Record<string, unknown> | null), tz: o?.tz || DEFAULT_TZ, orgName: o?.name ?? "" };
}

const checkbox = z.preprocess((x) => x === true || x === "on" || x === "true", z.boolean());

export const calendarSettingsInput = z.object({
  primerLift: checkbox,
  minGapHours: z.coerce.number({ message: "Enter hours" }).int("Whole hours").min(0).max(12),
  maxDaysInARow: z.coerce.number({ message: "Enter days" }).int("Whole days").min(1).max(14),
  weeklyTarget: z.coerce.number({ message: "Enter sessions" }).int("Whole sessions").min(0).max(7),
  windowHours: z.coerce.number({ message: "Enter hours" }).int("Whole hours").min(1).max(168),
  /** Left out by an older form: the value on file stays. */
  reviewStaleDays: z.preprocess((x) => (x === "" || x == null ? undefined : x), z.coerce.number({ message: "Enter days" }).int("Whole days").min(1, "1 to 30 days").max(30, "1 to 30 days").optional()),
  /** Empty = the school-day rule is off. Left out by an older form: the value on file stays. */
  schoolDayNotBefore: z.preprocess((x) => (x == null ? undefined : typeof x === "string" ? x.trim().slice(0, 5) : x), z.union([z.literal(""), z.string().refine(isHm, "Use a time like 15:00")]).optional()),
  reminderOn: checkbox,
  reminderEmail: checkbox,
  reminderSms: checkbox,
  reminderSubject: z.string().trim().min(1, "Add a subject").max(120),
  reminderBody: z
    .string()
    .trim()
    .min(1, "Add the message")
    .max(600)
    .refine((b) => b.includes("{link}"), "Keep {link} in the message so people can open the check"),
});

export async function saveCalendarSettings(tx: Tx, v: Viewer, raw: unknown): Promise<CalendarSettings> {
  assertCan(v, "settings.manage");
  const input = calendarSettingsInput.parse(raw);
  const [org] = await tx.select().from(organizations).where(eq(organizations.id, v.orgId)).for("update");
  const before = calendarSettingsOf(org.settings as Record<string, unknown>);
  const stored = {
    rules: {
      primerLift: input.primerLift,
      minGapHours: input.minGapHours,
      maxDaysInARow: input.maxDaysInARow,
      weeklyTarget: input.weeklyTarget,
      schoolDayNotBefore: input.schoolDayNotBefore === undefined ? before.rules.schoolDayNotBefore : input.schoolDayNotBefore === "" ? null : input.schoolDayNotBefore,
    },
    afterCheck: { windowHours: input.windowHours, reminderOn: input.reminderOn, reminderEmail: input.reminderEmail, reminderSms: input.reminderSms, reminderSubject: input.reminderSubject, reminderBody: input.reminderBody, reviewStaleDays: input.reviewStaleDays ?? before.afterCheck.reviewStaleDays },
  };
  await tx.update(organizations).set({ settings: { ...org.settings, anywhereCalendar: stored } }).where(eq(organizations.id, v.orgId));
  const after = calendarSettingsOf({ anywhereCalendar: stored });
  await audit(tx, actorOf(v), "org.anywhere_calendar_settings_update", "organization", v.orgId, { summary: `Training calendar settings saved${before.afterCheck.reminderOn !== after.afterCheck.reminderOn ? ` (after-activity reminder turned ${after.afterCheck.reminderOn ? "on" : "off"})` : ""}`, before: { rules: before.rules, afterCheck: before.afterCheck }, after: stored });
  return after;
}

// ---------------------------------------------------------------------------
// Per-athlete weekly target
// ---------------------------------------------------------------------------

export type WeeklyTarget = { sessions: number; source: "coach" | "organization" };

export async function weeklyTargetFor(tx: Tx, orgId: string, athleteId: string, rules: RecommendationRules): Promise<WeeklyTarget> {
  const [row] = await tx.select({ n: anywhereTrainingTargets.weeklySessions }).from(anywhereTrainingTargets).where(and(eq(anywhereTrainingTargets.orgId, orgId), eq(anywhereTrainingTargets.athleteId, athleteId)));
  return row ? { sessions: row.n, source: "coach" } : { sessions: rules.weeklyTarget, source: "organization" };
}

export const weeklyTargetInput = z.object({
  athleteId: z.string().uuid(),
  /** Empty = go back to the organization default. */
  weeklySessions: z.preprocess((x) => (x === "" || x == null ? null : x), z.coerce.number({ message: "Enter a number from 0 to 14" }).int("Whole sessions").min(0).max(14).nullable()),
});

/** A coach sets (or clears) the weekly gym-session target for one athlete. training.manage, and the athlete must be one the coach may write training for. */
export async function setWeeklyTarget(tx: Tx, v: Viewer, raw: unknown): Promise<WeeklyTarget | null> {
  const input = weeklyTargetInput.parse(raw);
  assertCan(v, "training.manage");
  await requireOnAthlete(tx, v, input.athleteId, "training.write");
  const [prior] = await tx.select().from(anywhereTrainingTargets).where(and(eq(anywhereTrainingTargets.orgId, v.orgId), eq(anywhereTrainingTargets.athleteId, input.athleteId))).for("update");
  if (input.weeklySessions === null) {
    if (prior) {
      await tx.delete(anywhereTrainingTargets).where(eq(anywhereTrainingTargets.id, prior.id));
      await audit(tx, actorOf(v), "anywhere.weekly_target.clear", "athlete", input.athleteId, { summary: "Weekly gym-session target cleared (organization default applies)", before: { weeklySessions: prior.weeklySessions } });
    }
    return null;
  }
  if (prior) await tx.update(anywhereTrainingTargets).set({ weeklySessions: input.weeklySessions, setBy: v.userId, updatedAt: new Date() }).where(eq(anywhereTrainingTargets.id, prior.id));
  else await tx.insert(anywhereTrainingTargets).values({ orgId: v.orgId, athleteId: input.athleteId, weeklySessions: input.weeklySessions, setBy: v.userId });
  await audit(tx, actorOf(v), "anywhere.weekly_target.set", "athlete", input.athleteId, { summary: `Weekly gym-session target set to ${input.weeklySessions}`, before: prior ? { weeklySessions: prior.weeklySessions } : null, after: { weeklySessions: input.weeklySessions } });
  return { sessions: input.weeklySessions, source: "coach" };
}
