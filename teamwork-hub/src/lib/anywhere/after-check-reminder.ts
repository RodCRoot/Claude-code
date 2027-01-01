/**
 * After-activity check reminder.
 *
 * Off by default. When an owner turns it on in Settings, Calendar and check-ins, an hourly job
 * writes ONE message per athlete per day at most, once the last outside event of an event day is
 * over and at least one of that day's events has no check yet. The message covers all of that
 * day's open events and links to the first check.
 *
 * It goes through the existing messaging path and nothing else:
 * - `routeForAthlete` decides who receives it (for a minor: each guardian whose link allows
 *   messaging; the minor only when the organization allows minors to message; an adult: the
 *   athlete). That is the messaging module's own rule and it covers athletes under 13;
 * - `systemSend` writes the in-app message and `createDeliveries` plans email and text behind
 *   consent, quiet hours, STOP, suppression and `DELIVERY_ENABLED`, exactly like every other
 *   automated notice. Without a provider those deliveries stay "not configured".
 *
 * Cancelled and "did not go" answers are checks, so they end the reminder for that event day.
 * This file reads the schedule and whether a check exists. It reads no answers.
 */
import { and, eq, gte, like, sql } from "drizzle-orm";
import type { DB, Tx } from "@/db";
import { anywhereSeasonEvents, athletes, messages, threads } from "@/db/schema";
import type { Channel } from "@/lib/messaging/delivery";
import { messagingSettings, routeForAthlete } from "@/lib/messaging/routing";
import { systemSend } from "@/lib/messaging/threads";
import { log } from "@/lib/observability";
import { addDaysYmd, localDayBounds, localYmd } from "@/lib/time";
import { dueChecksFor, type OpenCheck } from "./after-check";
import { orgCalendarSettings, type AfterCheckSettings } from "./calendar-settings";

export const AFTER_CHECK_REMIND_JOB = "anywhere.aftercheck.remind";

const appUrl = () => (process.env.APP_URL ?? "http://localhost:3000").replace(/\/+$/, "");

const list = (xs: string[]) => (xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** Pure: fill the owner's wording. Unknown placeholders are left as typed. */
export function renderReminder(template: string, vars: { first_name: string; athlete_first_name: string; activities: string; link: string }): string {
  return template.replace(/\{(first_name|athlete_first_name|activities|link)\}/g, (_m, k: keyof typeof vars) => vars[k]);
}

/**
 * Pure: which event day (if any) is ready for a reminder. The newest day whose events are all over,
 * that still has an open check inside the window.
 */
export function reminderDay(due: readonly OpenCheck[], now: Date): { date: string; items: OpenCheck[] } | null {
  const byDate = new Map<string, OpenCheck[]>();
  for (const d of due) if (d.inWindow) byDate.set(d.date, [...(byDate.get(d.date) ?? []), d]);
  for (const date of [...byDate.keys()].sort().reverse()) {
    const items = byDate.get(date)!;
    if (items.every((i) => i.dayEndsAt <= now)) return { date, items: [...items].sort((a, b) => (a.startsAt?.getTime() ?? 0) - (b.startsAt?.getTime() ?? 0)) };
  }
  return null;
}

export type ReminderRun = { skipped: string } | { date: string; athletes: number; remindersSent: number; failed: number };

async function remindAthlete(tx: Tx, orgId: string, athleteId: string, now: Date, tz: string, s: AfterCheckSettings): Promise<number> {
  const day = reminderDay(await dueChecksFor(tx, orgId, athleteId, now, tz, s.windowHours), now);
  if (!day) return 0;
  const ms = await messagingSettings(tx, orgId);
  const routing = await routeForAthlete(tx, orgId, athleteId, ms);
  if (!routing) return 0;
  const channels: Channel[] = ["in_app", ...(s.reminderEmail ? (["email"] as const) : []), ...(s.reminderSms ? (["sms"] as const) : [])];
  const dayStart = localDayBounds(localYmd(now, tz), tz).start;
  const first = day.items[0];
  const link = `${appUrl()}/anywhere/check/${first.eventId}/${first.date}?athlete=${athleteId}`;
  const activities = list([...new Set(day.items.map((i) => i.title))]);
  let sent = 0;
  for (const r of routing.recipients) {
    const prefix = `anywhere.aftercheck:${athleteId}:`;
    // One reminder per athlete per local day for each recipient, whatever event day it is about.
    const [today] = await tx
      .select({ id: messages.id })
      .from(messages)
      .innerJoin(threads, eq(threads.id, messages.threadId))
      .where(and(eq(threads.orgId, orgId), like(messages.clientMutationId, `${prefix}%:${r.personId}`), gte(messages.createdAt, dayStart)))
      .limit(1);
    if (today) continue;
    const vars = { first_name: r.firstName, athlete_first_name: routing.athleteFirstName, activities, link };
    const res = await systemSend(tx, {
      orgId,
      recipient: r,
      subject: renderReminder(s.reminderSubject, vars).slice(0, 120),
      body: renderReminder(s.reminderBody, vars),
      channels,
      athleteId,
      dedupeKey: `${prefix}${day.date}:${r.personId}`,
      now,
    });
    if (!res.duplicate) sent++;
  }
  return sent;
}

/** One organization. Each athlete in their own transaction, so one bad record never stops the rest. */
export async function runAfterCheckReminders(db: DB, orgId: string, opts: { now?: Date } = {}): Promise<ReminderRun> {
  const now = opts.now ?? new Date();
  const { settings, tz } = await orgCalendarSettings(db, orgId);
  if (!settings.afterCheck.reminderOn) return { skipped: "after-activity reminders are turned off" };
  const today = localYmd(now, tz);
  const from = addDaysYmd(today, -(Math.ceil(settings.afterCheck.windowHours / 24) + 1));
  const rows = await db
    .selectDistinct({ id: anywhereSeasonEvents.athleteId })
    .from(anywhereSeasonEvents)
    .innerJoin(athletes, and(eq(athletes.id, anywhereSeasonEvents.athleteId), eq(athletes.orgId, orgId), eq(athletes.active, true)))
    .where(and(eq(anywhereSeasonEvents.orgId, orgId), sql`${anywhereSeasonEvents.startsOn} <= ${today}`, sql`${anywhereSeasonEvents.endsOn} >= ${from}`))
    .orderBy(anywhereSeasonEvents.athleteId);
  const out = { date: today, athletes: rows.length, remindersSent: 0, failed: 0 };
  for (const r of rows) {
    try {
      out.remindersSent += await db.transaction((tx) => remindAthlete(tx, orgId, r.id, now, tz, settings.afterCheck));
    } catch (e) {
      out.failed++;
      log("warn", "after_check_reminder_failed", { athleteId: r.id, error: e instanceof Error ? e.message.slice(0, 200) : "unknown" });
    }
  }
  if (rows.length && out.failed === rows.length) throw new Error(`${AFTER_CHECK_REMIND_JOB}: all ${rows.length} athlete(s) failed`);
  return out;
}
