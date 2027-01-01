import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "@/db";
import { athletes, coachAssignments, groupMembers, groups, people, personTags, tags, users } from "@/db/schema";
import { UserError } from "@/lib/actions";
import { audit } from "@/lib/audit";
import { assertCan, type Viewer } from "@/lib/authz/policy";
import { PAGE_SIZE, peopleWhere, type PeopleFilter } from "./queries";

/**
 * Training groups and who coaches whom. A coach sees only the athletes assigned to them, directly
 * or through a group, so these two lists decide what each coach can open. Front desk and up.
 */
const actor = (v: Viewer) => ({ orgId: v.orgId, actorUserId: v.userId, actorRole: v.role });

export const GROUP_KINDS = [
  { value: "training_group", label: "Training group" },
  { value: "team", label: "Team" },
  { value: "program", label: "Program" },
] as const;

/** One bulk change covers at most this many people. */
export const MAX_BULK = 2000;

const groupSchema = z.object({
  name: z.string().trim().min(1, "Give the group a name.").max(80),
  kind: z.enum(["training_group", "team", "program"]).default("training_group"),
  sport: z.string().trim().max(60).optional().transform((s) => s || null),
});

async function ownGroup(tx: Tx, v: Viewer, id: string) {
  const [g] = z.uuid().safeParse(id).success ? await tx.select().from(groups).where(and(eq(groups.id, id), eq(groups.orgId, v.orgId))).for("update") : [];
  if (!g) throw new UserError("Group not found.");
  return g;
}

async function nameFree(tx: Tx, v: Viewer, name: string, except?: string) {
  const [dup] = await tx.select({ id: groups.id }).from(groups).where(and(eq(groups.orgId, v.orgId), eq(groups.active, true), sql`lower(${groups.name}) = ${name.toLowerCase()}`));
  if (dup && dup.id !== except) throw new UserError("There is already a group with that name.", { name: "Already used" });
}

export async function saveGroup(tx: Tx, v: Viewer, raw: unknown, id?: string) {
  assertCan(v, "people.manage");
  const input = groupSchema.parse(raw);
  const before = id ? await ownGroup(tx, v, id) : null;
  await nameFree(tx, v, input.name, id);
  const [g] = before ? await tx.update(groups).set(input).where(eq(groups.id, before.id)).returning() : await tx.insert(groups).values({ orgId: v.orgId, ...input }).returning();
  await audit(tx, actor(v), before ? "group.update" : "group.create", "group", g.id, { summary: g.name, before: before ? { name: before.name, kind: before.kind, sport: before.sport } : undefined, after: input });
  return g;
}

/** Archiving hides the group from new choices and ends the access coaches had through it. Members and history stay. */
export async function setGroupActive(tx: Tx, v: Viewer, id: string, active: boolean) {
  assertCan(v, "people.manage");
  const g = await ownGroup(tx, v, id);
  if (g.active === active) return;
  if (active) await nameFree(tx, v, g.name, g.id);
  await tx.update(groups).set({ active }).where(eq(groups.id, g.id));
  const ended = active ? [] : await tx.delete(coachAssignments).where(and(eq(coachAssignments.orgId, v.orgId), eq(coachAssignments.groupId, g.id))).returning({ coach: coachAssignments.coachUserId });
  await audit(tx, actor(v), active ? "group.restore" : "group.archive", "group", g.id, { summary: g.name, before: ended.length ? { coachUserIds: ended.map((e) => e.coach) } : undefined });
}

/** Who can be given athletes: coaches, and owners/admins who also coach. */
export async function coachOptions(tx: Tx, orgId: string) {
  return tx
    .select({ id: users.id, name: users.displayName, role: users.role })
    .from(users)
    .where(and(eq(users.orgId, orgId), inArray(users.role, ["owner", "admin", "coach"]), isNull(users.disabledAt)))
    .orderBy(asc(users.displayName));
}

async function ownCoach(tx: Tx, v: Viewer, coachUserId: string) {
  const c = (await coachOptions(tx, v.orgId)).find((x) => x.id === coachUserId);
  if (!c) throw new UserError("Choose a coach.", { coachUserId: "Not found" });
  return c;
}

