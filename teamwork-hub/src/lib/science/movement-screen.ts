import { and, desc, eq } from "drizzle-orm";
import type { Tx } from "@/db";
import { athletes, movementScreens, users, type MovementScreenAnswers } from "@/db/schema";
import { UserError } from "@/lib/actions";
import { audit } from "@/lib/audit";
import { AuthzError, isStaff, requireOnAthlete, type Viewer } from "@/lib/authz/policy";
import { orgTimezone } from "@/lib/scheduling/common";
import { todayLocal } from "@/lib/time";
import { actorOf } from "./access";
import { SCREEN_TESTS, scoreScreen } from "./movement-screen-score";

/** Save a movement screen. Staff who may write this athlete's health data: pain answers are health data. */
export async function saveMovementScreen(tx: Tx, v: Viewer, input: { athleteId: string; screenedOn: string; answers: Record<string, unknown>; note?: string | null }, now = new Date()) {
  if (!isStaff(v)) throw new AuthzError();
  await requireOnAthlete(tx, v, input.athleteId, "health.write");
  const today = todayLocal(await orgTimezone(tx, v.orgId), now);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.screenedOn) || Number.isNaN(Date.parse(input.screenedOn)) || input.screenedOn > today) throw new UserError("Check the date.", { screenedOn: "Today or earlier" });
  const answers: MovementScreenAnswers = {};
  const errors: Record<string, string> = {};
  const mark = (key: string) => {
    const raw = input.answers[key];
    const n = Number(raw);
    if (raw === "" || raw == null || !Number.isInteger(n) || n < 0 || n > 3) errors[key] = "0 to 3";
    return n;
  };
  for (const t of SCREEN_TESTS) {
    answers[t.key] = {
      ...(t.sides ? { left: mark(`${t.key}_left`), right: mark(`${t.key}_right`) } : { score: mark(t.key) }),
      ...(t.clearing && ["on", "true", true].includes(input.answers[`${t.key}_pain`] as string) ? { clearingPain: true } : {}),
    };
  }
  if (Object.keys(errors).length) throw new UserError("Give every test a score from 0 to 3.", errors);
  const note = input.note?.trim() || null;
  if (note && note.length > 1000) throw new UserError("Keep the note under 1,000 characters.", { note: "Too long" });
  const s = scoreScreen(answers);
  const [row] = await tx.insert(movementScreens).values({ orgId: v.orgId, athleteId: input.athleteId, screenedOn: input.screenedOn, answers, total: s.total, note, recordedBy: v.userId }).returning({ id: movementScreens.id });
  // The audit log has a wider audience than health data: say that it happened, not what it found.
  await audit(tx, actorOf(v), "science.movement_screen", "athlete", input.athleteId, { summary: "Movement screen recorded" });
  return { id: row.id, ...s };
}

export async function removeMovementScreen(tx: Tx, v: Viewer, id: string) {
  if (!isStaff(v)) throw new AuthzError();
  const [r] = await tx.select({ athleteId: movementScreens.athleteId }).from(movementScreens).where(and(eq(movementScreens.id, id), eq(movementScreens.orgId, v.orgId)));
  if (!r) throw new UserError("That screen is already gone.");
  await requireOnAthlete(tx, v, r.athleteId, "health.write");
  await tx.delete(movementScreens).where(eq(movementScreens.id, id));
  await audit(tx, actorOf(v), "science.movement_screen_remove", "athlete", r.athleteId, { summary: "Movement screen removed" });
}

/** Newest first. Needs health access to the athlete. */
export async function listMovementScreens(tx: Tx, v: Viewer, athleteId: string, limit = 10) {
  await requireOnAthlete(tx, v, athleteId, "health.read");
  const rows = await tx
    .select({ id: movementScreens.id, screenedOn: movementScreens.screenedOn, answers: movementScreens.answers, note: movementScreens.note, by: users.displayName })
    .from(movementScreens)
    .innerJoin(athletes, eq(athletes.id, movementScreens.athleteId))
    .leftJoin(users, eq(users.id, movementScreens.recordedBy))
    .where(and(eq(movementScreens.orgId, v.orgId), eq(movementScreens.athleteId, athleteId)))
    .orderBy(desc(movementScreens.screenedOn), desc(movementScreens.createdAt))
    .limit(limit);
  return rows.map((r) => ({ ...r, ...scoreScreen(r.answers) }));
}
