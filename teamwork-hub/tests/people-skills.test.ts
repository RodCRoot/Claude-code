import { afterAll, beforeAll, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { auditEvents, coachAssignments } from "@/db/schema";
import { athleteSkills, listSkills, saveSkill, setSkillArchived, signOffSkill } from "@/lib/people/skills";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";

let ctx: Awaited<ReturnType<typeof seedOrg>>;
const db = testDb();
beforeAll(async () => {
  ctx = await seedOrg();
}, 120_000);
afterAll(closeTestDb);

const as = (who: string) => viewerFor(ctx, who);
const add = async (name: string, who = "rod") => db.transaction(async (tx) => saveSkill(tx, await as(who), { name, category: "Lifting" }));
const find = async (name: string) => (await listSkills(db, await as("rod"))).find((s) => s.name === name)!;
const sign = async (who: string, skillId: string, done = true, athlete = "maya") => db.transaction(async (tx) => signOffSkill(tx, await as(who), { athleteId: ctx.athletes[athlete], skillId, done }));
const seen = async (who: string, name: string, athlete = "maya") => (await athleteSkills(db, await as(who), ctx.athletes[athlete]))?.skills.find((s) => s.name === name);

it("the owner keeps the list; coaches and front desk cannot", async () => {
  await add("Front squat");
  await expect(add("front SQUAT")).rejects.toThrow(/already on the list/);
  for (const who of ["erin", "tess", "alex", "maya"]) await expect(add("X", who), who).rejects.toThrow();
  const s = await find("Front squat");
  await db.transaction(async (tx) => saveSkill(tx, await as("rod"), { id: s.id, name: "Front squat 2", sortOrder: "5" }));
  expect(await find("Front squat 2")).toMatchObject({ id: s.id, sortOrder: 5 });
});

it("a coach signs off their own athlete once, and the family sees it", async () => {
  await add("Snatch");
  const s = await find("Snatch");
  await db.insert(coachAssignments).values({ orgId: ctx.orgId, coachUserId: ctx.users.marcus, athleteId: ctx.athletes.maya });
  await sign("marcus", s.id);
  await sign("marcus", s.id);
  expect((await find("Snatch")).athletes).toBe(1);
  for (const who of ["alex", "maya"]) {
    expect((await seen(who, "Snatch"))?.awardedAt, who).toBeInstanceOf(Date);
    expect((await athleteSkills(db, await as(who), ctx.athletes.maya))!.canSign, who).toBe(false);
    await expect(sign(who, s.id, false), who).rejects.toThrow();
  }
  expect(await athleteSkills(db, await as("sam"), ctx.athletes.maya)).toBeNull();
  expect(await db.$count(auditEvents, and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.action, "skill.sign_off")))).toBe(1);

  // Archiving keeps what was earned and stops new sign-offs.
  await db.transaction(async (tx) => setSkillArchived(tx, await as("rod"), s.id, true));
  expect(await seen("maya", "Snatch")).toBeTruthy();
  expect(await seen("rod", "Snatch", "eli")).toBeUndefined();
  await expect(sign("rod", s.id, true, "eli")).rejects.toThrow(/no longer on the list/);
  await sign("marcus", s.id, false);
  expect(await seen("maya", "Snatch")).toBeUndefined();
});

it("another gym's skill cannot be used", async () => {
  const other = await seedOrg();
  const theirs = (await listSkills(db, await viewerFor(other, "rod")))[0];
  await expect(sign("rod", theirs.id)).rejects.toThrow(/not found/);
});
