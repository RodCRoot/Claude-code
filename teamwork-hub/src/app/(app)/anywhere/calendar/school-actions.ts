"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { requireViewer } from "@/lib/auth/viewer";
import { formToObject, safeAction, type ActionState } from "@/lib/actions";
import {
  addOwnSchoolPeriod,
  addSchoolPeriod,
  archiveSchoolCalendar,
  confirmSchoolPeriods,
  createSchoolCalendar,
  dismissSchoolPeriods,
  linkAthleteSchool,
  promoteTypedSchool,
  refreshSchoolFeedNow,
  removeOwnSchoolPeriod,
  removeSchoolFeed,
  removeSchoolPeriod,
  setSchoolFeed,
  unlinkAthleteSchool,
  updateSchoolCalendar,
  updateSchoolPeriod,
} from "@/lib/anywhere/school-calendars";

function refresh() {
  revalidatePath("/anywhere", "layout");
  revalidatePath("/today");
  revalidatePath("/training", "layout");
  revalidatePath("/settings/schools");
}

const str = (fd: FormData, k: string) => String(fd.get(k) ?? "");
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

// Every lib function below re-checks the viewer's rights over the submitted ids
// (schedule.manage for shared calendars, the athlete-scope checks for an athlete's own schools).

export const createSchoolCalendarAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const row = await db.transaction((tx) => createSchoolCalendar(tx, v, formToObject(fd)));
  refresh();
  return { ok: true, message: `Added ${row.name}. Now add its days off.` };
});

export const updateSchoolCalendarAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  await db.transaction((tx) => updateSchoolCalendar(tx, v, formToObject(fd)));
  refresh();
  return { ok: true, message: "Saved." };
});

export const archiveSchoolCalendarAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const archived = str(fd, "do") !== "restore";
  await db.transaction((tx) => archiveSchoolCalendar(tx, v, str(fd, "calendarId"), archived));
  refresh();
  return { ok: true, message: archived ? "Archived. It no longer shows on anyone's calendar." : "Brought back." };
});

export const addSchoolPeriodAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const row = await db.transaction((tx) => addSchoolPeriod(tx, v, formToObject(fd)));
  refresh();
  return { ok: true, message: `Added ${row.label}.` };
});

export const updateSchoolPeriodAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  await db.transaction((tx) => updateSchoolPeriod(tx, v, formToObject(fd)));
  refresh();
  return { ok: true, message: "Saved." };
});

export const removeSchoolPeriodAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  await db.transaction((tx) => removeSchoolPeriod(tx, v, str(fd, "periodId")));
  refresh();
  return { ok: true, message: "Removed." };
});

// The two that fetch take the root connection so no transaction stays open during the request.
export const setSchoolFeedAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const r = await setSchoolFeed(db, v, { calendarId: str(fd, "calendarId"), url: str(fd, "url") });
  refresh();
  return { ok: true, message: `Read ${plural(r.allDay, "all-day event", "all-day events")}. ${plural(r.toReview, "looks like a day off", "look like days off")} and ${r.toReview === 1 ? "waits" : "wait"} for you to confirm. Nothing is shown to families yet.` };
});

export const refreshSchoolFeedAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const r = await refreshSchoolFeedNow(db, v, str(fd, "calendarId"));
  refresh();
  if (!r.ok) return { ok: false, error: r.message };
  return { ok: true, message: `Read again: ${plural(r.confirmedChanged, "confirmed entry changed dates", "confirmed entries changed dates")}, ${r.added} new, ${r.toReview} waiting for review.` };
});

export const removeSchoolFeedAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  await db.transaction((tx) => removeSchoolFeed(tx, v, str(fd, "calendarId")));
  refresh();
  return { ok: true, message: "Feed removed. Confirmed entries were kept." };
});

export const reviewSchoolPeriodsAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const calendarId = str(fd, "calendarId");
  const periodIds = fd.getAll("periodId").map(String).slice(0, 200);
  if (str(fd, "do") === "dismiss") {
    const r = await db.transaction((tx) => dismissSchoolPeriods(tx, v, { calendarId, periodIds }));
    refresh();
    return { ok: true, message: `Set aside ${plural(r.dismissed, "entry", "entries")}. Nothing was published.` };
  }
  const types: Record<string, string> = {};
  for (const id of periodIds) types[id] = str(fd, `type:${id}`);
  const r = await db.transaction((tx) => confirmSchoolPeriods(tx, v, { calendarId, periodIds, types }));
  refresh();
  return { ok: true, message: `Confirmed ${plural(r.confirmed, "entry", "entries")}. Linked athletes now see ${r.confirmed === 1 ? "it" : "them"}.` };
});

export const promoteTypedSchoolAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const r = await db.transaction((tx) => promoteTypedSchool(tx, v, formToObject(fd)));
  refresh();
  return { ok: true, message: `${r.calendar.name} is now a shared calendar with ${plural(r.periods, "entry", "entries")}. ${plural(r.athletes, "athlete", "athletes")} linked.` };
});

export const linkAthleteSchoolAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const r = await db.transaction((tx) => linkAthleteSchool(tx, v, formToObject(fd)));
  refresh();
  return { ok: true, message: `Added ${r.school}. Its days off now show on the calendar.` };
});

export const unlinkAthleteSchoolAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  await db.transaction((tx) => unlinkAthleteSchool(tx, v, formToObject(fd)));
  refresh();
  return { ok: true, message: "School removed." };
});

export const addOwnSchoolPeriodAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const row = await db.transaction((tx) => addOwnSchoolPeriod(tx, v, formToObject(fd)));
  refresh();
  return { ok: true, message: `Added ${row.label}. It shows on this athlete's calendar only.` };
});

export const removeOwnSchoolPeriodAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  await db.transaction((tx) => removeOwnSchoolPeriod(tx, v, str(fd, "periodId")));
  refresh();
  return { ok: true, message: "Removed." };
});
