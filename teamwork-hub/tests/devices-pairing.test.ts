import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { and, eq, like } from "drizzle-orm";
import { POST as pairRoute } from "@/app/api/devices/pair/route";
import { GET as meRoute } from "@/app/api/devices/me/route";
import { POST as unpairRoute } from "@/app/api/devices/unpair/route";
import { POST as workoutsRoute } from "@/app/api/devices/workouts/route";
import { auditEvents, deviceConnections, devicePairingCodes, deviceWorkouts, people } from "@/db/schema";
import { UserError } from "@/lib/actions";
import { AuthzError, type Viewer } from "@/lib/authz/policy";
import { DEVICE_CONSENT_VERSION, MAX_CONNECTIONS_PER_ATHLETE, PAIRING_CODES_PER_HOUR, PAIRING_CODE_TTL_MINUTES, deviceSettingsOf, orgDeviceSettings, saveDeviceSettings } from "@/lib/anywhere/device-common";
import { DEVICE_RATE, resetDeviceLimiters } from "@/lib/anywhere/device-http";
import { authenticateDevice, connectionsFor, createPairingCode, deviceAccess, deviceMe, disconnectDevice, hashDeviceToken, hashPairingCode, normalizePairingCode, pairDevice, pairInput, pairingLink, unpairDevice } from "@/lib/anywhere/devices";
import { proxy } from "@/proxy";
import { addDaysYmd, localToUtc, todayLocal } from "@/lib/time";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";

/**
 * Connecting a watch: who may, the pairing code, the phone's token, and stopping it.
 * "Now" is fixed at noon today (facility time). No phone exists: the routes are called in-process.
 */
type Ctx = Awaited<ReturnType<typeof seedOrg>>;
const TODAY = todayLocal();
const NOW = localToUtc(TODAY, "12:00");
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const db = testDb();
let ctx: Ctx;
let other: Ctx;
const V: Record<string, Viewer> = {};

const consent = (athleteKey: string) => ({ athleteId: ctx.athletes[athleteKey], consent: true, consentVersion: DEVICE_CONSENT_VERSION });
const newCode = (who: string, athleteKey: string, now = NOW) => db.transaction((tx) => createPairingCode(tx, V[who], consent(athleteKey), now));
/** The label goes through the same cleaning the route applies. */
const pair = (code: string, now = NOW, deviceLabel = "Test phone") => db.transaction((tx) => pairDevice(tx, { code, deviceLabel: pairInput.shape.deviceLabel.parse(deviceLabel) }, now));
const setSwitch = (on: boolean) => db.transaction((tx) => saveDeviceSettings(tx, V.rod, { familiesMayConnect: on }));
const access = (who: string, athleteKey: string) => deviceAccess(db, V[who], ctx.athletes[athleteKey], TODAY);
const setBirthday = (personKey: string, dob: string | null) => db.update(people).set({ dateOfBirth: dob }).where(eq(people.id, ctx.people[personKey]));
const yearsOld = (years: number) => addDaysYmd(`${Number(TODAY.slice(0, 4)) - years}${TODAY.slice(4)}`, -40);
/** Every pairing code and connection of one athlete is removed, so each test starts with a clean slate. */
async function clear(athleteKey: string) {
  await db.delete(deviceWorkouts).where(eq(deviceWorkouts.athleteId, ctx.athletes[athleteKey]));
  await db.delete(devicePairingCodes).where(eq(devicePairingCodes.athleteId, ctx.athletes[athleteKey]));
  await db.delete(deviceConnections).where(eq(deviceConnections.athleteId, ctx.athletes[athleteKey]));
}
const req = (path: string, init: { method?: string; token?: string; body?: unknown; raw?: string; ip?: string } = {}) =>
  new Request(`http://localhost:3172${path}`, {
    method: init.method ?? "POST",
    headers: { "content-type": "application/json", ...(init.token ? { authorization: `Bearer ${init.token}` } : {}), ...(init.ip ? { "x-forwarded-for": init.ip } : {}) },
    body: init.method === "GET" ? undefined : (init.raw ?? JSON.stringify(init.body ?? {})),
  });

beforeAll(async () => {
  ctx = await seedOrg(TODAY, { modules: ["scheduling", "training"] });
  other = await seedOrg(TODAY, { modules: [] });
  for (const k of ["rod", "erin", "marcus", "tess", "alex", "jordan", "chris", "sam", "casey", "maya", "dana"]) V[k] = await viewerFor(ctx, k);
  V.otherOwner = await viewerFor(other, "rod");
  await setSwitch(true);
});
beforeEach(() => resetDeviceLimiters());
afterAll(closeTestDb);

