import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { auditEvents } from "@/db/schema";
import { listMovementScreens, removeMovementScreen, saveMovementScreen } from "@/lib/science/movement-screen";
import { SCREEN_TESTS, scoreScreen } from "@/lib/science/movement-screen-score";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";

const db = testDb();
let ctx: Awaited<ReturnType<typeof seedOrg>>;
beforeAll(async () => {
  ctx = await seedOrg();
}, 120_000);
afterAll(closeTestDb);

const all = (n: string) => Object.fromEntries(SCREEN_TESTS.flatMap((t) => (t.sides ? [[`${t.key}_left`, n], [`${t.key}_right`, n]] : [[t.key, n]])));
const save = async (who: string, answers: Record<string, unknown>, screenedOn = "2026-01-05") => db.transaction(async (tx) => saveMovementScreen(tx, await viewerFor(ctx, who), { athleteId: ctx.athletes.maya, screenedOn, answers }));

describe("movement screen", () => {
  it("adds up to 21, counts the lower side, and pain on a check makes the test 0", () => {
    const full = Object.fromEntries(SCREEN_TESTS.map((t) => [t.key, t.sides ? { left: 3, right: 3 } : { score: 3 }]));
    expect(scoreScreen(full)).toMatchObject({ total: 21, pain: [], uneven: [], low: [] });
    const s = scoreScreen({ ...full, hurdle_step: { left: 1, right: 3 }, shoulder_mobility: { left: 3, right: 3, clearingPain: true } });
    expect(s).toMatchObject({ total: 16, pain: ["Shoulder mobility"], uneven: ["Hurdle step"], low: ["Hurdle step"] });
  });
  it("is saved by the athlete's coach, read by the family, newest first, without findings in the audit log", async () => {
    await save("marcus", all("2"));
    const r = await save("marcus", { ...all("3"), rotary_pain: "on" }, "2026-02-05");
    expect(r.total).toBe(18);
    const seen = await listMovementScreens(db, await viewerFor(ctx, "alex"), ctx.athletes.maya);
    expect(seen.map((x) => x.total)).toEqual([18, 14]);
    const log = await db.select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.action, "science.movement_screen")));
    expect(log).toHaveLength(2);
    expect(JSON.stringify(log)).not.toMatch(/rotary|pain|"total"/i);
    await db.transaction(async (tx) => removeMovementScreen(tx, await viewerFor(ctx, "marcus"), seen[0].id));
    expect(await listMovementScreens(db, await viewerFor(ctx, "marcus"), ctx.athletes.maya)).toHaveLength(1);
  });
  it("refuses gaps, impossible scores, future dates and people without health access", async () => {
    await expect(save("marcus", { ...all("2"), deep_squat: "" })).rejects.toThrow();
    await expect(save("marcus", { ...all("2"), deep_squat: "4" })).rejects.toThrow();
    await expect(save("marcus", all("2"), "2999-01-01")).rejects.toThrow();
    for (const who of ["erin", "alex", "maya"]) await expect(save(who, all("2")), who).rejects.toThrow();
    await expect(listMovementScreens(db, await viewerFor(ctx, "erin"), ctx.athletes.maya)).rejects.toThrow();
    await expect(listMovementScreens(db, await viewerFor(ctx, "sam"), ctx.athletes.maya)).rejects.toThrow();
  });
});
