import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { auditEvents, organizations } from "@/db/schema";
import { requestSettings } from "@/lib/member-ops/common";
import { saveRequestSettings } from "@/lib/member-ops/requests";
import { bodyMassFor, setBodyWeight } from "@/lib/training/rel-strength";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";

const db = testDb();
let ctx: Awaited<ReturnType<typeof seedOrg>>;
beforeAll(async () => {
  ctx = await seedOrg();
}, 120_000);
afterAll(closeTestDb);

describe("request deadlines", () => {
  const good = { slaWarnDays: "1", slaBreachDays: "3", unprocessedAfterDays: "6", repeatWindowDays: "45" };
  const save = async (who: string, raw: typeof good) => db.transaction(async (tx) => saveRequestSettings(tx, await viewerFor(ctx, who), raw));
  it("saves for the owner and leaves other settings alone", async () => {
    const [before] = await db.select().from(organizations).where(eq(organizations.id, ctx.orgId));
    await save("rod", good);
    expect((await requestSettings(db, ctx.orgId)).settings).toEqual({ slaWarnDays: 1, slaBreachDays: 3, unprocessedAfterDays: 6, repeatWindowDays: 45 });
    const [after] = await db.select().from(organizations).where(eq(organizations.id, ctx.orgId));
    expect({ ...after.settings, memberRequests: null }).toEqual({ ...before.settings, memberRequests: null });
  });
  it("refuses nonsense and people without the right", async () => {
    await expect(save("rod", { ...good, slaBreachDays: "1" })).rejects.toThrow();
    await expect(save("rod", { ...good, slaWarnDays: "" })).rejects.toThrow();
    await expect(save("rod", { ...good, repeatWindowDays: "1.5" })).rejects.toThrow();
    for (const who of ["erin", "marcus", "alex"]) await expect(save(who, good)).rejects.toThrow();
  });
});

describe("body weight", () => {
  const set = async (who: string, value: number | null, unit: "lb" | "kg" = "lb") => db.transaction(async (tx) => setBodyWeight(tx, await viewerFor(ctx, who), { athleteId: ctx.athletes.maya, value, unit }));
  it("is written by the athlete's coach, converted, and never put in the audit log", async () => {
    await set("marcus", 143.3);
    expect(await bodyMassFor(db, ctx.orgId, ctx.athletes.maya)).toMatchObject({ kg: 65, source: "recorded" });
    const log = await db.select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.action, "athlete.body_weight")));
    expect(log).toHaveLength(1);
    expect(JSON.stringify(log[0])).not.toMatch(/143\.3|65\.0/);
    await set("marcus", null);
    expect(await bodyMassFor(db, ctx.orgId, ctx.athletes.maya)).toBeNull();
  });
  it("is closed to operations, families and coaches of other athletes, and rejects impossible numbers", async () => {
    for (const who of ["erin", "alex", "maya"]) await expect(set(who, 140)).rejects.toThrow();
    for (const bad of [0, -5, 12, 900, Number.NaN]) await expect(set("rod", bad)).rejects.toThrow();
  });
});
