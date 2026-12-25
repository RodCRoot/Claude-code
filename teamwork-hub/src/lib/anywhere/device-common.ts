import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Tx } from "@/db";
import { DEVICE_ACTIVITY_TYPES, organizations, type DeviceActivityType, type DeviceProvider } from "@/db/schema";
import { assertCan, type Viewer } from "@/lib/authz/policy";
import { audit } from "@/lib/audit";
import { DEFAULT_TZ } from "@/lib/time";
import { actorOf } from "./common";

/**
 * Watches and trackers: shared names, limits and settings.
 *
 * Scope is workouts only: one summary per workout (type, start, end, duration, average and peak
 * heart rate, active calories, distance, the device or app name). Sleep, resting heart rate, HRV,
 * heart rate series, routes and body measurements are not accepted and not stored.
 *
 * Every number below is a constant recorded in DECISIONS.md ("Watches and trackers: the
 * receiving end"). None of them is a business policy an owner would set per gym, except the one
 * switch `familiesMayConnect`, which is owner-editable and off until an owner turns it on.
 */

/** Providers a family can pair today. The others are listed in the schema so nothing has to change later. */
export const PAIRABLE_DEVICE_PROVIDERS: readonly DeviceProvider[] = ["apple_health"];

export const DEVICE_PROVIDER_LABEL: Record<DeviceProvider, string> = {
  apple_health: "Apple Watch",
  fitbit: "Fitbit",
  garmin: "Garmin",
  google_health: "Google Health",
  samsung_health: "Samsung Health",
};

export const DEVICE_ACTIVITY_LABEL: Record<DeviceActivityType, string> = {
  running: "Running",
  walking: "Walking",
  hiking: "Hiking",
  cycling: "Cycling",
  swimming: "Swimming",
  rowing: "Rowing",
  strength_training: "Strength training",
  core_training: "Core training",
  hiit: "Interval training",
  cross_training: "Cross training",
  flexibility: "Stretching and mobility",
  jump_rope: "Jump rope",
  stair_climbing: "Stair climbing",
  elliptical: "Elliptical",
  basketball: "Basketball",
  soccer: "Soccer",
  football: "Football",
  baseball: "Baseball",
  softball: "Softball",
  volleyball: "Volleyball",
  tennis: "Tennis",
  pickleball: "Pickleball",
  lacrosse: "Lacrosse",
  hockey: "Hockey",
  track_and_field: "Track and field",
  wrestling: "Wrestling",
  martial_arts: "Martial arts",
  gymnastics: "Gymnastics",
  golf: "Golf",
  dance: "Dance",
  other: "Workout",
};

/**
 * Other names the phone may send for the same thing (Apple's workout type names, lower-cased with
 * everything but letters and digits removed). Anything not found here or in the fixed list is
 * stored as "other" with the original text kept.
 */
const ACTIVITY_ALIASES: Record<string, DeviceActivityType> = {
  run: "running",
  walk: "walking",
  hike: "hiking",
  biking: "cycling",
  bike: "cycling",
  handcycling: "cycling",
  swim: "swimming",
  swimbikerun: "cross_training",
  row: "rowing",
  paddlesports: "rowing",
  traditionalstrengthtraining: "strength_training",
  functionalstrengthtraining: "strength_training",
  strength: "strength_training",
  weightlifting: "strength_training",
  core: "core_training",
  highintensityintervaltraining: "hiit",
  intervaltraining: "hiit",
  mixedcardio: "cross_training",
  crossfit: "cross_training",
  mixedmetaboliccardiotraining: "cross_training",
  yoga: "flexibility",
  pilates: "flexibility",
  stretching: "flexibility",
  mobility: "flexibility",
  preparationandrecovery: "flexibility",
  cooldown: "flexibility",
  stairs: "stair_climbing",
  stepping: "stair_climbing",
  stepclimbing: "stair_climbing",
  americanfootball: "football",
  flagfootball: "football",
  icehockey: "hockey",
  fieldhockey: "hockey",
  boxing: "martial_arts",
  kickboxing: "martial_arts",
  taichi: "martial_arts",
  cardiodance: "dance",
  socialdance: "dance",
  dancing: "dance",
  track: "track_and_field",
};

export const DEVICE_ACTIVITY_RAW_MAX = 60;

/** Map what the phone sent to the fixed list. Pure. */
export function mapActivityType(sent: string): { type: DeviceActivityType; raw: string | null } {
  const text = sent.trim();
  const key = text.toLowerCase().replace(/[^a-z0-9]/g, "");
  const direct = (DEVICE_ACTIVITY_TYPES as readonly string[]).find((t) => t.replace(/_/g, "") === key);
  if (direct === "other") return { type: "other", raw: null };
  if (direct) return { type: direct as DeviceActivityType, raw: null };
  const alias = ACTIVITY_ALIASES[key];
  if (alias) return { type: alias, raw: null };
  return { type: "other", raw: text.slice(0, DEVICE_ACTIVITY_RAW_MAX) || null };
}

/** `activity_sessions.source` of the one load row written when a person rates a workout that stands alone. */
export const DEVICE_LOAD_SOURCE = "device";

// ---------------------------------------------------------------------------
// Limits (constants; see DECISIONS.md)
// ---------------------------------------------------------------------------

