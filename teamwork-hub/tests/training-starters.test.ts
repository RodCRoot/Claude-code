import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { exercises } from "@/db/schema";
import { addStarterExercises, createExercise, EXERCISE_CATEGORIES, MOVEMENT_PATTERNS } from "@/lib/training/exercises";
import { STARTER_EXERCISES } from "@/lib/training/starter-exercises";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";

const db = testDb();
let ctx: Awaited<ReturnType<typeof seedOrg>>;
beforeAll(async () => {
  ctx = await seedOrg(undefined, { modules: [] });
});
afterAll(closeTestDb);

describe("starter exercise library", () => {
  it("is well formed: unique names, known categories and patterns, links that exist", () => {
    const names = new Set(STARTER_EXERCISES.map((e) => e.name.toLowerCase()));
    expect(names.size).toBe(STARTER_EXERCISES.length);
    for (const e of STARTER_EXERCISES) {
      expect(EXERCISE_CATEGORIES, e.name).toContain(e.category);
      if (e.pattern) expect(MOVEMENT_PATTERNS, e.name).toContain(e.pattern);
      for (const ref of [...(e.subs ?? []), ...(e.maxFrom ? [e.maxFrom] : [])]) expect(names, `${e.name} -> ${ref}`).toContain(ref.toLowerCase());
    }
  });

  it("adds what is missing, keeps the gym's own version, and links maxes", async () => {
    const alex = await viewerFor(ctx, "alex");
    const rod = await viewerFor(ctx, "rod");
    await expect(db.transaction((tx) => addStarterExercises(tx, alex))).rejects.toThrow();
    await db.transaction((tx) => createExercise(tx, rod, { name: "back squat", category: "Lower body", trackingType: "weight_reps", defaultUnit: "lb", equipment: [], isUnilateral: false, substitutionIds: [], coachingNotes: "Ours", active: true }));
    const want = STARTER_EXERCISES.length - 1; // all but the squat the gym already has
    expect(await db.transaction((tx) => addStarterExercises(tx, rod))).toBe(want);
    expect(await db.transaction((tx) => addStarterExercises(tx, rod))).toBe(0);
    const all = await db.select().from(exercises).where(eq(exercises.orgId, ctx.orgId));
    const squat = all.filter((e) => e.name.toLowerCase() === "back squat");
    expect(squat).toHaveLength(1);
    expect(all.find((e) => e.name === "Box Squat")!.maxSourceExerciseId).toBe(squat[0].id);
  });
});
