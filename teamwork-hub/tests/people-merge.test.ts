import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { athletes, auditEvents, bookings, commPreferences, externalIds, formRequests, guardianships, people, scheduleSessions, signatures, users } from "@/db/schema";
import { accessibleAthleteIds } from "@/lib/authz/policy";
import { creditSummary, verifyLedger } from "@/lib/credits";
import { loadRequestContext } from "@/lib/forms/context";
import { verifyRequest } from "@/lib/forms/verify";
import { matchPerson } from "@/lib/imports/identity";
import { likelyDuplicates, mergedInto, MERGE_RULES, mergePeople, previewMerge } from "@/lib/people/merge";
import { searchPeople } from "@/lib/people/queries";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";
import { mkSession } from "./scheduling-helpers";

let ctx: Awaited<ReturnType<typeof seedOrg>>;
const db = testDb();
beforeAll(async () => {
  ctx = await seedOrg();
}, 120_000);
afterAll(closeTestDb);

const rod = () => viewerFor(ctx, "rod");
const merge = async (keep: string, dup: string) => db.transaction(async (tx) => mergePeople(tx, await rod(), keep, dup));
const person = async (first: string, last: string, extra: Partial<typeof people.$inferInsert> = {}, athlete = false) => {
  const [p] = await db.insert(people).values({ orgId: ctx.orgId, firstName: first, lastName: last, ...extra }).returning();
  const [a] = athlete ? await db.insert(athletes).values({ orgId: ctx.orgId, personId: p.id }).returning() : [];
  return { id: p.id, athleteId: a?.id as string };
};
const personOf = async (key: string) => (await db.select().from(athletes).where(eq(athletes.id, ctx.athletes[key])))[0].personId;

