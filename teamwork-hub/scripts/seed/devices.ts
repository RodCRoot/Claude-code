import { eq } from "drizzle-orm";
import { deviceConnections } from "../../src/db/schema";
import { DEVICE_CONSENT_VERSION, saveDeviceSettings } from "../../src/lib/anywhere/device-common";
import { ingestWorkouts } from "../../src/lib/anywhere/device-ingest";
import { dayCandidates } from "../../src/lib/anywhere/device-workouts";
import { createPairingCode, pairDevice } from "../../src/lib/anywhere/devices";
import { calendarForAthlete } from "../../src/lib/anywhere/season";
import type { Viewer } from "../../src/lib/authz/policy";
import { addDaysYmd, localToUtc } from "../../src/lib/time";
import type { SeedCtx } from "./context";

/**
 * Demo only (opt-in, see HISTORY_SEEDS; runs after calendar-demo): the sample athlete with the
 * sample linked calendars gets one demo watch connection and a few made-up workouts, so the
 * connect page, the activity record and the coach workload board have something to show.
 *
 * Everything is synthetic and flagged demo (the rows follow the demo athlete's flag): no real
 * athlete, no real device, no real identifier. Labels say "sample" or "demo". It goes through the
 * same functions the pages and the phone routes use (consent, pairing code, pair, ingest), so the
 * seeded rows are the rows the app would have written. It opens no network connection.
 *
 * The device token made during pairing is dropped on the spot: only its hash is stored, so
 * nothing can post as this connection. The owner switch is turned on for the demo organization
 * only; the default everywhere else is off.
 */
export async function seedDevicesDemo(ctx: SeedCtx) {
  const { tx, orgId, today, tz } = ctx;
  const athleteId = ctx.athletes.ava;
  if (!athleteId || !ctx.users.chris || !ctx.users.rod) return;
  const owner: Viewer = { userId: ctx.users.rod, orgId, role: "owner", personId: ctx.people.rod ?? null, displayName: "Rod (sample owner)", mfaVerified: true };
  const parent: Viewer = { userId: ctx.users.chris, orgId, role: "guardian", personId: ctx.people.chris_parker ?? null, displayName: "Chris Parker", mfaVerified: true };
  const at = (date: string, time: string) => localToUtc(date, time, tz);
  const D = (n: number) => addDaysYmd(today, n);

  await saveDeviceSettings(tx, owner, { familiesMayConnect: true });

  // Connected twelve days ago by the parent (the sample athlete is under 13).
  const pairedAt = at(D(-12), "19:40");
  const made = await createPairingCode(tx, parent, { athleteId, consent: true, consentVersion: DEVICE_CONSENT_VERSION }, pairedAt);
  const paired = await pairDevice(tx, { code: made.code, deviceLabel: "Sample phone (demo)" }, new Date(pairedAt.getTime() + 90_000));
  if (!paired.ok) {
    console.log(`  devices-demo: skipped (${paired.error}).`);
    return;
  }
  const [conn] = await tx.select().from(deviceConnections).where(eq(deviceConnections.id, paired.connectionId));

  // Timed events of the last nine days that were not cancelled. Empty when the sample calendars were not seeded.
  const past = (await calendarForAthlete(tx, parent, athleteId, D(-9), D(-1))).filter((o) => o.loggable && o.startsAt && o.endsAt && o.checked !== "cancelled" && o.checked !== "did_not_go").reverse();
  const open = past.find((o) => o.checked == null && o.kind !== "school_workout");
  const answered = past.filter((o) => o.checked === "yes");
  const game = answered.find((o) => o.kind === "game");
  const practice = answered.find((o) => o.kind === "practice" || o.kind === "private_training");
  // During an event: started a few minutes late, stopped a few minutes early.
  const during = (o: (typeof past)[number], lateMin: number, earlyMin: number) => {
    const startedAt = new Date(o.startsAt!.getTime() + lateMin * 60_000);
    const endedAt = new Date(o.endsAt!.getTime() - earlyMin * 60_000);
    return { startedAt: startedAt.toISOString(), endedAt: endedAt.toISOString(), durationSeconds: Math.round((endedAt.getTime() - startedAt.getTime()) / 1000) };
  };
  const sourceName = "Sample Watch (demo)";
  const workouts: Record<string, unknown>[] = [];
  if (practice) workouts.push({ externalId: "demo-workout-practice", activityType: "basketball", ...during(practice, 4, 6), avgHeartRate: 138, maxHeartRate: 176, activeEnergyKcal: 402, sourceName });
  if (game) workouts.push({ externalId: "demo-workout-game", activityType: "basketball", ...during(game, 2, 3), avgHeartRate: 151, maxHeartRate: 189, activeEnergyKcal: 455, sourceName });
  if (open && open !== practice && open !== game) workouts.push({ externalId: "demo-workout-recent", activityType: "basketball", ...during(open, 5, 4), avgHeartRate: 141, maxHeartRate: 180, sourceName });

  // One workout nothing else explains: a morning run on the most recent day with nothing on the record.
  const taken = new Set((await dayCandidates(tx, orgId, athleteId, D(-6), D(-1), tz)).map((c) => c.date));
  const freeDay = [1, 2, 3, 4, 5, 6].map((n) => D(-n)).find((d) => !taken.has(d)) ?? D(-1);
  const runStart = at(freeDay, "07:10");
  workouts.push({ externalId: "demo-workout-run", activityType: "running", startedAt: runStart.toISOString(), endedAt: new Date(runStart.getTime() + 32 * 60_000).toISOString(), durationSeconds: 32 * 60, avgHeartRate: 149, maxHeartRate: 171, activeEnergyKcal: 214, distanceMeters: 4100, sourceName });

  const out = await ingestWorkouts(tx, conn, { workouts }, at(D(-1), "21:05"));
  if (!out.ok) throw new Error(`devices-demo: ${out.error}`);
  const refused = out.results.filter((r) => r.status === "rejected");
  if (refused.length) throw new Error(`devices-demo: ${refused.length} sample workouts were refused (${refused.map((r) => r.error).join(", ")})`);
}
