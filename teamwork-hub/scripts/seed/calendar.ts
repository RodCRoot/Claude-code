import { and, eq, inArray } from "drizzle-orm";
import type { DB } from "../../src/db";
import { organizations, schoolCalendarPeriods, schoolCalendars } from "../../src/db/schema";
import { markAfterCheckReviewed, saveAfterCheck } from "../../src/lib/anywhere/after-check";
import { demoCalendarFetcher } from "../../src/lib/anywhere/calendar-demo-feed";
import { calendarLinkKey, confirmLink, stageLink } from "../../src/lib/anywhere/calendar-links";
import { addSchoolPeriod, createSchoolCalendar, linkAthleteSchool } from "../../src/lib/anywhere/school-calendars";
import { calendarForAthlete } from "../../src/lib/anywhere/season";
import type { Viewer } from "../../src/lib/authz/policy";
import { addDaysYmd, localToUtc, startOfWeekYmd } from "../../src/lib/time";
import type { SeedCtx } from "./context";

/**
 * Demo only (opt-in, see HISTORY_SEEDS): one athlete with three linked calendars and a few
 * finished after-activity checks, so the calendar, the recommended training days and the coach
 * review queue have something to show.
 *
 * Everything is synthetic. The addresses are on `calendar.example`, a name reserved for
 * documentation that cannot exist on the internet, and they are read through the in-process demo
 * generator: this seed never opens a network connection. It goes through the same functions the
 * pages use (fetch, preview, confirm, save a check), so the seeded rows are the rows the app
 * would have written. It sends nothing: the reminder stays off. It also adds two invented school
 * calendars ("Sample County Schools", "Sample College") with invented days off relative to today.
 *
 * Without CALENDAR_TOKEN_KEY there is no way to store an address, so the seed skips the links and
 * says so. The rest of the demo is unaffected.
 */