describe("the owner switch", () => {
  it("is off by default, only settings managers change it, and the change is audited", async () => {
    expect(deviceSettingsOf({})).toEqual({ familiesMayConnect: false });
    expect(deviceSettingsOf(null).familiesMayConnect).toBe(false);
    expect((await orgDeviceSettings(db, other.orgId)).settings.familiesMayConnect).toBe(false);
    for (const who of ["tess", "alex", "maya"]) await expect(db.transaction((tx) => saveDeviceSettings(tx, V[who], { familiesMayConnect: true }))).rejects.toBeInstanceOf(AuthzError);
    expect((await orgDeviceSettings(db, ctx.orgId)).settings.familiesMayConnect).toBe(true);
    const rows = await db.select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.action, "org.anywhere_devices_settings_update")));
    expect(rows.length).toBeGreaterThan(0);
  });

  it("while off: no code can be made, a code made earlier does not pair, and syncing is paused but the phone can still ask and leave", async () => {
    await clear("dana");
    const early = await newCode("dana", "dana");
    const second = await newCode("dana", "dana", at(1));
    const paired = await pair(second.code, at(1));
    if (!paired.ok) throw new Error("pairing failed");
    const spare = await newCode("dana", "dana", at(2));
    await setSwitch(false);
    try {
      await expect(newCode("dana", "dana", at(3))).rejects.toThrow(/not turned on at this gym/);
      expect(await pair(spare.code, at(3))).toEqual({ ok: false, error: "not_enabled" });
      expect(await pair(early.code, at(3))).toEqual({ ok: false, error: "invalid_code" }); // ended when the second one was made
      const conn = await authenticateDevice(db, paired.token, at(3));
      expect(conn).not.toBeNull();
      expect((await deviceMe(db, conn!, at(3))).syncEnabled).toBe(false);
      const res = await workoutsRoute(req("/api/devices/workouts", { token: paired.token, body: { workouts: [] } }));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "sync_paused" });
      expect((await meRoute(req("/api/devices/me", { method: "GET", token: paired.token }))).status).toBe(200);
      expect((await unpairRoute(req("/api/devices/unpair", { token: paired.token }))).status).toBe(200);
      expect(await authenticateDevice(db, paired.token, at(4))).toBeNull();
    } finally {
      await setSwitch(true);
    }
  });
});

