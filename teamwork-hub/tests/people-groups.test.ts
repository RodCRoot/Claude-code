import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { auditEvents, coachAssignments, groupMembers, groups } from "@/db/schema";
import { accessibleAthleteIds } from "@/lib/authz/policy";
import { peopleCsv } from "@/lib/people/export";
import { readPeopleFilter } from "@/lib/people/filter";
import { bulkUpdatePeople, getGroup, listGroups, saveGroup, setGroupActive, setGroupCoach, type BulkChange, type BulkTarget } from "@/lib/people/groups";
import { searchPeople } from "@/lib/people/queries";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";

let ctx: Awaited<ReturnType<typeof seedOrg>>;
const db = testDb();
beforeAll(async () => {
  ctx = await seedOrg();
}, 120_000);
afterAll(closeTestDb);

const erin = () => viewerFor(ctx, "erin");
const mk = async (name = `G ${randomUUID().slice(0, 6)}`) => db.transaction(async (tx) => saveGroup(tx, await erin(), { name }));
const bulk = async (target: BulkTarget, change: BulkChange, who = "erin") => db.transaction(async (tx) => bulkUpdatePeople(tx, await viewerFor(ctx, who), target, change));
const sees = async (who: string, key: string) => {
  const ids = await accessibleAthleteIds(db, await viewerFor(ctx, who), "profile.read");
  return ids === "all" || ids.includes(ctx.athletes[key]);
};

