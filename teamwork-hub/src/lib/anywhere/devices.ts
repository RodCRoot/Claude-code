import { randomBytes, randomInt } from "node:crypto";
import { and, desc, eq, gte, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "@/db";
import { activitySessions, athletes, deviceConnections, devicePairingCodes, deviceWorkouts, people, users, type DeviceProvider } from "@/db/schema";
import { athleteCapabilities, AuthzError, isAdmin, isStaff, type Capability, type Viewer } from "@/lib/authz/policy";
import { audit } from "@/lib/audit";
import { UserError } from "@/lib/actions";
import { localYmd } from "@/lib/time";
import { actorOf, ageOn, UNDER_13_AGE } from "./common";
import {
  DEVICE_CONSENT_VERSION,
  DEVICE_LABEL_MAX,
  DEVICE_PROVIDER_LABEL,
  MAX_CONNECTIONS_PER_ATHLETE,
  PAIRABLE_DEVICE_PROVIDERS,
  PAIRING_CODES_PER_HOUR,
  PAIRING_CODE_TTL_MINUTES,
  orgDeviceSettings,
  sha256Hex,
} from "./device-common";

/**
 * Connecting and disconnecting a watch or tracker.
 *
 * Who may connect (and so give consent):
 * - an athlete aged 13 or older, for themself;
 * - a guardian, for an athlete under 18, when their link carries training access, booking access
 *   and form signing (the three flags the Hub already uses for "may see the training record",
 *   "may act on the child's activity" and "may give consent"). Health access is not required: a
 *   guardian without it can connect and will not be shown heart rate or calories;
 * - for an athlete under 13, or with no birthday on file, ONLY a guardian (an unknown age always
 *   takes the more restrictive reading, as everywhere else in this module);
 * - staff never connect a device for someone. An owner or admin can disconnect one.
 *
 * Every rule reads `athleteCapabilities` in policy.ts; nothing is granted here that it does not grant.
 *
 * Secrets: the pairing code and the device token are each shown once and never stored. Only a
 * SHA-256 is kept. Neither is ever written to a log or an audit line.
 */

export const ADULT_AGE = 18;

export type DeviceAccess = {
  athleteId: string;
  firstName: string;
  caps: Set<Capability>;
  /** See the connections and the workouts' type, times, minutes and distance (training.read). */
  canSee: boolean;
  /** See heart rate and calories (health.read). */
  canSeeHealth: boolean;
  /** Give consent and make a pairing code. */
  canConnect: boolean;
  connectAs: "athlete" | "guardian" | null;
  /** Plain words for why this viewer cannot connect, when they cannot. */
  cannotConnectWhy: string | null;
  /** Stop a connection (data kept). */
  canDisconnect: boolean;
  /** Disconnect everything and delete the watch data. */
  canDeleteData: boolean;
  manageAs: "family" | "staff";
};

/** What this viewer may do about devices for one athlete. Null when the athlete is not in the viewer's organization. */
export async function deviceAccess(tx: Tx, v: Viewer, athleteId: string, today: string): Promise<DeviceAccess | null> {
  const [who] = await tx
    .select({ first: people.firstName, preferred: people.preferredName, dob: people.dateOfBirth })
    .from(athletes)
    .innerJoin(people, eq(people.id, athletes.personId))
    .where(and(eq(athletes.id, athleteId), eq(athletes.orgId, v.orgId)));
  if (!who) return null;
  const caps = await athleteCapabilities(tx, v, athleteId, { today });
  const age = ageOn(who.dob, today);
  const firstName = who.preferred ?? who.first;
  const isSelf = v.role === "athlete" && caps.has("training.log");
  const isGuardian = v.role === "guardian" && caps.has("profile.read");
  const guardianFlags = isGuardian && caps.has("training.read") && caps.has("booking.create") && caps.has("forms.sign");
  let connectAs: DeviceAccess["connectAs"] = null;
  let why: string | null = null;
  if (isStaff(v)) why = "Staff cannot connect a watch for someone. The athlete or a parent or guardian does it from their own account.";
  else if (isSelf) {
    if (age === null) why = "There is no birthday on file for you, so a parent or guardian has to connect the watch. Ask the front desk to add your birthday.";
    else if (age < UNDER_13_AGE) why = "A parent or guardian connects a watch for an athlete under 13.";
    else connectAs = "athlete";
  } else if (isGuardian) {
    if (age !== null && age >= ADULT_AGE) why = `${firstName} is an adult and connects a watch from their own account.`;
    else if (!guardianFlags) why = "Connecting a watch needs training access, booking access and form signing on this athlete. Ask the front desk if that should change.";
    else connectAs = "guardian";
  } else why = "You do not have access to this athlete.";
  const admin = isAdmin(v) && caps.has("training.read");
  return {
    athleteId,
    firstName,
    caps,
    canSee: caps.has("training.read"),
    canSeeHealth: caps.has("health.read"),
    canConnect: connectAs !== null,
    connectAs,
    cannotConnectWhy: why,
    // Stopping a connection is always safe, so the athlete may do it at any age.
    canDisconnect: connectAs !== null || isSelf || admin,
    canDeleteData: connectAs !== null || admin,
    manageAs: admin ? "staff" : "family",
  };
}

// ---------------------------------------------------------------------------
// Pairing codes
// ---------------------------------------------------------------------------

/** No I, L, O, U, 0 or 1: nothing that reads as another character when typed from a screen. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
export const PAIRING_CODE_LENGTH = 8;

/** Upper case, letters and digits only: "abcd-efgh" and "ABCD EFGH" are the same code. */
export const normalizePairingCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");
export const hashPairingCode = (code: string) => sha256Hex(`teamwork-hub:pair:v1:${normalizePairingCode(code)}`);
export const hashDeviceToken = (token: string) => sha256Hex(token);
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

function newPairingCode(): string {
  let s = "";
  for (let i = 0; i < PAIRING_CODE_LENGTH; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** The link the phone app opens: the code and where the Hub lives. Nothing else. */
export function pairingLink(code: string, hubUrl: string): string {
  let origin = hubUrl;
  try {
    origin = new URL(hubUrl).origin;
  } catch {
    // Not a URL: pass it through encoded; the app will refuse it.
  }
  return `teamworkhub://pair?code=${encodeURIComponent(code)}&hub=${encodeURIComponent(origin)}`;
}

async function lockAthlete(tx: Tx, orgId: string, athleteId: string) {
  const [a] = await tx.select({ id: athletes.id, isDemo: athletes.isDemo }).from(athletes).where(and(eq(athletes.id, athleteId), eq(athletes.orgId, orgId))).for("update");
  if (!a) throw new AuthzError();
  return a;
}

const activeConnections = (tx: Tx, orgId: string, athleteId: string) =>
  tx.select({ id: deviceConnections.id }).from(deviceConnections).where(and(eq(deviceConnections.orgId, orgId), eq(deviceConnections.athleteId, athleteId), isNull(deviceConnections.revokedAt)));

export const pairingCodeInput = z.object({
  athleteId: z.string().uuid(),
  /** The box next to the consent wording. */
  consent: z.preprocess((x) => x === true || x === "on" || x === "true", z.boolean()),
  /** The version of the wording the page showed. */
  consentVersion: z.string().trim().min(1).max(40),
});

export type NewPairingCode = { code: string; expiresAt: Date; provider: DeviceProvider };

/**
 * Record consent and make a one-time pairing code: eight characters, good for ten minutes, used
 * once, stored hashed. Making a new code ends any earlier unused code for the same athlete.
 */
export async function createPairingCode(tx: Tx, v: Viewer, raw: unknown, now = new Date()): Promise<NewPairingCode> {
  const input = pairingCodeInput.parse(raw);
  const { settings, tz } = await orgDeviceSettings(tx, v.orgId);
  const today = localYmd(now, tz);
  const access = await deviceAccess(tx, v, input.athleteId, today);
  if (!access) throw new AuthzError();
  if (!access.canConnect || !access.connectAs) throw new AuthzError(access.cannotConnectWhy ?? undefined);
  if (!settings.familiesMayConnect) throw new UserError("Connecting watches and trackers is not turned on at this gym yet.");
  if (!input.consent) throw new UserError("Tick the box to agree before connecting.", { consent: "Tick the box to agree" });
  if (input.consentVersion !== DEVICE_CONSENT_VERSION) throw new UserError("The wording on this page has changed. Reload the page, read it again and try once more.");
  const provider = PAIRABLE_DEVICE_PROVIDERS[0];
  const athlete = await lockAthlete(tx, v.orgId, input.athleteId);
  if ((await activeConnections(tx, v.orgId, input.athleteId)).length >= MAX_CONNECTIONS_PER_ATHLETE) {
    throw new UserError(`${access.firstName} already has ${MAX_CONNECTIONS_PER_ATHLETE} phones connected. Disconnect one first.`);
  }
  const recent = await tx
    .select({ id: devicePairingCodes.id, createdAt: devicePairingCodes.createdAt, usedAt: devicePairingCodes.usedAt, expiresAt: devicePairingCodes.expiresAt })
    .from(devicePairingCodes)
    .where(and(eq(devicePairingCodes.orgId, v.orgId), eq(devicePairingCodes.athleteId, input.athleteId), gte(devicePairingCodes.createdAt, new Date(now.getTime() - 3_600_000))));
  if (recent.length >= PAIRING_CODES_PER_HOUR) throw new UserError("Too many codes were made in the last hour. Wait a little and try again.");
  // One live code per athlete: an earlier unused code stops working now.
  for (const r of recent) {
    if (r.usedAt || r.expiresAt <= now) continue;
    await tx.update(devicePairingCodes).set({ expiresAt: new Date(Math.max(now.getTime(), r.createdAt.getTime() + 1)) }).where(eq(devicePairingCodes.id, r.id));
  }
  const code = newPairingCode();
  const expiresAt = new Date(now.getTime() + PAIRING_CODE_TTL_MINUTES * 60_000);
  await tx.insert(devicePairingCodes).values({
    orgId: v.orgId,
    athleteId: input.athleteId,
    provider,
    codeHash: hashPairingCode(code),
    createdBy: v.userId,
    consentAs: access.connectAs,
    consentVersion: DEVICE_CONSENT_VERSION,
    consentAt: now,
    expiresAt,
    createdAt: now,
  });
  // The audit line records the consent, never the code.
  await audit(tx, actorOf(v), "anywhere.device.consent", "athlete", input.athleteId, {
    summary: `Agreed to connect ${DEVICE_PROVIDER_LABEL[provider]} for ${access.firstName} (${access.connectAs === "guardian" ? "as parent or guardian" : "as the athlete"}; wording ${DEVICE_CONSENT_VERSION}). A pairing code was made.${athlete.isDemo ? " Demo athlete." : ""}`,
  });
  return { code, expiresAt, provider };
}

// ---------------------------------------------------------------------------
// The phone's side: pair, authenticate, unpair
// ---------------------------------------------------------------------------

export type DeviceConnection = typeof deviceConnections.$inferSelect;

export const pairInput = z.object({
  code: z.string().min(1).max(40),
  deviceLabel: z
    .string()
    .transform((s) => s.replace(/[\u0000-\u001f\u007f]/g, " ").trim())
    .pipe(z.string().min(1).max(DEVICE_LABEL_MAX)),
});

export type PairResult =
  | { ok: true; token: string; connectionId: string; athleteFirstName: string; organizationName: string; provider: DeviceProvider }
  /** `invalid_code` covers unknown, expired and already used: the answer never says which. */
  | { ok: false; error: "invalid_code" | "not_enabled" | "too_many_devices" };

/**
 * Trade a pairing code for a device token. The token (32 random bytes, base64url) is returned
 * once; only its SHA-256 is stored. The code is single use: it is marked used in the same
 * transaction that creates the connection, under a row lock.
 */
export async function pairDevice(tx: Tx, raw: z.infer<typeof pairInput>, now = new Date()): Promise<PairResult> {
  const normalized = normalizePairingCode(raw.code);
  if (normalized.length !== PAIRING_CODE_LENGTH) return { ok: false, error: "invalid_code" };
  const [code] = await tx.select().from(devicePairingCodes).where(eq(devicePairingCodes.codeHash, hashPairingCode(normalized))).for("update");
  if (!code || code.usedAt || code.expiresAt <= now) return { ok: false, error: "invalid_code" };
  const { settings, orgName } = await orgDeviceSettings(tx, code.orgId);
  if (!settings.familiesMayConnect) return { ok: false, error: "not_enabled" };
  const athlete = await lockAthlete(tx, code.orgId, code.athleteId);
  if ((await activeConnections(tx, code.orgId, code.athleteId)).length >= MAX_CONNECTIONS_PER_ATHLETE) return { ok: false, error: "too_many_devices" };
  const token = randomBytes(32).toString("base64url");
  const [conn] = await tx
    .insert(deviceConnections)
    .values({
      orgId: code.orgId,
      athleteId: code.athleteId,
      provider: code.provider,
      deviceLabel: raw.deviceLabel,
      tokenHash: hashDeviceToken(token),
      consentBy: code.createdBy,
      consentAs: code.consentAs,
      consentVersion: code.consentVersion,
      consentAt: code.consentAt,
      pairedAt: now,
      lastSeenAt: now,
      isDemo: athlete.isDemo,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: deviceConnections.id });
  await tx.update(devicePairingCodes).set({ usedAt: now, connectionId: conn.id }).where(eq(devicePairingCodes.id, code.id));
  const [who] = await tx.select({ first: people.firstName, preferred: people.preferredName }).from(athletes).innerJoin(people, eq(people.id, athletes.personId)).where(eq(athletes.id, code.athleteId));
  await audit(tx, { orgId: code.orgId, actorUserId: null, actorRole: "device" }, "anywhere.device.pair", "device_connection", conn.id, {
    summary: `${DEVICE_PROVIDER_LABEL[code.provider]} connected with a pairing code (consent given ${code.consentAs === "guardian" ? "by a parent or guardian" : "by the athlete"}, wording ${code.consentVersion})`,
  });
  return { ok: true, token, connectionId: conn.id, athleteFirstName: who?.preferred ?? who?.first ?? "", organizationName: orgName, provider: code.provider };
}

/** How often `last_seen_at` is written for a busy phone. */
const LAST_SEEN_EVERY_MS = 60_000;

/**
 * The connection behind a bearer token, or null when the token is unknown or revoked (a revoked
 * connection has no hash left to match). Never throws for a malformed token.
 */
export async function authenticateDevice(tx: Tx, token: string | null | undefined, now = new Date()): Promise<DeviceConnection | null> {
  if (!token || !TOKEN_SHAPE.test(token)) return null;
  const [conn] = await tx.select().from(deviceConnections).where(and(eq(deviceConnections.tokenHash, hashDeviceToken(token)), isNull(deviceConnections.revokedAt)));
  if (!conn) return null;
  if (!conn.lastSeenAt || now.getTime() - conn.lastSeenAt.getTime() >= LAST_SEEN_EVERY_MS) {
    await tx.update(deviceConnections).set({ lastSeenAt: now }).where(eq(deviceConnections.id, conn.id));
  }
  return conn;
}

export type DeviceMe = {
  athleteFirstName: string;
  organizationName: string;
  provider: DeviceProvider;
  deviceLabel: string;
  /** False while the gym has the switch off: workouts are refused until it is back on. */
  syncEnabled: boolean;
  /** When the Hub last accepted a batch from this phone. */
  lastSyncAt: Date | null;
  /** The end time of the newest workout the Hub holds for this athlete from this provider. */
  newestWorkoutEndedAt: Date | null;
  /** When the Hub received that newest workout. */
  newestWorkoutReceivedAt: Date | null;
  serverTime: Date;
};

export async function deviceMe(tx: Tx, conn: DeviceConnection, now = new Date()): Promise<DeviceMe> {
  const { settings, orgName } = await orgDeviceSettings(tx, conn.orgId);
  const [who] = await tx.select({ first: people.firstName, preferred: people.preferredName }).from(athletes).innerJoin(people, eq(people.id, athletes.personId)).where(and(eq(athletes.id, conn.athleteId), eq(athletes.orgId, conn.orgId)));
  const [newest] = await tx
    .select({ endedAt: deviceWorkouts.endedAt, receivedAt: deviceWorkouts.receivedAt })
    .from(deviceWorkouts)
    .where(and(eq(deviceWorkouts.orgId, conn.orgId), eq(deviceWorkouts.athleteId, conn.athleteId), eq(deviceWorkouts.provider, conn.provider)))
    .orderBy(desc(deviceWorkouts.endedAt))
    .limit(1);
  return {
    athleteFirstName: who?.preferred ?? who?.first ?? "",
    organizationName: orgName,
    provider: conn.provider,
    deviceLabel: conn.deviceLabel,
    syncEnabled: settings.familiesMayConnect,
    lastSyncAt: conn.lastSyncAt,
    newestWorkoutEndedAt: newest?.endedAt ?? null,
    newestWorkoutReceivedAt: newest?.receivedAt ?? null,
    serverTime: now,
  };
}

/** The phone ends its own connection. The token stops working in this statement. Data is kept. */
export async function unpairDevice(tx: Tx, conn: DeviceConnection, now = new Date()): Promise<void> {
  const done = await tx
    .update(deviceConnections)
    .set({ revokedAt: now, revokedBy: null, revokedVia: "app", tokenHash: null, updatedAt: now })
    .where(and(eq(deviceConnections.id, conn.id), isNull(deviceConnections.revokedAt)))
    .returning({ id: deviceConnections.id });
  if (!done.length) return;
  await audit(tx, { orgId: conn.orgId, actorUserId: null, actorRole: "device" }, "anywhere.device.unpair", "device_connection", conn.id, { summary: `${DEVICE_PROVIDER_LABEL[conn.provider]} disconnected from the phone app. Workouts already received were kept.` });
}

// ---------------------------------------------------------------------------
// A person disconnects (two separate actions)
// ---------------------------------------------------------------------------

async function connectionFor(tx: Tx, v: Viewer, connectionId: string): Promise<DeviceConnection> {
  if (!z.string().uuid().safeParse(connectionId).success) throw new AuthzError("Connection not found.");
  const [c] = await tx.select().from(deviceConnections).where(and(eq(deviceConnections.id, connectionId), eq(deviceConnections.orgId, v.orgId)));
  if (!c) throw new AuthzError("Connection not found.");
  return c;
}

/** "Disconnect": stops this phone's token at once. Every workout already received is kept. */
export async function disconnectDevice(tx: Tx, v: Viewer, connectionId: string, now = new Date()): Promise<{ athleteId: string; already: boolean }> {
  const conn = await connectionFor(tx, v, connectionId);
  const { tz } = await orgDeviceSettings(tx, v.orgId);
  const access = await deviceAccess(tx, v, conn.athleteId, localYmd(now, tz));
  if (!access?.canDisconnect) throw new AuthzError();
  if (conn.revokedAt) return { athleteId: conn.athleteId, already: true };
  await tx.update(deviceConnections).set({ revokedAt: now, revokedBy: v.userId, revokedVia: access.manageAs, tokenHash: null, updatedAt: now }).where(and(eq(deviceConnections.id, conn.id), isNull(deviceConnections.revokedAt)));
  await audit(tx, actorOf(v), "anywhere.device.disconnect", "device_connection", conn.id, { summary: `Disconnected ${DEVICE_PROVIDER_LABEL[conn.provider]} for ${access.firstName}${access.manageAs === "staff" ? " (by staff)" : ""}. Workouts already received were kept.` });
  return { athleteId: conn.athleteId, already: false };
}

export type DeleteResult = { athleteId: string; disconnected: number; workoutsDeleted: number; ratingsKept: number };

/**
 * "Disconnect and delete watch data": stops every phone connected to this athlete and hard-deletes
 * every device workout the Hub holds for them. Anything a person typed stays:
 * - minutes and effort typed into an after-activity check or a session check-in are untouched
 *   (they were never watch data, even where the watch had suggested the minutes);
 * - an effort rating a person gave to a watch entry is kept on its load row, and the minutes on
 *   that row, which came from the watch, are removed. The row's load becomes "not known".
 * Unused pairing codes stop working. The connection rows stay (revoked, with no token) because
 * they are the record of who consented and when.
 */
export async function disconnectAndDeleteDeviceData(tx: Tx, v: Viewer, athleteId: string, now = new Date()): Promise<DeleteResult> {
  if (!z.string().uuid().safeParse(athleteId).success) throw new AuthzError();
  const { tz } = await orgDeviceSettings(tx, v.orgId);
  const access = await deviceAccess(tx, v, athleteId, localYmd(now, tz));
  if (!access?.canDeleteData) throw new AuthzError();
  await lockAthlete(tx, v.orgId, athleteId);
  const revoked = await tx
    .update(deviceConnections)
    .set({ revokedAt: now, revokedBy: v.userId, revokedVia: access.manageAs, tokenHash: null, updatedAt: now })
    .where(and(eq(deviceConnections.orgId, v.orgId), eq(deviceConnections.athleteId, athleteId), isNull(deviceConnections.revokedAt)))
    .returning({ id: deviceConnections.id });
  await tx
    .update(devicePairingCodes)
    .set({ expiresAt: sql`greatest(${now.toISOString()}::timestamptz, ${devicePairingCodes.createdAt} + interval '1 millisecond')` })
    .where(and(eq(devicePairingCodes.orgId, v.orgId), eq(devicePairingCodes.athleteId, athleteId), isNull(devicePairingCodes.usedAt), sql`${devicePairingCodes.expiresAt} > ${now.toISOString()}::timestamptz`));
  const rated = await tx
    .select({ id: deviceWorkouts.activitySessionId })
    .from(deviceWorkouts)
    .where(and(eq(deviceWorkouts.orgId, v.orgId), eq(deviceWorkouts.athleteId, athleteId), isNotNull(deviceWorkouts.activitySessionId)));
  const ratedIds = rated.map((r) => r.id!).filter(Boolean);
  if (ratedIds.length) {
    await tx
      .update(activitySessions)
      .set({ durationMinutes: null, notes: "Effort rating kept. The watch data it belonged to was deleted." })
      .where(and(eq(activitySessions.orgId, v.orgId), eq(activitySessions.athleteId, athleteId), inArray(activitySessions.id, ratedIds)));
  }
  const gone = await tx.delete(deviceWorkouts).where(and(eq(deviceWorkouts.orgId, v.orgId), eq(deviceWorkouts.athleteId, athleteId))).returning({ id: deviceWorkouts.id });
  await audit(tx, actorOf(v), "anywhere.device.delete_data", "athlete", athleteId, {
    summary: `Disconnected and deleted watch data for ${access.firstName}${access.manageAs === "staff" ? " (by staff)" : ""}: ${revoked.length} connection${revoked.length === 1 ? "" : "s"} stopped, ${gone.length} workout${gone.length === 1 ? "" : "s"} deleted${ratedIds.length ? `, ${ratedIds.length} typed effort rating${ratedIds.length === 1 ? "" : "s"} kept without watch minutes` : ""}.`,
  });
  return { athleteId, disconnected: revoked.length, workoutsDeleted: gone.length, ratingsKept: ratedIds.length };
}

// ---------------------------------------------------------------------------
// Read: the connections of one athlete
// ---------------------------------------------------------------------------

export type ConnectionView = {
  id: string;
  provider: DeviceProvider;
  providerLabel: string;
  deviceLabel: string;
  active: boolean;
  pairedAt: Date;
  lastSyncAt: Date | null;
  revokedAt: Date | null;
  revokedVia: "family" | "staff" | "app" | null;
  consentAs: "athlete" | "guardian";
  consentAt: Date;
  consentVersion: string;
  /** First name of the person who agreed. */
  consentByName: string;
  isDemo: boolean;
};

/** Connections for one athlete, active first, then the most recently ended. Callers have checked `canSee`. */
export async function connectionsFor(tx: Tx, orgId: string, athleteId: string): Promise<ConnectionView[]> {
  const rows = await tx
    .select({ c: deviceConnections, name: users.displayName })
    .from(deviceConnections)
    .leftJoin(users, eq(users.id, deviceConnections.consentBy))
    .where(and(eq(deviceConnections.orgId, orgId), eq(deviceConnections.athleteId, athleteId)))
    .orderBy(desc(deviceConnections.pairedAt));
  return rows
    .map(({ c, name }) => ({
      id: c.id,
      provider: c.provider,
      providerLabel: DEVICE_PROVIDER_LABEL[c.provider],
      deviceLabel: c.deviceLabel,
      active: !c.revokedAt,
      pairedAt: c.pairedAt,
      lastSyncAt: c.lastSyncAt,
      revokedAt: c.revokedAt,
      revokedVia: c.revokedVia,
      consentAs: c.consentAs,
      consentAt: c.consentAt,
      consentVersion: c.consentVersion,
      consentByName: (name ?? "").split(" ")[0] || "Someone",
      isDemo: c.isDemo,
    }))
    .sort((a, b) => Number(b.active) - Number(a.active) || b.pairedAt.getTime() - a.pairedAt.getTime());
}