describe("who may connect", () => {
  it("an adult athlete connects for themself; a parent cannot connect for an adult", async () => {
    const dana = await access("dana", "dana");
    expect(dana).toMatchObject({ canConnect: true, connectAs: "athlete", canDisconnect: true, canDeleteData: true, manageAs: "family" });
    await setBirthday("maya_parker", yearsOld(18));
    try {
      expect(await access("maya", "maya")).toMatchObject({ canConnect: true, connectAs: "athlete" });
      const alex = await access("alex", "maya");
      expect(alex).toMatchObject({ canConnect: false, connectAs: null, canDeleteData: false });
      expect(alex!.cannotConnectWhy).toMatch(/is an adult/);
      await expect(newCode("alex", "maya")).rejects.toBeInstanceOf(AuthzError);
    } finally {
      await setBirthday("maya_parker", yearsOld(15));
    }
  });

  it("13 to 17: the athlete or a parent with training, booking and form signing; a parent who cannot book cannot connect", async () => {
    expect(await access("maya", "maya")).toMatchObject({ canConnect: true, connectAs: "athlete" });
    expect(await access("alex", "maya")).toMatchObject({ canConnect: true, connectAs: "guardian", canDeleteData: true });
    expect(await access("sam", "leo")).toMatchObject({ canConnect: true, connectAs: "guardian" });
    const casey = await access("casey", "leo"); // cannot book
    expect(casey).toMatchObject({ canConnect: false, canDisconnect: false, canDeleteData: false, canSee: true });
    expect(casey!.cannotConnectWhy).toMatch(/booking access/);
    await expect(newCode("casey", "leo")).rejects.toBeInstanceOf(AuthzError);
    // The edge of 13: twelve yesterday's rules, thirteen today's.
    await setBirthday("maya_parker", `${Number(TODAY.slice(0, 4)) - 13}${TODAY.slice(4)}`);
    try {
      expect(await access("maya", "maya")).toMatchObject({ canConnect: true, connectAs: "athlete" });
      await setBirthday("maya_parker", addDaysYmd(`${Number(TODAY.slice(0, 4)) - 13}${TODAY.slice(4)}`, 1));
      expect(await access("maya", "maya")).toMatchObject({ canConnect: false });
    } finally {
      await setBirthday("maya_parker", yearsOld(15));
    }
  });

  it("under 13, or no birthday on file: only a parent or guardian; the athlete may still stop a connection but not delete", async () => {
    expect(await access("alex", "eli")).toMatchObject({ canConnect: true, connectAs: "guardian" });
    expect(await access("chris", "ava")).toMatchObject({ canConnect: true, connectAs: "guardian" });
    for (const dob of [yearsOld(12), null]) {
      await setBirthday("maya_parker", dob);
      try {
        const self = await access("maya", "maya");
        expect(self, String(dob)).toMatchObject({ canConnect: false, connectAs: null, canDisconnect: true, canDeleteData: false });
        expect(self!.cannotConnectWhy).toMatch(dob ? /under 13/ : /no birthday on file/);
        await expect(newCode("maya", "maya")).rejects.toBeInstanceOf(AuthzError);
        expect(await access("alex", "maya"), String(dob)).toMatchObject({ canConnect: true, connectAs: "guardian" });
      } finally {
        await setBirthday("maya_parker", yearsOld(15));
      }
    }
  });

  it("staff never connect for someone; owner and admin may disconnect and delete; coaches may only look; strangers get nothing", async () => {
    for (const who of ["rod", "erin", "marcus", "tess"]) {
      const a = await access(who, "maya");
      expect(a, who).toMatchObject({ canConnect: false, connectAs: null });
      expect(a!.cannotConnectWhy).toMatch(/Staff cannot connect a watch for someone/);
      await expect(newCode(who, "maya"), who).rejects.toBeInstanceOf(AuthzError);
    }
    expect(await access("rod", "maya")).toMatchObject({ canDisconnect: true, canDeleteData: true, manageAs: "staff", canSee: true });
    expect(await access("tess", "maya")).toMatchObject({ canDisconnect: false, canDeleteData: false });
    expect(await access("chris", "maya")).toMatchObject({ canSee: false, canConnect: false, canDisconnect: false, canDeleteData: false });
    await expect(newCode("chris", "maya")).rejects.toBeInstanceOf(AuthzError);
    expect(await deviceAccess(db, V.otherOwner, ctx.athletes.maya, TODAY)).toBeNull();
    await expect(db.transaction((tx) => createPairingCode(tx, V.otherOwner, consent("maya"), NOW))).rejects.toBeInstanceOf(AuthzError);
    // The health half of the split is the guardian link's own flag.
    expect((await access("alex", "maya"))!.canSeeHealth).toBe(true);
    expect((await access("jordan", "maya"))!.canSeeHealth).toBe(false);
  });
});