export async function setGroupCoach(tx: Tx, v: Viewer, groupId: string, coachUserId: string, on: boolean) {
  assertCan(v, "people.manage");
  const g = await ownGroup(tx, v, groupId); // the lock keeps two clicks from adding the coach twice
  const mine = and(eq(coachAssignments.orgId, v.orgId), eq(coachAssignments.groupId, g.id), eq(coachAssignments.coachUserId, coachUserId));
  if (on) {
    if (!g.active) throw new UserError("Bring this group back first.");
    await ownCoach(tx, v, coachUserId);
    await tx.delete(coachAssignments).where(mine); // drops one that had ended, or a duplicate
    await tx.insert(coachAssignments).values({ orgId: v.orgId, coachUserId, groupId: g.id });
  } else await tx.delete(coachAssignments).where(mine);
  await audit(tx, actor(v), on ? "coach.assign" : "coach.unassign", "group", g.id, { summary: g.name, after: { coachUserId } });
}

// --- Changes to many people at once ----------------------------------------------------------------

export type BulkTarget = { personIds: string[] } | { athleteIds: string[] } | { filter: PeopleFilter };
export type BulkChange =
  | { do: "tag" | "untag"; tag: string }
  | { do: "group" | "ungroup"; groupId: string }
  | { do: "coach" | "uncoach"; coachUserId: string };

/** The people a selection means, within what this viewer may see. */
async function resolveTarget(tx: Tx, v: Viewer, target: BulkTarget) {
  const ids = "personIds" in target ? target.personIds : "athleteIds" in target ? target.athleteIds : null;
  if (ids?.some((id) => !z.uuid().safeParse(id).success)) throw new UserError("Person not found.");
  const where = await peopleWhere(tx, v, "filter" in target ? target.filter : { kind: "all" });
  const rows = where
    ? await tx
        .select({ personId: people.id, athleteId: athletes.id })
        .from(people)
        .leftJoin(athletes, eq(athletes.personId, people.id))
        .where(ids ? and(where, ids.length ? inArray("personIds" in target ? people.id : athletes.id, ids) : sql`false`) : where)
        .limit(MAX_BULK + 1)
    : [];
  if (!rows.length) throw new UserError("Choose at least one person.");
  if (rows.length > MAX_BULK) throw new UserError(`That is more than ${MAX_BULK} people. Narrow the list first.`);
  if (ids && rows.length !== new Set(ids).size) throw new UserError("Some of those people are no longer in the list. Reload and choose again.");
  return rows;
}

/** Applies one change to everyone selected. Contacts who are not athletes are skipped for groups and coaches. */
export async function bulkUpdatePeople(tx: Tx, v: Viewer, target: BulkTarget, change: BulkChange) {
  assertCan(v, "people.manage");
  const rows = await resolveTarget(tx, v, target);
  const personIds = rows.map((r) => r.personId);
  const athleteIds = rows.flatMap((r) => (r.athleteId ? [r.athleteId] : []));
  const people_ = change.do === "tag" || change.do === "untag";
  if (!people_ && !athleteIds.length) throw new UserError("None of those people are athletes.");
  let changed = 0;
  let what = "";

  if (change.do === "tag" || change.do === "untag") {
    what = change.tag.trim();
    if (!what || what.length > 60) throw new UserError("Name the tag.", { tag: "Required" });
    let [t] = await tx.select().from(tags).where(and(eq(tags.orgId, v.orgId), eq(tags.name, what)));
    if (!t && change.do === "tag") [t] = await tx.insert(tags).values({ orgId: v.orgId, name: what }).returning();
    if (t && change.do === "tag") changed = (await tx.insert(personTags).values(personIds.map((personId) => ({ personId, tagId: t.id }))).onConflictDoNothing().returning({ id: personTags.personId })).length;
    else if (t) changed = (await tx.delete(personTags).where(and(eq(personTags.tagId, t.id), inArray(personTags.personId, personIds))).returning({ id: personTags.personId })).length;
  } else if (change.do === "group" || change.do === "ungroup") {
    const g = await ownGroup(tx, v, change.groupId);
    what = g.name;
    if (change.do === "group") {
      if (!g.active) throw new UserError("That group is archived.");
      changed = (await tx.insert(groupMembers).values(athleteIds.map((athleteId) => ({ groupId: g.id, athleteId }))).onConflictDoNothing().returning({ id: groupMembers.athleteId })).length;
    } else changed = (await tx.delete(groupMembers).where(and(eq(groupMembers.groupId, g.id), inArray(groupMembers.athleteId, athleteIds))).returning({ id: groupMembers.athleteId })).length;
  } else if (change.do === "coach" || change.do === "uncoach") {
    const mine = and(eq(coachAssignments.orgId, v.orgId), eq(coachAssignments.coachUserId, change.coachUserId), inArray(coachAssignments.athleteId, athleteIds));
    if (change.do === "coach") {
      what = (await ownCoach(tx, v, change.coachUserId)).name;
      await tx.select({ id: users.id }).from(users).where(eq(users.id, change.coachUserId)).for("update"); // one change to this coach at a time
      const have = await tx
        .select({ id: coachAssignments.id, a: coachAssignments.athleteId, current: sql<boolean>`${coachAssignments.startsOn} is null and ${coachAssignments.endsOn} is null` })
        .from(coachAssignments)
        .where(mine);
      const ok = new Set(have.filter((h) => h.current).map((h) => h.a));
      const add = athleteIds.filter((a) => !ok.has(a));
      const dated = have.filter((h) => !h.current && !ok.has(h.a)).map((h) => h.id);
      if (dated.length) await tx.delete(coachAssignments).where(inArray(coachAssignments.id, dated));
      if (add.length) await tx.insert(coachAssignments).values(add.map((athleteId) => ({ orgId: v.orgId, coachUserId: change.coachUserId, athleteId })));
      changed = add.length;
    } else {
      const [c] = await tx.select({ name: users.displayName }).from(users).where(and(eq(users.id, change.coachUserId), eq(users.orgId, v.orgId)));
      if (!c) throw new UserError("Choose a coach.", { coachUserId: "Not found" });
      what = c.name;
      changed = (await tx.delete(coachAssignments).where(mine).returning({ id: coachAssignments.id })).length;
    }
  }

  // One line per bulk change; a change to one person is kept on that person's record.
  const one = personIds.length === 1;
  await audit(tx, actor(v), `people.bulk_${change.do}`, one ? "person" : "people", one ? personIds[0] : null, {
    summary: `${what}: ${changed} of ${personIds.length}`,
    after: { ...change, personIds },
  });
  return { selected: personIds.length, athletes: athleteIds.length, changed, what };
}

