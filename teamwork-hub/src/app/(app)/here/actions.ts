"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/db";
import { safeAction, UserError, type ActionState } from "@/lib/actions";
import { requireViewer } from "@/lib/auth/viewer";
import { doorCheckIn } from "@/lib/scheduling/door-code";

export async function doorCheckInAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return safeAction(async () => {
    const v = await requireViewer();
    const id = z.string().uuid().safeParse(fd.get("bookingId"));
    if (!id.success) throw new UserError("Please scan the code again.");
    const r = await db.transaction((tx) => doorCheckIn(tx, v, { code: String(fd.get("code") ?? ""), bookingId: id.data }));
    revalidatePath("/here");
    return { ok: true, message: r.changed ? "Checked in. Have a great session!" : "Already checked in." };
  })();
}