describe("merging duplicate people", () => {
  it("has a rule for every column in the database that points at a person or an athlete", async () => {
    for (const parent of ["athletes", "people"] as const) {
      const r = await db.execute(sql`
        select c.conrelid::regclass::text || '.' || a.attname as k from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
        where c.contype = 'f' and c.confrelid = ${parent}::regclass`);
      expect(Object.keys(MERGE_RULES[parent]).sort()).toEqual(r.rows.map((x) => x.k as string).sort());
    }
  });

  it("the preview says what will happen and changes nothing", async () => {
    const keep = await person("Pat", "Preview");
    const dup = await person("Pat", "Preview", { email: "pat@example.test" });
    const p = await previewMerge(db, await rod(), keep.id, dup.id);
    expect(p).toMatchObject({ keepName: "Pat Preview", filled: ["email"] });
    const [d] = await db.select().from(people).where(eq(people.id, dup.id));
    expect([d.archivedAt, await mergedInto(db, ctx.orgId, dup.id)]).toEqual([null, null]);
  });

  it("moves a full athlete onto a bare record: visits, credits, waivers, coach access, family and future imports", async () => {
    // Maya has everything the sample data can hold; the record being kept has nothing.
    const mayaPerson = await personOf("maya");
    const maya = ctx.athletes.maya;
    const shared = await db.execute(sql`select 1 from showcase_consents where athlete_id = ${maya} union all select 1 from win_consent_events where athlete_id = ${maya} union all select 1 from news_watch_events where athlete_id = ${maya} limit 1`);
    const keep = await person("Maya", "Parker", {}, true);
    // Public sharing history cannot move, so she must be the record that is kept.
    if (shared.rows.length) await expect(merge(keep.id, mayaPerson)).rejects.toThrow(/public sharing/);

    // Eli has no public history: the same full move, checked end to end.
    const eli = ctx.athletes.eli;
    const eliPerson = await personOf("eli");
    for (const t of ["win_consent_events", "showcase_consents", "news_watch_events"]) {
      const n = await db.execute(sql`select count(*)::int as n from ${sql.identifier(t)} where athlete_id = ${eli}`);
      expect(n.rows[0].n, t).toBe(0);
    }
    const target = await person("Eli", "Parker", {}, true);
    const credits = (await creditSummary(db, eli)).available;
    const visits = await db.$count(bookings, eq(bookings.athleteId, eli));
    const signed = await db.selectDistinct({ id: formRequests.id }).from(formRequests).innerJoin(signatures, eq(signatures.formRequestId, formRequests.id)).where(eq(formRequests.subjectPersonId, eliPerson));
    const okBefore = await Promise.all(signed.map(async (s) => (await verifyRequest(db as never, (await loadRequestContext(db as never, ctx.orgId, s.id))!)).ok));
    await db.insert(externalIds).values({ orgId: ctx.orgId, source: "zenplanner", sourceEntityType: "person", sourceId: "MERGE-1", localEntityType: "person", localId: eliPerson });
    expect(visits).toBeGreaterThan(0);
    expect(signed.length).toBeGreaterThan(0);

    const r = await merge(target.id, eliPerson);
    expect(r.moved.bookings).toBe(visits);
    expect(await db.$count(bookings, eq(bookings.athleteId, target.athleteId))).toBe(visits);
    expect((await creditSummary(db, target.athleteId)).available).toBe(credits);
    expect(await verifyLedger(db, ctx.orgId)).toEqual([]);
    const okAfter = await Promise.all(signed.map(async (s) => (await verifyRequest(db as never, (await loadRequestContext(db as never, ctx.orgId, s.id))!)).ok));
    expect(okAfter).toEqual(okBefore);
    expect(await db.$count(formRequests, and(inArray(formRequests.id, signed.map((s) => s.id)), eq(formRequests.athleteId, target.athleteId)))).toBe(signed.length);
    // The parent now reaches the kept record.
    expect(await accessibleAthleteIds(db, await viewerFor(ctx, "alex"), "profile.read")).toContain(target.athleteId);
    expect(await mergedInto(db, ctx.orgId, eliPerson)).toBe(target.id);
    const list = await searchPeople(db, await rod(), { kind: "all", q: "Eli Parker" });
    expect(list.rows.map((x) => x.id)).toEqual([target.id]);
    expect(await matchPerson(db as never, ctx.orgId, "zenplanner", { sourceEntityType: "person", sourceId: "MERGE-1", firstName: "Eli", lastName: "Parker" } as never)).toMatchObject({ personId: target.id });
    // Someone importing by name alone is not told the name is ambiguous because of the archived copy.
    expect((await matchPerson(db as never, ctx.orgId, "other", { sourceEntityType: "person", sourceId: null, firstName: "Eli", lastName: "Parker" } as never)).candidates).toHaveLength(1);
    const [log] = await db.select().from(auditEvents).where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.action, "person.merge"), eq(auditEvents.entityId, target.id)));
    expect((log.after as { moved: Record<string, string[]> }).moved["bookings.athlete_id"]).toHaveLength(visits);
    await expect(merge(target.id, eliPerson)).rejects.toThrow(/merged already/);
  });

  it("every other sample athlete can be merged into a bare record, or is refused with a reason", async () => {
    let done = 0;
    for (const k of Object.keys(ctx.athletes).filter((k) => !["maya", "eli"].includes(k))) {
      const id = await personOf(k);
      const t = await person("Bulk", k, {}, true);
      try {
        await previewMerge(db, await rod(), t.id, id);
        done++;
      } catch (e) {
        expect(String(e), k).toMatch(/public sharing|parent or guardian|working login/);
      }
    }
    expect(done).toBeGreaterThan(3);
  }, 120_000);

  it("a contact with no athlete record takes over the duplicate's athlete record", async () => {
    const keep = await person("Robin", "Solo", { email: "robin@example.test" });
    const dup = await person("Robin", "Solo", { phone: "8125550000", dateOfBirth: "2010-05-05" }, true);
    await merge(keep.id, dup.id);
    const [a] = await db.select().from(athletes).where(eq(athletes.id, dup.athleteId));
    expect([a.personId, a.active]).toEqual([keep.id, true]);
    const [p] = await db.select().from(people).where(eq(people.id, keep.id));
    expect(p).toMatchObject({ email: "robin@example.test", phone: "8125550000", dateOfBirth: "2010-05-05" });
  });

  it("an opt-out on either record wins", async () => {
    for (const [mine, theirs, want] of [["opted_in", "opted_out", "opted_out"], ["opted_out", "opted_in", "opted_out"], ["unknown", "opted_in", "opted_in"], ["opted_in", "unknown", "opted_in"], [null, "opted_out", "opted_out"]] as const) {
      const keep = await person("Con", "Sent");
      const dup = await person("Con", "Sent");
      if (mine) await db.insert(commPreferences).values({ orgId: ctx.orgId, personId: keep.id, channel: "sms", consent: mine });
      await db.insert(commPreferences).values({ orgId: ctx.orgId, personId: dup.id, channel: "sms", consent: theirs });
      await merge(keep.id, dup.id);
      const rows = await db.select().from(commPreferences).where(eq(commPreferences.personId, keep.id));
      expect(rows.map((r) => r.consent), `${mine} + ${theirs}`).toEqual([want]);
    }
  });

  it("refuses two different people, two logins, and two spots in one class; keeps two past visits as one", async () => {
    const a = await person("Jo", "Twin", { dateOfBirth: "2011-01-01" }, true);
    const b = await person("Jo", "Twin", { dateOfBirth: "2011-01-02" }, true);
    await expect(merge(a.id, b.id)).rejects.toThrow(/birthdays differ/);
    const parent = await person("Sam", "Senior");
    const child = await person("Sam", "Senior", {}, true);
    await db.insert(guardianships).values({ orgId: ctx.orgId, guardianPersonId: parent.id, athleteId: child.athleteId, relationship: "parent" });
    await expect(merge(parent.id, child.id)).rejects.toThrow(/two people/);
    await expect(merge(child.id, parent.id)).rejects.toThrow(/two people/);
    expect((await likelyDuplicates(db, await rod())).some((d) => d.aName === "Sam Senior")).toBe(false);

    const [u] = await db.select({ p: users.personId }).from(users).where(eq(users.id, ctx.users.alex));
    const [w] = await db.select({ p: users.personId }).from(users).where(eq(users.id, ctx.users.jordan));
    await expect(merge(u.p!, w.p!)).rejects.toThrow();

    const x = await person("Lee", "Double", {}, true);
    const y = await person("Lee", "Double", {}, true);
    const s = await mkSession(ctx, { coach: null, startsInMs: 90 * 86_400_000 });
    const book = (athleteId: string, status: "booked" | "attended") => db.insert(bookings).values({ orgId: ctx.orgId, sessionId: s.id, athleteId, status, entitlementSource: "comp" });
    await book(x.athleteId, "booked");
    await book(y.athleteId, "booked");
    await expect(merge(x.id, y.id)).rejects.toThrow(/same class/);
    await db.update(bookings).set({ status: "attended" }).where(eq(bookings.sessionId, s.id));
    await db.update(scheduleSessions).set({ status: "completed" as never }).where(eq(scheduleSessions.id, s.id));
    expect((await merge(x.id, y.id)).left).toEqual({ bookings: 1 });
  });

  it("suggests likely duplicates only with something besides the name in common", async () => {
    await person("Kim", "O'Dell", { phone: "(812) 555-0111" });
    await person("kim", "Odell", { phone: "+18125550111" });
    await person("Kim", "Odell", { phone: "812-555-9999" });
    const mine = (await likelyDuplicates(db, await rod())).filter((d) => d.aName.startsWith("Kim"));
    expect(mine.map((d) => d.why)).toEqual(["same name, same phone"]);
  });

  it("is for owners and admins of this gym", async () => {
    const other = await seedOrg();
    const a = await person("Al", "Same");
    const b = await person("Al", "Same");
    for (const who of ["erin", "marcus", "alex", "maya"]) {
      await expect(db.transaction(async (tx) => mergePeople(tx, await viewerFor(ctx, who), a.id, b.id)), who).rejects.toThrow(/owner or admin/);
      await expect(likelyDuplicates(db, await viewerFor(ctx, who)), who).rejects.toThrow();
    }
    await expect(merge(a.id, other.people.maya_parker)).rejects.toThrow(/gone/);
    await expect(merge(a.id, a.id)).rejects.toThrow(/twice/);
    expect(await mergedInto(db, other.orgId, b.id)).toBeNull();
  }, 120_000);
});
