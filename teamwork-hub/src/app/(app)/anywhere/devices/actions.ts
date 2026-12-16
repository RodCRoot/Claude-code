"use server";

import QRCode from "qrcode";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { requireViewer } from "@/lib/auth/viewer";
import { formToObject, safeAction, UserError, type ActionState } from "@/lib/actions";
import { saveDeviceSettings } from "@/lib/anywhere/device-common";
import { attachWorkout, detachWorkout, rateWorkout, resetWorkoutMatch } from "@/lib/anywhere/device-workouts";
import { createPairingCode, disconnectAndDeleteDeviceData, disconnectDevice, pairingLink } from "@/lib/anywhere/devices";
import { env } from "@/lib/env";

function refresh() {
  revalidatePath("/anywhere", "layout");
  revalidatePath("/today");
  revalidatePath("/training", "layout");
  revalidatePath("/science", "layout");
}

// Every lib function below re-checks the viewer's rights over the submitted ids.

/**
 * Record consent and make a pairing code. The code, its link and its QR picture go back to this
 * one browser in the action result and are shown once: they are not stored, logged or put in a URL.
 */
export const createPairingCodeAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const made = await db.transaction((tx) => createPairingCode(tx, v, { athleteId: String(fd.get("athleteId") ?? ""), consent: fd.get("consent") === "on", consentVersion: String(fd.get("consentVersion") ?? "") }));
  const link = pairingLink(made.code, env().APP_URL);
  const qr = await QRCode.toDataURL(link, { margin: 1, width: 440, errorCorrectionLevel: "M" });
  refresh();
  return { ok: true, message: "Your code is ready.", data: { code: made.code, expiresAt: made.expiresAt.toISOString(), link, qr } };
});

export const disconnectDeviceAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const r = await db.transaction((tx) => disconnectDevice(tx, v, String(fd.get("connectionId") ?? "")));
  refresh();
  return { ok: true, message: r.already ? "That phone was already disconnected." : "Disconnected. No new workouts will arrive from that phone. Workouts already here were kept." };
});

export const deleteDeviceDataAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  if (fd.get("confirm") !== "on") throw new UserError("Tick the box to confirm. This cannot be undone.", { confirm: "Tick the box to confirm" });
  const r = await db.transaction((tx) => disconnectAndDeleteDeviceData(tx, v, String(fd.get("athleteId") ?? "")));
  refresh();
  return {
    ok: true,
    message: `Done. ${r.disconnected} phone${r.disconnected === 1 ? "" : "s"} disconnected and ${r.workoutsDeleted} watch workout${r.workoutsDeleted === 1 ? "" : "s"} deleted.${r.ratingsKept ? ` ${r.ratingsKept} effort rating${r.ratingsKept === 1 ? " was" : "s were"} kept, without the watch minutes.` : ""} Anything typed by a person was kept.`,
  };
});

export const attachWorkoutAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const r = await db.transaction((tx) => attachWorkout(tx, v, formToObject(fd)));
  refresh();
  return {
    ok: true,
    message: `Attached to ${r.target.type.toLowerCase()}. It is counted once.${r.ownLoad === "moved_to_event" ? " The minutes and effort you gave it now belong to that event." : r.ownLoad === "removed" ? " The effort you gave the watch entry was removed, because that line has its own." : ""}`,
  };
});

export const detachWorkoutAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  await db.transaction((tx) => detachWorkout(tx, v, String(fd.get("workoutId") ?? "")));
  refresh();
  return { ok: true, message: "Saved as its own activity. The Hub will not attach it to anything again." };
});

export const resetWorkoutMatchAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  await db.transaction((tx) => resetWorkoutMatch(tx, v, String(fd.get("workoutId") ?? "")));
  refresh();
  return { ok: true, message: "Answer cleared." };
});

export const rateWorkoutAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const r = await db.transaction((tx) => rateWorkout(tx, v, formToObject(fd)));
  refresh();
  return { ok: true, message: `Saved. Session load: ${r.load}.` };
});

export const saveDeviceSettingsAction = safeAction(async (_p: ActionState, fd: FormData) => {
  const v = await requireViewer();
  const s = await db.transaction((tx) => saveDeviceSettings(tx, v, { familiesMayConnect: fd.get("familiesMayConnect") === "on" }));
  revalidatePath("/settings", "layout");
  refresh();
  return { ok: true, message: s.familiesMayConnect ? "Saved. Families may now connect watches and trackers." : "Saved. Connecting is off: no new codes, no pairing, and syncing is paused." };
});