export async function seedCalendarDemo(ctx: SeedCtx) {
  const { tx, orgId, today, tz } = ctx;
  const athleteId = ctx.athletes.ava;
  if (!athleteId || !ctx.users.chris || !ctx.users.rod) return;
  const key = calendarLinkKey();
  if (!key) {
    console.log("  calendar-demo: skipped. Set CALENDAR_TOKEN_KEY to seed the linked calendars.");
    return;
  }
  const [org] = await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, orgId));
  if (!org) return;
  const parent: Viewer = { userId: ctx.users.chris, orgId, role: "guardian", personId: ctx.people.chris_parker ?? null, displayName: "Chris Parker", mfaVerified: true };
  const at = (date: string, time: string) => localToUtc(date, time, tz);
  // Linked three days ago, so the "last refreshed" line reads like a calendar that has been in use.
  const linkedAt = at(addDaysYmd(today, -3), "19:30");
  const deps = { fetcher: demoCalendarFetcher({ today, tz }), key, now: linkedAt };
  // The seed runs inside one transaction; the staging function opens its own (nested) ones.
  const db = tx as unknown as DB;
  const links = [
    { label: "School team schedule", content: "team", url: "https://calendar.example/team/sample-basketball-7b/basic.ics?key=sample-0000-team" },
    { label: "School conditioning", content: "school_workout", url: "https://calendar.example/school/before-school-conditioning.ics?key=sample-0000-schl" },
    { label: "Skills lessons", content: "private_training", url: "https://calendar.example/private/skills-lessons.ics?key=sample-0000-priv" },
  ];
  for (const l of links) {
    const staged = await stageLink(db, parent, { athleteId, ...l }, deps);
    await confirmLink(tx, parent, staged.id, linkedAt);
  }

  // A few finished checks, answered by the parent (Ava is under 13, so they show as logged by a
  // parent). The two most recent days are left open on purpose, and one older day is left
  // unanswered: missing stays missing.
  const past = (await calendarForAthlete(tx, parent, athleteId, addDaysYmd(today, -16), addDaysYmd(today, -3))).filter((o) => o.loggable).reverse();
  const well = ["Moved my feet on defense.", "Kept my form on the last set.", "Talked more on the court.", "Made my free throws."];
  const improve = ["Left-hand layups.", "Boxing out.", "Getting back on defense.", "Staying low in my stance."];
  const saved: string[] = [];
  for (const [i, o] of past.entries()) {
    if (i === 3) continue;
    const answeredAt = at(o.date, "20:15");
    const base = { eventId: o.eventId, occurrenceDate: o.date };
    if (i === 5) {
      saved.push((await saveAfterCheck(tx, parent, { ...base, participated: "cancelled", coachNote: "Gym was closed that day." }, answeredAt)).checkId);
      continue;
    }
    const game = o.kind === "game" || o.kind === "tournament";
    const res = await saveAfterCheck(
      tx,
      parent,
      {
        ...base,
        participated: "yes",
        durationMinutes: o.durationMinutes ?? 60,
        rpe: game ? 7 + (i % 2) : o.kind === "school_workout" ? 5 : 4 + (i % 3),
        wentWell: well[i % well.length],
        improve: improve[i % improve.length],
        playedRating: game ? 3 + (i % 2) : undefined,
        hurt: "no",
        soreness: 2 + (i % 3),
        fatigue: 2 + (i % 2),
        coachNote: i === 0 ? "Growing fast this fall. New shoes next week." : undefined,
      },
      answeredAt,
    );
    saved.push(res.checkId);
  }
  // The coach has already looked at the older ones; the newest four wait in the review queue.
  if (ctx.users.tess) {
    const coach: Viewer = { userId: ctx.users.tess, orgId, role: "coach", personId: ctx.people.tess ?? null, displayName: "Coach Tess Morales", mfaVerified: true };
    // Reviewed by a staff member, as the app requires. One carries a short sample note to the athlete.
    for (const [i, id] of saved.slice(4).entries()) await markAfterCheckReviewed(tx, coach, id, at(addDaysYmd(today, -2), "09:00"), { note: i === 0 ? "Nice work keeping your form. Keep at the left-hand layups. (sample note)" : null });
  }

  // School calendars. Invented schools and invented dates, all relative to today. Typed in by the
  // sample owner, the way staff would from a district's PDF. The optional school-day rule stays off.
  const owner: Viewer = { userId: ctx.users.rod, orgId, role: "owner", personId: ctx.people.rod ?? null, displayName: "Rod (sample owner)", mfaVerified: true };
  const y = Number(today.slice(0, 4)) - (Number(today.slice(5, 7)) >= 7 ? 0 : 1);
  const schoolYear = `${y}-${String((y + 1) % 100).padStart(2, "0")}`;
  // Counted from this week's Monday so single days land on a weekday whatever day the seed runs.
  const monday = startOfWeekYmd(today);
  const county = await createSchoolCalendar(tx, owner, { name: "Sample County Schools", kind: "k12", schoolYear });
  // Next Monday to the Friday after it.
  await addSchoolPeriod(tx, owner, { calendarId: county.id, label: "Winter break (sample)", type: "break", startDate: addDaysYmd(monday, 7), endDate: addDaysYmd(monday, 18) }, linkedAt);
  await addSchoolPeriod(tx, owner, { calendarId: county.id, label: "Teacher work day (sample)", type: "no_school", startDate: addDaysYmd(monday, 28), endDate: addDaysYmd(monday, 28) }, linkedAt);
  await addSchoolPeriod(tx, owner, { calendarId: county.id, label: "Early release (sample)", type: "early_release", startDate: addDaysYmd(monday, 39), endDate: addDaysYmd(monday, 39) }, linkedAt);
  const college = await createSchoolCalendar(tx, owner, { name: "Sample College", kind: "college", schoolYear });
  await addSchoolPeriod(tx, owner, { calendarId: college.id, label: "Semester break (sample)", type: "break", startDate: addDaysYmd(today, 2), endDate: addDaysYmd(today, 27) }, linkedAt);
  await tx.update(schoolCalendars).set({ isDemo: true }).where(and(eq(schoolCalendars.orgId, orgId), inArray(schoolCalendars.id, [county.id, college.id])));
  await tx.update(schoolCalendarPeriods).set({ isDemo: true }).where(and(eq(schoolCalendarPeriods.orgId, orgId), inArray(schoolCalendarPeriods.schoolCalendarId, [county.id, college.id])));
  await linkAthleteSchool(tx, parent, { athleteId, calendarId: county.id });
  if (ctx.athletes.dana) await linkAthleteSchool(tx, owner, { athleteId: ctx.athletes.dana, calendarId: college.id });
}
