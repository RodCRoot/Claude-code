import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "@/db";
import { athletes, people, personSkills, skillDefinitions, users } from "@/db/schema";
import { UserError } from "@/lib/actions";
import { audit } from "@/lib/audit";
import { assertCan, canOnAthlete, requireOnAthlete, type Viewer } from "@/lib/authz/policy";

/**
 * The gym's skill checklist (say, "Hang clean") and who has been signed off on each one. Owner and
 * admin keep the list, coaches sign off their own athletes, families read it.
 */
const actor = (v: Viewer) => ({ orgId: v.orgId, actorUserId: v.userId, actorRole: v.role });

const input = z.object({
  id: z.uuid().optional(),
  name: z.string().trim().min(1, "Give the skill a name.").max(80),
  category: z.string().trim().max(40).optional().transform((s) => s || "Skills"),
  sortOrder: z.coerce.number().int().min(0).max(999).default(0),
});

async function ownSkill(tx: Tx, v: Viewer, id: string) {
  const [s] = z.uuid().safeParse(id).success ? await tx.select().from(skillDefinitions).where(and(eq(skillDefinitions.id, id), eq(skillDefinitions.orgId, v.orgId))).for("update") : [];
  if (!s) throw new UserError("Skill not found.");
  return s;
}

async function nameFree(tx: Tx, v: Viewer, name: string, except?: string) {
  const [dup] = await tx.select({ id: skillDefinitions.id }).from(skillDefinitions).where(and(eq(skillDefinitions.orgId, v.orgId), isNull(skillDefinitions.archivedAt), sql`lower(${skillDefinitions.name}) = ${name.toLowerCase()}`));
  if (dup && dup.id !== except) throw new UserError("That skill is already on the list.", { name: "Already used" });
}

export async function saveSkill(tx: Tx, v: Viewer, raw: unknown) {
  assertCan(v, "settings.manage");
  const p = input.safeParse(raw);
  if (!p.success) throw new UserError(p.error.issues[0].message);
  const { id, ...values } = p.data;
  const before = id ? await ownSkill(tx, v, id) : null;
  await nameFree(tx, v, values.name, id);
  const [row] = before
    ? await tx.update(skillDefinitions).set(values).where(eq(skillDefinitions.id, before.id)).returning()
    : await tx.insert(skillDefinitions).values({ orgId: v.orgId, ...values }).returning();
  await audit(tx, actor(v), before ? "skill.update" : "skill.create", "skill", row.id, { summary: `Skill ${before ? "changed" : "added"}: ${row.name}`, before: before ?? undefined, after: values });
  return row.name;
}

export async function setSkillArchived(tx: Tx, v: Viewer, id: string, archived: boolean) {
  assertCan(v, "settings.manage");
  const s = await ownSkill(tx, v, id);
  if (!!s.archivedAt === archived) return;
  if (!archived) await nameFree(tx, v, s.name, s.id);
  await tx.update(skillDefinitions).set({ archivedAt: archived ? new Date() : null }).where(eq(skillDefinitions.id, s.id));
  await audit(tx, actor(v), archived ? "skill.archive" : "skill.restore", "skill", s.id, { summary: `Skill ${archived ? "archived" : "restored"}: ${s.name}` });
}

export async function listSkills(tx: Tx, v: Viewer) {
  return tx
    .select({ id: skillDefinitions.id, name: skillDefinitions.name, category: skillDefinitions.category, sortOrder: skillDefinitions.sortOrder, archivedAt: skillDefinitions.archivedAt, athletes: sql<number>`(select count(*)::int from person_skills ps where ps.skill_id = skill_definitions.id)` })
    .from(skillDefinitions)
    .where(eq(skillDefinitions.orgId, v.orgId))
    .orderBy(sql`${skillDefinitions.archivedAt} is not null`, asc(skillDefinitions.category), asc(skillDefinitions.sortOrder), asc(skillDefinitions.name));
}

export async function signOffSkill(tx: Tx, v: Viewer, i: { athleteId: string; skillId: string; done: boolean }) {
  if (!z.uuid().safeParse(i.athleteId).success) throw new UserError("Athlete not found.");
  await requireOnAthlete(tx, v, i.athleteId, "training.write");
  const s = await ownSkill(tx, v, i.skillId);
  if (i.done && s.archivedAt) throw new UserError("That skill is no longer on the list.");
  const changed = i.done
    ? await tx.insert(personSkills).values({ athleteId: i.athleteId, skillId: s.id, awardedBy: v.userId }).onConflictDoNothing().returning({ id: personSkills.id })
    : await tx.delete(personSkills).where(and(eq(personSkills.athleteId, i.athleteId), eq(personSkills.skillId, s.id))).returning({ id: personSkills.id });
  if (!changed.length) return;
  const [who] = await tx.select({ first: people.firstName, last: people.lastName }).from(athletes).innerJoin(people, eq(people.id, athletes.personId)).where(eq(athletes.id, i.athleteId));
  await audit(tx, actor(v), i.done ? "skill.sign_off" : "skill.sign_off_remove", "athlete", i.athleteId, { summary: `${who.first} ${who.last} ${i.done ? "signed off on" : "no longer signed off on"} ${s.name}` });
}

/** An athlete's checklist. Null when the viewer may not see their training. */
export async function athleteSkills(tx: Tx, v: Viewer, athleteId: string) {
  if (!(await canOnAthlete(tx, v, athleteId, "training.read"))) return null;
  const canSign = await canOnAthlete(tx, v, athleteId, "training.write");
  const rows = await tx
    .select({ id: skillDefinitions.id, name: skillDefinitions.name, category: skillDefinitions.category, archivedAt: skillDefinitions.archivedAt, awardedAt: personSkills.awardedAt, by: users.displayName })
    .from(skillDefinitions)
    .leftJoin(personSkills, and(eq(personSkills.skillId, skillDefinitions.id), eq(personSkills.athleteId, athleteId)))
    .leftJoin(users, eq(users.id, personSkills.awardedBy))
    .where(eq(skillDefinitions.orgId, v.orgId))
    .orderBy(asc(skillDefinitions.category), asc(skillDefinitions.sortOrder), asc(skillDefinitions.name));
  return { canSign, skills: rows.filter((r) => r.awardedAt || !r.archivedAt) };
}
