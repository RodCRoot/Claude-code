import type { SeedCtx } from "./context";
import { seedScheduling } from "./scheduling";
import { seedTraining } from "./training";
import { seedBilling } from "./billing";
import { seedScience } from "./science";

/**
 * Module seed registry, run in order after the core identity seed.
 * Each module owns its own file; add one line here per module.
 */
export const moduleSeeds: [string, (ctx: SeedCtx) => Promise<void>][] = [
  ["scheduling", seedScheduling],
  ["billing", seedBilling],
  ["locations", (ctx) => import("./locations").then((m) => m.seedLocations(ctx))], // after scheduling + billing
  ["documents", (ctx) => import("./documents").then((m) => m.seedDocuments(ctx))],
  ["training", seedTraining],
  ["vbt", (ctx) => import("./vbt").then((m) => m.seedVbt(ctx))], // after training (exercise library); synthetic bar speeds
  ["crm", (ctx) => import("./crm").then((m) => m.seedCrm(ctx))],
  ["custom-fields", (ctx) => import("./custom-fields").then((m) => m.seedCustomFields(ctx))],
  ["payroll", (ctx) => import("./payroll").then((m) => m.seedPayroll(ctx))],
  ["member-requests", (ctx) => import("./member-requests").then((m) => m.seedMemberRequests(ctx))],
  ["retention", (ctx) => import("./retention").then((m) => m.seedRetention(ctx))], // after scheduling + billing + documents
  ["growth", (ctx) => import("./growth").then((m) => m.seedGrowth(ctx))], // after billing, crm and scheduling
  ["events", (ctx) => import("./events").then((m) => m.seedEvents(ctx))], // after scheduling + billing; sample camps and clinics
  ["scoreboard", (ctx) => import("./scoreboard").then((m) => m.seedScoreboard(ctx))], // OPT-IN (see HISTORY_SEEDS): months of synthetic history for the owner scoreboard
  ["science", seedScience], // keep after any training seed (uses its set_logs if present)
  ["anywhere", (ctx) => import("./anywhere").then((m) => m.seedAnywhere(ctx))], // after training + science (reuses the exercise library, adds load rows)
  ["calendar-demo", (ctx) => import("./calendar").then((m) => m.seedCalendarDemo(ctx))], // OPT-IN (see HISTORY_SEEDS): one athlete with three linked sample calendars and a few finished after-activity checks; after scheduling (sessions to recommend) and anywhere
  ["devices-demo", (ctx) => import("./devices").then((m) => m.seedDevicesDemo(ctx))], // OPT-IN (see HISTORY_SEEDS): a demo watch connection and a few made-up workouts for the calendar-demo athlete; after calendar-demo (its events are what the workouts match)
  ["checkins", (ctx) => import("./checkins").then((m) => m.seedCheckins(ctx))], // OPT-IN (see HISTORY_SEEDS): weeks of synthetic session check-ins; before engagement so their XP is derived
  ["engagement", (ctx) => import("./engagement").then((m) => m.seedEngagement(ctx))], // last: derives XP/badges from every other module
  ["showcase", (ctx) => import("./showcase").then((m) => m.seedShowcase(ctx))], // after engagement: recaps read badges and goals
  ["community", (ctx) => import("./community").then((m) => m.seedCommunity(ctx))], // after engagement (XP ledger, badges) and showcase (adds PRs it must not see)
  ["wins", (ctx) => import("./wins").then((m) => m.seedWins(ctx))], // after community (display names) and anywhere (My Season)
  ["newswatch", (ctx) => import("./newswatch").then((m) => m.seedNewsWatch(ctx))], // OPT-IN (see HISTORY_SEEDS): after wins and community; adds an approved "In the news" win and alumni
  ["journey", (ctx) => import("./journey").then((m) => m.seedJourney(ctx))], // last: runs the real generator for its own synthetic members (after documents, community)
  ["signup", (ctx) => import("./signup").then((m) => m.seedSignup(ctx))], // sample membership agreement template only
  ["signup-demo", (ctx) => import("./signup").then((m) => m.seedSignupDemoFlow(ctx))], // OPT-IN (see HISTORY_SEEDS): one open sign-up at the first step, for the demo and the a11y sweep
  ["voice-demo", (ctx) => import("./voice").then((m) => m.seedVoiceDemo(ctx))], // OPT-IN (see HISTORY_SEEDS): a few sample calls for the Calls list; after crm
];

/**
 * Seeds that add a large synthetic history, or (newswatch) rows that would change other modules'
 * feeds and counts. They run for the demo database (`pnpm db:fresh`) and
 * when a test names them in `modules`, but NOT in the default test seed, so other modules'
 * fixtures and counts stay as they were.
 */
export const HISTORY_SEEDS = ["scoreboard", "calendar-demo", "devices-demo", "checkins", "newswatch", "signup-demo", "voice-demo"];