describe("groups and coaches", () => {
  it("a coach gains and loses athletes through a group, and archiving ends it", async () => {
    await db.delete(coachAssignments).where(and(eq(coachAssignments.orgId, ctx.orgId), eq(coachAssignments.coachUserId, ctx.users.tess)));
    const g = await mk();
    expect(await bulk({ athleteIds: [ctx.athletes.harper, ctx.athletes.leo] }, { do: "group", groupId: g.id })).toMatchObject({ selected: 2, changed: 2 });
    expect(await bulk({ athleteIds: [ctx.athletes.harper] }, { do: "group", groupId: g.id })).toMatchObject({ changed: 0 });
    expect(await sees("tess", "harper")).toBe(false);
    const coach = async (on: boolean) => db.transaction(async (tx) => setGroupCoach(tx, await erin(), g.id, ctx.users.tess, on));
    await Promise.all([coach(true), coach(true)]); // a double click
    expect(await db.select().from(coachAssignments).where(eq(coachAssignments.groupId, g.id))).toHaveLength(1);
    expect(await sees("tess", "harper")).toBe(true);
    await bulk({ athleteIds: [ctx.athletes.harper] }, { do: "ungroup", groupId: g.id });
    expect([await sees("tess", "harper"), await sees("tess", "leo")]).toEqual([false, true]);
    await db.transaction(async (tx) => setGroupActive(tx, await erin(), g.id, false));
    expect(await sees("tess", "leo")).toBe(false);
    await expect(bulk({ athleteIds: [ctx.athletes.harper] }, { do: "group", groupId: g.id })).rejects.toThrow(/archived/);
    expect((await getGroup(db, await erin(), g.id))!).toMatchObject({ total: 1, coaches: [] });
  });

  it("assigns and removes a coach for many athletes, replacing one that had ended", async () => {
    const mine = and(eq(coachAssignments.coachUserId, ctx.users.tess), eq(coachAssignments.athleteId, ctx.athletes.zoe));
    await db.delete(coachAssignments).where(mine);
    await db.insert(coachAssignments).values({ orgId: ctx.orgId, coachUserId: ctx.users.tess, athleteId: ctx.athletes.zoe, endsOn: "2020-01-01" });
    expect(await sees("tess", "zoe")).toBe(false);
    await bulk({ athleteIds: [ctx.athletes.zoe, ctx.athletes.mason] }, { do: "coach", coachUserId: ctx.users.tess });
    expect(await sees("tess", "zoe")).toBe(true);
    expect(await db.select().from(coachAssignments).where(mine)).toHaveLength(1);
    await bulk({ athleteIds: [ctx.athletes.zoe] }, { do: "uncoach", coachUserId: ctx.users.tess });
    expect(await sees("tess", "zoe")).toBe(false);
    await expect(bulk({ athleteIds: [ctx.athletes.zoe] }, { do: "coach", coachUserId: ctx.users.alex })).rejects.toThrow(/Choose a coach/);
  });

  it("tags everyone a filter matches, not only one page, and records who", async () => {
    const v = await erin();
    const { filter } = await readPeopleFilter(db, ctx.orgId, (k) => ({ kind: "all" })[k]);
    const { total, pageSize } = await searchPeople(db, v, filter);
    expect(total).toBeGreaterThan(pageSize);
    const r = await bulk({ filter }, { do: "tag", tag: "Newsletter 27" });
    expect(r).toMatchObject({ selected: total, changed: total });
    const [a] = await db.select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.action, "people.bulk_tag"))).orderBy(desc(auditEvents.createdAt)).limit(1);
    expect((a.after as { personIds: string[] }).personIds).toHaveLength(total);
    expect((await bulk({ personIds: [ctx.people.maya_parker] }, { do: "untag", tag: "Newsletter 27" })).changed).toBe(1);
  });

  it("finds athletes no coach has, and by coach", async () => {
    const v = await erin();
    const g = await mk();
    await db.delete(coachAssignments).where(eq(coachAssignments.orgId, ctx.orgId));
    const count = async (coach?: string) => (await searchPeople(db, v, { kind: "athletes", coach })).total;
    expect(await count("none")).toBe(await count());
    await bulk({ athleteIds: [ctx.athletes.maya] }, { do: "group", groupId: g.id });
    await db.transaction((tx) => setGroupCoach(tx, v, g.id, ctx.users.marcus, true));
    expect(await count("none")).toBe((await count()) - 1);
    expect(await count(ctx.users.marcus)).toBe(1);
  });

  it("the spreadsheet matches the list and carries groups and guardians", async () => {
    const v = await erin();
    const f = { kind: "athletes" as const };
    const { csv, count } = await peopleCsv(db, v, f);
    expect(count).toBe((await searchPeople(db, v, f)).total);
    expect(csv.split("\n")[0]).toContain("Groups,Tags,Guardians");
    expect(csv).toMatch(/Maya,Parker,.*Alex Parker/);
  });

  it("is front desk and up, and never crosses gyms", async () => {
    const other = await seedOrg();
    const g = await mk();
    for (const who of ["marcus", "alex", "maya"]) {
      const v = await viewerFor(ctx, who);
      await expect(db.transaction((tx) => saveGroup(tx, v, { name: "x" })), who).rejects.toThrow();
      await expect(listGroups(db, v), who).rejects.toThrow();
      await expect(peopleCsv(db, v, {}), who).rejects.toThrow();
      await expect(bulk({ athleteIds: [ctx.athletes.maya] }, { do: "group", groupId: g.id }, who), who).rejects.toThrow();
    }
    await expect(bulk({ athleteIds: [other.athletes.maya] }, { do: "group", groupId: g.id })).rejects.toThrow();
    await expect(bulk({ athleteIds: [ctx.athletes.maya, other.athletes.maya] }, { do: "group", groupId: g.id })).rejects.toThrow(/no longer/);
    const [foreign] = await db.select().from(groups).where(eq(groups.orgId, other.orgId)).limit(1);
    await expect(bulk({ athleteIds: [ctx.athletes.maya] }, { do: "group", groupId: foreign.id })).rejects.toThrow(/not found/);
    await expect(bulk({ athleteIds: [ctx.athletes.maya] }, { do: "coach", coachUserId: other.users.marcus })).rejects.toThrow(/Choose a coach/);
    expect(await getGroup(db, await erin(), foreign.id)).toBeNull();
    expect(await db.select().from(groupMembers).where(eq(groupMembers.groupId, g.id))).toHaveLength(0);
    await expect(mk(g.name.toUpperCase())).rejects.toThrow(/already/);
  }, 120_000);
});