export const PAIRING_CODE_TTL_MINUTES = 10;
/** Codes one athlete's family can make in an hour. */
export const PAIRING_CODES_PER_HOUR = 6;
/** Phones connected to one athlete at the same time. */
export const MAX_CONNECTIONS_PER_ATHLETE = 3;
export const DEVICE_LABEL_MAX = 60;
/** Workouts in one request, and deletions in one request. */
export const INGEST_MAX_ITEMS = 100;
export const INGEST_MAX_BODY_BYTES = 256 * 1024;
/** A workout older than this is not accepted. */
export const INGEST_MAX_AGE_DAYS = 90;
/** A start or end more than this far ahead of the Hub's clock is refused (phone clocks drift). */
export const INGEST_FUTURE_TOLERANCE_MINUTES = 5;
export const WORKOUT_MAX_SECONDS = 24 * 3600;
/** The active time may not be longer than the time between start and end, plus this allowance for rounding. */
export const DURATION_SLACK_SECONDS = 60;
export const HEART_RATE_MIN = 25;
export const HEART_RATE_MAX = 250;
export const ACTIVE_ENERGY_MAX_KCAL = 20_000;
export const DISTANCE_MAX_METERS = 1_000_000;
/** A person can attach, detach or rate a watch entry this many days back (the same limit as the after-activity check). */
export const DEVICE_DECISION_MAX_DAYS_BACK = 30;

// ---------------------------------------------------------------------------
// Consent wording (SAMPLE TEXT: the owner supplies the real wording)
// ---------------------------------------------------------------------------

/** Stored on every pairing code and connection. Change it whenever the wording below changes. */
export const DEVICE_CONSENT_VERSION = "sample-2026-12-15";
/** True until the owner's own wording replaces the text below. Shown on the page and in the go-live list. */
export const DEVICE_CONSENT_IS_SAMPLE = true;
export const DEVICE_CONSENT_POINTS: readonly string[] = [
  "The Teamwork app on your phone will send a summary of each workout your watch records: the type of workout, when it started and ended, how long it lasted, average and highest heart rate, active calories, distance, and the name of the watch or app that recorded it.",
  "It does not send sleep, resting heart rate, heart rate variability, a heart rate chart, a map or route, or body measurements.",
  "Your coaches at this gym, and the adults linked to this athlete's account, can see the type, time, length and distance of each workout. Heart rate and calories are shown only to people who may see health information for this athlete.",
  "Nothing is sent to anyone outside this gym, and the workouts are not used to give medical advice.",
  "You can disconnect at any time on this page. Disconnecting stops new workouts at once. You can also disconnect and delete every workout the watch sent.",
];

/** The iPhone app that sends the workouts has not been built. Shown wherever a family could expect it. */
export const DEVICE_APP_AVAILABLE = false;
export const DEVICE_APP_NOT_AVAILABLE_TEXT = "The Teamwork iPhone app is not in the App Store yet. The gym will say when families can get it. If the gym has given you the test version, a code made here works with it.";

// ---------------------------------------------------------------------------
// Owner switch (organizations.settings.anywhereDevices)
// ---------------------------------------------------------------------------

export type DeviceSettings = {
  /** "Families may connect watches and trackers". Off until an owner or admin turns it on. */
  familiesMayConnect: boolean;
};
export const DEFAULT_DEVICE_SETTINGS: DeviceSettings = { familiesMayConnect: false };

export function deviceSettingsOf(settings: Record<string, unknown> | null | undefined): DeviceSettings {
  const raw = (settings?.anywhereDevices ?? {}) as Partial<DeviceSettings>;
  return { familiesMayConnect: raw.familiesMayConnect === true };
}

export async function orgDeviceSettings(tx: Tx, orgId: string): Promise<{ settings: DeviceSettings; tz: string; orgName: string }> {
  const [o] = await tx.select({ settings: organizations.settings, tz: organizations.timezone, name: organizations.name }).from(organizations).where(eq(organizations.id, orgId));
  return { settings: deviceSettingsOf(o?.settings), tz: o?.tz || DEFAULT_TZ, orgName: o?.name ?? "" };
}

/**
 * Owner or admin: turn the switch on or off. Turning it off makes no pairing codes, refuses
 * pairing and pauses every sync; it disconnects nobody and deletes nothing, so turning it back on
 * resumes where it stopped.
 */
export async function saveDeviceSettings(tx: Tx, v: Viewer, raw: { familiesMayConnect: boolean }): Promise<DeviceSettings> {
  assertCan(v, "settings.manage");
  const after: DeviceSettings = { familiesMayConnect: raw.familiesMayConnect === true };
  const [org] = await tx.select().from(organizations).where(eq(organizations.id, v.orgId)).for("update");
  const before = deviceSettingsOf(org.settings);
  await tx.update(organizations).set({ settings: { ...org.settings, anywhereDevices: after } }).where(eq(organizations.id, v.orgId));
  await audit(tx, actorOf(v), "org.anywhere_devices_settings_update", "organization", v.orgId, {
    summary: `Families may connect watches and trackers: turned ${after.familiesMayConnect ? "on" : "off"}`,
    before,
    after,
  });
  return after;
}

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

export const sha256Hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** Whole minutes of a workout: never 0 for a workout that exists. */
export const workoutMinutes = (durationSeconds: number) => Math.max(1, Math.round(durationSeconds / 60));

/** "3.2 km" style text is left to the page; this keeps one rounding rule. Null stays null. */
export const kilometers = (meters: number | null) => (meters == null ? null : Math.round(meters / 10) / 100);
