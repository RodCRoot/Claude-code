import type { MovementScreenAnswers } from "@/db/schema";

/**
 * Seven-test movement screen (movement_screen_v1): each test 0 to 3, 21 at most.
 *  3 clean, 2 done with a compensation, 1 cannot do it, 0 pain.
 * Tests done on both sides count the lower side. Pain on a clearing check makes that test 0.
 * It is a starting point for a coach. The research does not support reading the total as a prediction of
 * injury, so nothing here says "at risk": the notes point at pain and left-right differences instead.
 */
export type ScreenTest = { key: string; label: string; sides: boolean; clearing?: string };
export const SCREEN_TESTS: readonly ScreenTest[] = [
  { key: "deep_squat", label: "Deep squat", sides: false },
  { key: "hurdle_step", label: "Hurdle step", sides: true },
  { key: "inline_lunge", label: "In-line lunge", sides: true },
  { key: "shoulder_mobility", label: "Shoulder mobility", sides: true, clearing: "Pain on the shoulder check" },
  { key: "leg_raise", label: "Active straight-leg raise", sides: true },
  { key: "push_up", label: "Trunk stability push-up", sides: false, clearing: "Pain on the press-up check" },
  { key: "rotary", label: "Rotary stability", sides: true, clearing: "Pain on the rock-back check" },
];
export const SCREEN_MAX = SCREEN_TESTS.length * 3;

export type ScreenScore = { total: number; perTest: { key: string; label: string; score: number; left?: number; right?: number }[]; pain: string[]; uneven: string[]; low: string[] };

export function scoreScreen(a: MovementScreenAnswers): ScreenScore {
  const perTest = SCREEN_TESTS.map((t) => {
    const x = a[t.key] ?? {};
    const raw = t.sides ? Math.min(x.left ?? 0, x.right ?? 0) : (x.score ?? 0);
    return { key: t.key, label: t.label, score: x.clearingPain ? 0 : raw, ...(t.sides ? { left: x.left ?? 0, right: x.right ?? 0 } : {}) };
  });
  return {
    total: perTest.reduce((s, t) => s + t.score, 0),
    perTest,
    pain: perTest.filter((t) => t.score === 0).map((t) => t.label),
    uneven: perTest.filter((t) => t.left !== undefined && t.left !== t.right).map((t) => t.label),
    low: perTest.filter((t) => t.score === 1).map((t) => t.label),
  };
}