describe("the pairing code", () => {
  beforeEach(() => clear("maya"));

  it("needs the box ticked and the wording version the page showed, and records who agreed, as what, when and to which wording", async () => {
    await expect(db.transaction((tx) => createPairingCode(tx, V.alex, { ...consent("maya"), consent: false }, NOW))).rejects.toBeInstanceOf(UserError);
    await expect(db.transaction((tx) => createPairingCode(tx, V.alex, { ...consent("maya"), consentVersion: "older-wording" }, NOW))).rejects.toThrow(/wording on this page has changed/);
    expect(await db.select().from(devicePairingCodes).where(eq(devicePairingCodes.athleteId, ctx.athletes.maya))).toHaveLength(0);

    const made = await newCode("alex", "maya");
    expect(made.code).toMatch(/^[ABCDEFGHJKMNPQRSTVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTVWXYZ23456789]{4}$/);
    expect(made.expiresAt.getTime() - NOW.getTime()).toBe(PAIRING_CODE_TTL_MINUTES * 60_000);
    const [row] = await db.select().from(devicePairingCodes).where(eq(devicePairingCodes.athleteId, ctx.athletes.maya));
    expect(row).toMatchObject({ createdBy: V.alex.userId, consentAs: "guardian", consentVersion: DEVICE_CONSENT_VERSION, usedAt: null, connectionId: null, provider: "apple_health" });
    expect(row.consentAt.getTime()).toBe(NOW.getTime());
    // Stored hashed: the code itself is in no column, and the audit line does not carry it.
    expect(row.codeHash).toBe(hashPairingCode(made.code));
    expect(JSON.stringify(row)).not.toContain(made.code);
    expect(JSON.stringify(row)).not.toContain(normalizePairingCode(made.code));
    const audits = await db.select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.action, "anywhere.device.consent"), eq(auditEvents.entityId, ctx.athletes.maya)));
    expect(audits.length).toBeGreaterThan(0);
    for (const a of audits) {
      expect(JSON.stringify(a)).not.toContain(made.code);
      expect(JSON.stringify(a)).not.toContain(normalizePairingCode(made.code));
    }

    const paired = await pair(made.code, at(2), "  Maya's\u0007 iPhone  ");
    if (!paired.ok) throw new Error("pairing failed");
    expect(paired).toMatchObject({ athleteFirstName: "Maya", provider: "apple_health" });
    const [view] = await connectionsFor(db, ctx.orgId, ctx.athletes.maya);
    expect(view).toMatchObject({ active: true, consentAs: "guardian", consentVersion: DEVICE_CONSENT_VERSION, consentByName: "Alex", deviceLabel: "Maya's  iPhone", providerLabel: "Apple Watch" });
    expect(view.consentAt.getTime()).toBe(NOW.getTime());
    expect((await newCode("maya", "maya", at(3))).code).not.toBe(made.code);
    const [own] = await db.select().from(devicePairingCodes).where(and(eq(devicePairingCodes.athleteId, ctx.athletes.maya), eq(devicePairingCodes.createdBy, V.maya.userId)));
    expect(own.consentAs).toBe("athlete");
  });

  it("works typed any way, exactly once, and not after ten minutes", async () => {
    const a = await newCode("alex", "maya");
    expect(await pair("WRNG-CDE2", at(1))).toEqual({ ok: false, error: "invalid_code" });
    expect(await pair("", at(1))).toEqual({ ok: false, error: "invalid_code" });
    expect(await pair("ABCD-EFGH-JKMN", at(1))).toEqual({ ok: false, error: "invalid_code" });
    const first = await pair(a.code.toLowerCase().replace("-", " "), at(1));
    expect(first.ok).toBe(true);
    // Single use: the same code again, right away and later, is just "invalid".
    expect(await pair(a.code, at(1))).toEqual({ ok: false, error: "invalid_code" });
    expect(await pair(a.code, at(2))).toEqual({ ok: false, error: "invalid_code" });
    const [used] = await db.select().from(devicePairingCodes).where(eq(devicePairingCodes.codeHash, hashPairingCode(a.code)));
    expect(used.usedAt?.getTime()).toBe(at(1).getTime());
    expect(used.connectionId).toBe(first.ok ? first.connectionId : "");

    const b = await newCode("alex", "maya", at(5));
    expect(await pair(b.code, at(5 + PAIRING_CODE_TTL_MINUTES))).toEqual({ ok: false, error: "invalid_code" }); // the instant it expires
    expect(await pair(b.code, at(5 + PAIRING_CODE_TTL_MINUTES + 30))).toEqual({ ok: false, error: "invalid_code" });
    const c = await newCode("alex", "maya", at(20));
    expect((await pair(c.code, at(20 + PAIRING_CODE_TTL_MINUTES - 1))).ok).toBe(true);
  });

  it("two phones racing for one code: exactly one gets a token", async () => {
    const a = await newCode("alex", "maya");
    const results = await Promise.all([pair(a.code, at(1), "Phone one"), pair(a.code, at(1), "Phone two"), pair(a.code, at(1), "Phone three")]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.error === "invalid_code")).toHaveLength(2);
    expect(await db.select().from(deviceConnections).where(eq(deviceConnections.athleteId, ctx.athletes.maya))).toHaveLength(1);
  });

  it("a new code ends the one before it, and only so many can be made in an hour", async () => {
    const first = await newCode("alex", "maya", at(0));
    const second = await newCode("maya", "maya", at(1));
    expect(await pair(first.code, at(2))).toEqual({ ok: false, error: "invalid_code" });
    for (let i = 2; i < PAIRING_CODES_PER_HOUR; i++) await newCode("alex", "maya", at(i));
    await expect(newCode("alex", "maya", at(30))).rejects.toThrow(/Too many codes/);
    await expect(newCode("maya", "maya", at(30))).rejects.toThrow(/Too many codes/); // per athlete, whoever asks
    expect(await pair(second.code, at(30))).toEqual({ ok: false, error: "invalid_code" });
    // An hour after the first ones, there is room again.
    expect((await newCode("alex", "maya", at(62))).code).toBeTruthy();
    // Another athlete is not held up by this one's limit.
    await clear("dana");
    expect((await newCode("dana", "dana", at(30))).code).toBeTruthy();
  });

  it(`stops at ${MAX_CONNECTIONS_PER_ATHLETE} connected phones, both when making a code and when pairing`, async () => {
    const spare = await newCode("alex", "maya", at(0));
    await db.update(devicePairingCodes).set({ createdAt: at(-120), consentAt: at(-120), expiresAt: at(-111) }).where(eq(devicePairingCodes.codeHash, hashPairingCode(spare.code)));
    for (let i = 0; i < MAX_CONNECTIONS_PER_ATHLETE; i++) {
      const c = await newCode("alex", "maya", at(i + 1));
      expect((await pair(c.code, at(i + 1), `Phone ${i + 1}`)).ok).toBe(true);
    }
    await expect(newCode("alex", "maya", at(10))).rejects.toThrow(/already has 3 phones connected/);
    // A code made before the third phone joined does not get a fourth in.
    await db.update(devicePairingCodes).set({ createdAt: at(9), consentAt: at(9), expiresAt: at(19) }).where(eq(devicePairingCodes.codeHash, hashPairingCode(spare.code)));
    expect(await pair(spare.code, at(10))).toEqual({ ok: false, error: "too_many_devices" });
    const [one] = await connectionsFor(db, ctx.orgId, ctx.athletes.maya);
    await db.transaction((tx) => disconnectDevice(tx, V.alex, one.id, at(11)));
    expect((await pair(spare.code, at(12))).ok).toBe(true);
  });

  it("the link carries the code and the Hub's address and nothing else", () => {
    expect(pairingLink("ABCD-2345", "https://hub.example.test/some/path?x=1")).toBe("teamworkhub://pair?code=ABCD-2345&hub=https%3A%2F%2Fhub.example.test");
    const u = new URL(pairingLink("ABCD-2345", "http://localhost:3172"));
    expect([...u.searchParams.keys()]).toEqual(["code", "hub"]);
    expect(u.searchParams.get("hub")).toBe("http://localhost:3172");
  });
});

