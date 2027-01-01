"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { requireViewer } from "@/lib/auth/viewer";
import { formToObject, safeAction, type ActionState } from "@/lib/actions";
import { markAfterCheckReviewed, markWeekReviewed, saveAfterCheck } from "@/lib/anywhere/after-check";
import { AFTER_CHECK } from "@/lib/anywhere/after-check-questions";
import { confirmLink, discardLinkPreview, refreshLinkNow, removeLink, setLinkEventKind, stageLink, stageReplacement, updateLink } from "@/lib/anywhere/calendar-links";
import { saveCalendarSettings, setWeeklyTarget } from "@/lib/anywhere/calendar-settings";
import { HURT } from "@/lib/checkins/questions";

function refresh() {
  revalidatePath("/anywhere", "layout");
  revalidatePath("/today");
  revalidatePath("/training", "layout");
  revalidatePath("/science", "layout");
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

// Every lib function below re-checks the viewer's rights over the submitted ids. The two that
// fetch (stage, refresh) take the root connection so no transaction stays open during the request.

export const stageLinkAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const row = await stageLink(db, v, formToObject(fd));
  refresh();
  const n = row.staged?.events.length ?? 0;
  return { ok: true, message: `Found ${plural(n, "event")}. Check the preview, then confirm.` };
});

export const replaceLinkAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const row = await stageReplacement(db, v, { linkId: String(fd.get("linkId") ?? ""), url: String(fd.get("url") ?? "") });
  refresh();
  return { ok: true, message: `Found ${plural(row.staged?.events.length ?? 0, "event")} at the new address. Check the preview, then confirm.` };
});

export const confirmLinkAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const id = String(fd.get("linkId") ?? "");
  if (fd.get("do") === "discard") {
    await db.transaction((tx) => discardLinkPreview(tx, v, id));
    refresh();
    return { ok: true, message: "Preview discarded. Nothing was added." };
  }
  // Travel and rest days are only the boxes this person ticked in the preview.
  const mark = fd.getAll("mark").map(String).slice(0, 200);
  const r = await db.transaction((tx) => confirmLink(tx, v, id, new Date(), { mark }));
  refresh();
  return { ok: true, message: `Calendar linked: ${r.added} added, ${r.updated} updated, ${r.removed} removed${r.marked ? `, ${r.marked} marked as travel or rest` : ""}. It refreshes about once a day.` };
});

export const refreshLinkAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const r = await refreshLinkNow(db, v, String(fd.get("linkId") ?? ""));
  refresh();
  if (!r.ok) return { ok: false, error: r.message };
  return { ok: true, message: `Refreshed: ${r.added} added, ${r.updated} updated, ${r.removed} removed.` };
});

export const removeLinkAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const r = await db.transaction((tx) => removeLink(tx, v, String(fd.get("linkId") ?? "")));
  refresh();
  return { ok: true, message: `Calendar removed.${r.kept ? ` ${plural(r.kept, "logged day")} stayed in the history.` : ""}` };
});

export const updateLinkAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  await db.transaction((tx) => updateLink(tx, v, formToObject(fd)));
  refresh();
  return { ok: true, message: "Saved." };
});

export const setEventKindAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  await db.transaction((tx) => setLinkEventKind(tx, v, formToObject(fd)));
  refresh();
  return { ok: true, message: "Changed. A refresh will keep it this way." };
});

export const saveAfterCheckAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const r = await db.transaction((tx) => saveAfterCheck(tx, v, formToObject(fd)));
  refresh();
  if (r.participated !== "yes") return { ok: true, message: AFTER_CHECK.absentNote, data: { saved: true } };
  const thanks = r.loggedAs === "athlete" ? "Thanks. Your coach can see it now." : "Saved. The coach can see it now.";
  return { ok: true, message: r.sharpPain ? `${thanks} ${HURT.sharpNote}` : thanks, data: { saved: true } };
});

export const reviewAfterCheckAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const note = fd.get("note");
  const changed = await db.transaction((tx) => markAfterCheckReviewed(tx, v, String(fd.get("checkId") ?? ""), new Date(), { note: typeof note === "string" ? note : null }));
  refresh();
  return { ok: true, message: changed ? "Marked reviewed." : "Already reviewed." };
});

export const reviewWeekAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const { marked } = await db.transaction((tx) => markWeekReviewed(tx, v, formToObject(fd)));
  refresh();
  return { ok: true, message: marked === 0 ? "Nothing was waiting for that week." : `${plural(marked, "check")} marked reviewed.` };
});

export const setWeeklyTargetAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const t = await db.transaction((tx) => setWeeklyTarget(tx, v, formToObject(fd)));
  refresh();
  return { ok: true, message: t ? `Weekly target set to ${t.sessions}.` : "Back to the organization's weekly target." };
});

export const saveCalendarSettingsAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  await db.transaction((tx) => saveCalendarSettings(tx, v, { ...formToObject(fd), reminderOn: fd.get("reminderOn") === "on", reminderEmail: fd.get("reminderEmail") === "on", reminderSms: fd.get("reminderSms") === "on" }));
  revalidatePath("/settings", "layout");
  refresh();
  return { ok: true, message: "Saved." };
});
