import { FATIGUE, HURT, RPE, SORENESS, type ScaleOption } from "@/lib/checkins/questions";

/**
 * After-activity check question set: every word an athlete or parent reads, in one place.
 * Pure module (safe to import from client components).
 *
 * AFTER_CHECK_VERSION changes whenever any wording or scale below changes; each stored check
 * keeps the version it was answered with. Effort, hurt, soreness and tiredness reuse the scales
 * and wording of the session check-ins (src/lib/checkins/questions.ts) so the numbers mean the
 * same thing everywhere. Written for a 10 year old and an adult alike, with no medical claim and
 * no em dashes.
 */
export const AFTER_CHECK_VERSION = 1;

export const AFTER_CHECK = {
  title: "After-activity check",
  intro: "Two minutes. Skip anything you do not want to answer.",
  participated: {
    question: "Did you take part?",
    options: [
      { value: "yes", label: "Yes" },
      { value: "cancelled", label: "It was cancelled" },
      { value: "did_not_go", label: "I did not go" },
    ] as const,
  },
  minutes: { question: "About how long was it?", hint: "In minutes. A guess is fine." },
  effort: { question: "How hard was it?", hint: "0 is rest, 10 is the hardest you could go.", options: RPE.options },
  wentWell: { question: "What went well?" },
  improve: { question: "What do you want to get better at?" },
  played: {
    question: "How do you feel you played?",
    options: [
      { value: 1, label: "Not my day" },
      { value: 2, label: "Below my best" },
      { value: 3, label: "OK" },
      { value: 4, label: "Good" },
      { value: 5, label: "One of my best" },
    ] satisfies ScaleOption[],
  },
  hurt: { question: HURT.postQuestion },
  soreness: { question: SORENESS.postQuestion },
  fatigue: { question: FATIGUE.question, options: FATIGUE.options },
  coachNote: { question: "Anything your coach should know?", max: 300 },
  absentNote: "Thanks for telling us. Nothing is added to your training load for this one.",
  loggedByParent: "Logged by a parent",
} as const;

export const PARTICIPATED_LABEL: Record<"yes" | "cancelled" | "did_not_go", string> = { yes: "Took part", cancelled: "Cancelled", did_not_go: "Did not go" };
export const playedWord = (v: number) => AFTER_CHECK.played.options.find((o) => o.value === v)?.label ?? "";
