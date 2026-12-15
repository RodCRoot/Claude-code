"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { formToObject, type ActionState } from "@/lib/actions";
import { requireViewer } from "@/lib/auth/viewer";
import { domainAction } from "@/lib/messaging/action-helpers";
import { savePhoneLineSettings } from "@/lib/voice/settings";

export const savePhoneLineAction = domainAction(async (_p: ActionState, fd: FormData): Promise<ActionState> => {
  const v = await requireViewer();
  await db.transaction((tx) => savePhoneLineSettings(tx, v, formToObject(fd)));
  revalidatePath("/settings/phone");
  revalidatePath("/settings/go-live");
  return { ok: true, message: "Phone line settings saved." };
});