// --- Reading ----------------------------------------------------------------------------------------

export async function listGroups(tx: Tx, v: Viewer) {
  assertCan(v, "people.manage");
  const rows = await tx.execute(sql`
    select g.id, g.name, g.kind, g.sport, g.active,
      (select count(*)::int from group_members gm join athletes a on a.id = gm.athlete_id where gm.group_id = g.id and a.active) as members,
      (select coalesce(array_agg(distinct u.display_name), '{}') from coach_assignments ca join users u on u.id = ca.coach_user_id where ca.group_id = g.id) as coaches
    from groups g where g.org_id = ${v.orgId} order by g.active desc, g.name`);
  return rows.rows as { id: string; name: string; kind: string; sport: string | null; active: boolean; members: number; coaches: string[] }[];
}

export async function getGroup(tx: Tx, v: Viewer, id: string, page = 1) {
  assertCan(v, "people.manage");
  if (!z.uuid().safeParse(id).success) return null;
  const [group] = await tx.select().from(groups).where(and(eq(groups.id, id), eq(groups.orgId, v.orgId)));
  if (!group) return null;
  const from = tx.select({ athleteId: athletes.id, personId: people.id, firstName: people.firstName, lastName: people.lastName, level: athletes.level, active: athletes.active }).from(groupMembers).innerJoin(athletes, eq(athletes.id, groupMembers.athleteId)).innerJoin(people, eq(people.id, athletes.personId)).where(eq(groupMembers.groupId, id));
  const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(groupMembers).where(eq(groupMembers.groupId, id));
  const pages = Math.max(1, Math.ceil(n / PAGE_SIZE));
  const at = Math.min(Math.max(1, page), pages);
  const members = await from.orderBy(asc(people.lastName), asc(people.firstName), asc(people.id)).limit(PAGE_SIZE).offset((at - 1) * PAGE_SIZE);
  const coaches = await tx.selectDistinct({ id: users.id, name: users.displayName }).from(coachAssignments).innerJoin(users, eq(users.id, coachAssignments.coachUserId)).where(eq(coachAssignments.groupId, id)).orderBy(asc(users.displayName));
  return { group, members, total: n, page: at, pages, coaches };
}

/** Coaches an athlete has directly, as opposed to through a group: the ones the profile can remove. */
export async function directCoaches(tx: Tx, v: Viewer, athleteId: string) {
  assertCan(v, "people.manage");
  return tx.selectDistinct({ id: users.id, name: users.displayName }).from(coachAssignments).innerJoin(users, eq(users.id, coachAssignments.coachUserId)).where(and(eq(coachAssignments.orgId, v.orgId), eq(coachAssignments.athleteId, athleteId))).orderBy(asc(users.displayName));
}