describe("the phone's token", () => {
  let token = "";
  let connectionId = "";
  beforeEach(async () => {
    await clear("maya");
    const c = await newCode("alex", "maya");
    const p = await pair(c.code, at(1));
    if (!p.ok) throw new Error("pairing failed");
    token = p.token;
    connectionId = p.connectionId;
  });

  it("is random, returned once and stored only as a hash", async () => {
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const [row] = await db.select().from(deviceConnections).where(eq(deviceConnections.id, connectionId));
    expect(row.tokenHash).toBe(hashDeviceToken(token));
    expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(token);
    const audits = await db.select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), like(auditEvents.action, "anywhere.device.%")));
    expect(audits.length).toBeGreaterThan(0);
    for (const a of audits) {
      expect(JSON.stringify(a)).not.toContain(token);
      expect(JSON.stringify(a)).not.toContain(row.tokenHash!);
    }
  });

  it("authenticates its own connection only; a wrong, malformed or missing token is nobody", async () => {
    expect((await authenticateDevice(db, token, at(2)))?.id).toBe(connectionId);
    const wrong = `${token.slice(0, 42)}${token.endsWith("A") ? "B" : "A"}`;
    for (const t of [wrong, "", null, undefined, "short", `${token}x`, "' or 1=1 --", token.toUpperCase() === token ? token.toLowerCase() : token.toUpperCase()]) expect(await authenticateDevice(db, t, at(2)), String(t)).toBeNull();
    const me = await deviceMe(db, (await authenticateDevice(db, token, at(2)))!, at(2));
    expect(me).toMatchObject({ athleteFirstName: "Maya", provider: "apple_health", deviceLabel: "Test phone", syncEnabled: true, lastSyncAt: null, newestWorkoutEndedAt: null, newestWorkoutReceivedAt: null });
  });

  it("stops at once when a person disconnects, and the record of consent stays", async () => {
    await expect(db.transaction((tx) => disconnectDevice(tx, V.tess, connectionId, at(3)))).rejects.toBeInstanceOf(AuthzError); // a coach
    await expect(db.transaction((tx) => disconnectDevice(tx, V.chris, connectionId, at(3)))).rejects.toBeInstanceOf(AuthzError); // another family
    await expect(db.transaction((tx) => disconnectDevice(tx, V.otherOwner, connectionId, at(3)))).rejects.toBeInstanceOf(AuthzError); // another gym
    expect((await authenticateDevice(db, token, at(3)))?.id).toBe(connectionId);
    expect(await db.transaction((tx) => disconnectDevice(tx, V.maya, connectionId, at(4)))).toEqual({ athleteId: ctx.athletes.maya, already: false });
    expect(await authenticateDevice(db, token, at(4))).toBeNull();
    expect((await meRoute(req("/api/devices/me", { method: "GET", token }))).status).toBe(401);
    const [row] = await db.select().from(deviceConnections).where(eq(deviceConnections.id, connectionId));
    expect(row).toMatchObject({ tokenHash: null, revokedBy: V.maya.userId, revokedVia: "family", consentBy: V.alex.userId, consentAs: "guardian" });
    expect(row.revokedAt?.getTime()).toBe(at(4).getTime());
    expect(await db.transaction((tx) => disconnectDevice(tx, V.alex, connectionId, at(5)))).toMatchObject({ already: true });
    const audits = await db.select().from(auditEvents).where(and(eq(auditEvents.action, "anywhere.device.disconnect"), eq(auditEvents.entityId, connectionId)));
    expect(audits).toHaveLength(1);
    expect(audits[0].summary).toMatch(/Workouts already received were kept/);
  });

  it("owner or admin can stop it for a family (recorded as staff); the phone can stop itself", async () => {
    await db.transaction((tx) => disconnectDevice(tx, V.rod, connectionId, at(3)));
    const [row] = await db.select().from(deviceConnections).where(eq(deviceConnections.id, connectionId));
    expect(row).toMatchObject({ tokenHash: null, revokedBy: V.rod.userId, revokedVia: "staff" });
    expect(await authenticateDevice(db, token, at(3))).toBeNull();

    const c = await newCode("maya", "maya", at(4));
    const p = await pair(c.code, at(4));
    if (!p.ok) throw new Error("pairing failed");
    const conn = (await authenticateDevice(db, p.token, at(5)))!;
    await db.transaction((tx) => unpairDevice(tx, conn, at(5)));
    await db.transaction((tx) => unpairDevice(tx, conn, at(6))); // again: nothing more happens
    expect(await authenticateDevice(db, p.token, at(6))).toBeNull();
    const [gone] = await db.select().from(deviceConnections).where(eq(deviceConnections.id, p.connectionId));
    expect(gone).toMatchObject({ tokenHash: null, revokedBy: null, revokedVia: "app" });
    expect(gone.revokedAt?.getTime()).toBe(at(5).getTime());
    expect(await db.select().from(auditEvents).where(and(eq(auditEvents.action, "anywhere.device.unpair"), eq(auditEvents.entityId, p.connectionId)))).toHaveLength(1);
  });
});

