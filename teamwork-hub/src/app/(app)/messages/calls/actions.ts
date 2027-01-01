"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/db";
import type { ActionState } from "@/lib/actions";
import { requireViewer } from "@/lib/auth/viewer";
import { domainAction, str } from "@/lib/messaging/action-helpers";
import { markCallHandled } from "@/lib/voice/calls";

export const markCallHandledAction = domainAction(async (_p: ActionState, fd: FormData): Promise<ActionState> => {
  const v = await requireViewer();
  await db.transaction((tx) => markCallHandled(tx, v, str(fd, "callId")));
  revalidatePath("/messages/calls");
  return { ok: true, message: "Marked as handled." };
});