describe("the routes the phone calls", () => {
  let code = "";
  beforeEach(async () => {
    await clear("maya");
    // The routes use the real clock, so this code is made "now".
    code = (await db.transaction((tx) => createPairingCode(tx, V.alex, consent("maya")))).code;
  });

  it("are outside the staging password gate, like the webhook routes, and nothing else is", () => {
    process.env.STAGING_BASIC_AUTH_USER = "staff";
    process.env.STAGING_BASIC_AUTH_PASSWORD = "s3cret-staging";
    try {
      for (const p of ["/api/devices/pair", "/api/devices/me", "/api/devices/workouts", "/api/devices/unpair"]) expect(proxy(new NextRequest(`http://localhost:3172${p}`, { method: "POST" })).status, p).toBe(200);
      for (const p of ["/anywhere/devices", "/api/devicesx/pair", "/api/device", "/settings/calendar"]) expect(proxy(new NextRequest(`http://localhost:3172${p}`)).status, p).toBe(401);
    } finally {
      delete process.env.STAGING_BASIC_AUTH_USER;
      delete process.env.STAGING_BASIC_AUTH_PASSWORD;
    }
  });

  it("pair, ask, sync, leave: JSON all the way, never cached, a stable error code on every refusal", async () => {
    const bad = await pairRoute(req("/api/devices/pair", { body: { code: "WRNG-CDE2", deviceLabel: "Test phone" } }));
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "invalid_code" });
    expect(bad.headers.get("cache-control")).toMatch(/no-store/);
    for (const [init, status, error] of [
      [{ raw: "{not json" }, 400, "invalid_json"],
      [{ raw: "" }, 400, "invalid_json"],
      [{ body: { code } }, 400, "invalid_request"],
      [{ body: { code, deviceLabel: "   " } }, 400, "invalid_request"],
      [{ body: { code, deviceLabel: "x".repeat(61) } }, 400, "invalid_request"],
      [{ raw: JSON.stringify({ code, deviceLabel: "x", pad: "y".repeat(5000) }) }, 413, "body_too_large"],
    ] as const) {
      const r = await pairRoute(req("/api/devices/pair", init));
      expect(r.status, error).toBe(status);
      expect(await r.json(), error).toEqual({ error });
    }

    const ok = await pairRoute(req("/api/devices/pair", { body: { code, deviceLabel: "Test phone" } }));
    expect(ok.status).toBe(201);
    const paired = (await ok.json()) as { token: string; connectionId: string; athleteFirstName: string; organizationName: string; provider: string };
    expect(Object.keys(paired).sort()).toEqual(["athleteFirstName", "connectionId", "organizationName", "provider", "token"]);
    expect(paired).toMatchObject({ athleteFirstName: "Maya", provider: "apple_health" });

    for (const t of [undefined, "nonsense", `${paired.token.slice(0, 42)}${paired.token.endsWith("A") ? "B" : "A"}`]) {
      const r = await meRoute(req("/api/devices/me", { method: "GET", token: t }));
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({ error: "unauthorized" });
      expect(r.headers.get("www-authenticate")).toMatch(/^Bearer/);
    }
    const me = await meRoute(req("/api/devices/me", { method: "GET", token: paired.token }));
    expect(me.status).toBe(200);
    const meBody = await me.json();
    expect(Object.keys(meBody).sort()).toEqual(["athleteFirstName", "deviceLabel", "lastSyncAt", "newestWorkoutEndedAt", "newestWorkoutReceivedAt", "organizationName", "provider", "serverTime", "syncEnabled"]);
    expect(meBody).toMatchObject({ athleteFirstName: "Maya", deviceLabel: "Test phone", syncEnabled: true, lastSyncAt: null, newestWorkoutEndedAt: null });

    const start = new Date(Date.now() - 3 * 3_600_000);
    const sync = await workoutsRoute(
      req("/api/devices/workouts", {
        token: paired.token,
        body: { workouts: [{ externalId: "TEST-ROUTE-1", activityType: "running", startedAt: start.toISOString(), endedAt: new Date(start.getTime() + 30 * 60_000).toISOString(), durationSeconds: 1800 }, { externalId: "TEST-ROUTE-2" }] },
      }),
    );
    expect(sync.status).toBe(200);
    const syncBody = await sync.json();
    expect(syncBody.counts).toEqual({ created: 1, updated: 0, unchanged: 0, rejected: 1, deleted: 0 });
    expect(syncBody.results).toEqual([
      { index: 0, externalId: "TEST-ROUTE-1", status: "created" },
      { index: 1, externalId: "TEST-ROUTE-2", status: "rejected", error: "invalid_activity_type" },
    ]);
    expect(Object.keys(syncBody).sort()).toEqual(["counts", "deleted", "results", "serverTime"]);
    for (const [init, status, error] of [
      [{ raw: "[1,2" }, 400, "invalid_json"],
      [{ body: [] }, 400, "invalid_request"],
      [{ body: {} }, 400, "invalid_request"],
      [{ body: { workouts: "all of them" } }, 400, "invalid_request"],
      [{ body: { workouts: Array.from({ length: 101 }, () => ({})) } }, 413, "too_many_items"],
      [{ raw: JSON.stringify({ workouts: [], pad: "y".repeat(300 * 1024) }) }, 413, "body_too_large"],
    ] as const) {
      const r = await workoutsRoute(req("/api/devices/workouts", { token: paired.token, ...init }));
      expect(r.status, error).toBe(status);
      expect(await r.json(), error).toEqual({ error });
    }
    expect((await (await meRoute(req("/api/devices/me", { method: "GET", token: paired.token }))).json()).newestWorkoutEndedAt).toBe(new Date(start.getTime() + 30 * 60_000).toISOString());

    const left = await unpairRoute(req("/api/devices/unpair", { token: paired.token }));
    expect(left.status).toBe(200);
    expect(await left.json()).toEqual({ ok: true });
    expect((await unpairRoute(req("/api/devices/unpair", { token: paired.token }))).status).toBe(401);
    expect((await workoutsRoute(req("/api/devices/workouts", { token: paired.token, body: { workouts: [] } }))).status).toBe(401);
    // The workout stays after the phone leaves.
    expect(await db.select().from(deviceWorkouts).where(and(eq(deviceWorkouts.athleteId, ctx.athletes.maya), eq(deviceWorkouts.externalId, "TEST-ROUTE-1")))).toHaveLength(1);
  });

  it("limits guesses at one code, attempts from one client, bad tokens from one client and requests on one token", async () => {
    // One code: the sixth try is refused even with the right code.
    for (let i = 0; i < DEVICE_RATE.pairPerCode.limit; i++) expect((await pairRoute(req("/api/devices/pair", { body: { code: "GSSS-CDE2", deviceLabel: "x" }, ip: `198.51.100.${i}` }))).status).toBe(400);
    const sixth = await pairRoute(req("/api/devices/pair", { body: { code: "gsss cde2", deviceLabel: "x" }, ip: "198.51.100.77" }));
    expect(sixth.status).toBe(429);
    expect(await sixth.json()).toEqual({ error: "rate_limited" });
    expect(Number(sixth.headers.get("retry-after"))).toBe(600);

    // One client: the eleventh attempt is refused before the code is even read.
    resetDeviceLimiters();
    for (let i = 0; i < DEVICE_RATE.pairPerClient.limit; i++) expect((await pairRoute(req("/api/devices/pair", { body: { code: `GS${"ABCDEFGHJK"[i]}S-CDE2`, deviceLabel: "x" }, ip: "203.0.113.9, 10.0.0.1" }))).status).toBe(400);
    expect((await pairRoute(req("/api/devices/pair", { body: { code, deviceLabel: "x" }, ip: "203.0.113.9" }))).status).toBe(429);
    // Someone else is not affected, and the real code still works for them.
    const ok = await pairRoute(req("/api/devices/pair", { body: { code, deviceLabel: "Test phone" }, ip: "203.0.113.10" }));
    expect(ok.status).toBe(201);
    const { token } = (await ok.json()) as { token: string };

    // Bad tokens from one client.
    for (let i = 0; i < DEVICE_RATE.badTokenPerClient.limit; i++) expect((await meRoute(req("/api/devices/me", { method: "GET", token: "A".repeat(43), ip: "203.0.113.20" }))).status).toBe(401);
    expect((await meRoute(req("/api/devices/me", { method: "GET", token: "A".repeat(43), ip: "203.0.113.20" }))).status).toBe(429);
    expect((await meRoute(req("/api/devices/me", { method: "GET", token, ip: "203.0.113.20" }))).status).toBe(200); // the real phone behind the same address still gets in

    // One token.
    resetDeviceLimiters();
    for (let i = 0; i < DEVICE_RATE.perToken.limit; i++) expect((await meRoute(req("/api/devices/me", { method: "GET", token, ip: `203.0.113.${i % 5}` }))).status).toBe(200);
    const over = await meRoute(req("/api/devices/me", { method: "GET", token, ip: "203.0.113.99" }));
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("retry-after"))).toBe(60);
  });

  it("never logs a token, a pairing code or a request body", async () => {
    const seen: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void seen.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "))));
    try {
      const ok = await pairRoute(req("/api/devices/pair", { body: { code, deviceLabel: "Phone-label-marker" } }));
      const { token } = (await ok.json()) as { token: string };
      await pairRoute(req("/api/devices/pair", { body: { code, deviceLabel: "again" } }));
      await meRoute(req("/api/devices/me", { method: "GET", token }));
      const start = new Date(Date.now() - 2 * 3_600_000);
      await workoutsRoute(req("/api/devices/workouts", { token, body: { workouts: [{ externalId: "TEST-LOG-MARKER", activityType: "cycling", startedAt: start.toISOString(), endedAt: new Date(start.getTime() + 600_000).toISOString(), durationSeconds: 600, avgHeartRate: 137 }] } }));
      await workoutsRoute(req("/api/devices/workouts", { token, raw: '{"workouts": [BODY-MARKER' }));
      await unpairRoute(req("/api/devices/unpair", { token }));
      const all = seen.join("\n");
      for (const secret of [token, hashDeviceToken(token), code, normalizePairingCode(code), "TEST-LOG-MARKER", "BODY-MARKER", "Phone-label-marker"]) expect(all).not.toContain(secret);
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
});
