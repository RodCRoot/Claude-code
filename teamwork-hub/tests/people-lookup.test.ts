import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { athletes, invoices, people } from "@/db/schema";
import { searchInvoices } from "@/lib/billing/queries";
import { pageOf, pageWindow } from "@/lib/paging";
import { lookupPeople } from "@/lib/people/lookup";
import { accessibleAthleteIds } from "@/lib/authz/policy";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";

const db = testDb();
let ctx: Awaited<ReturnType<typeof seedOrg>>;
beforeAll(async () => {
  ctx = await seedOrg();
}, 120_000);
afterAll(closeTestDb);
const names = async (key: string, q: string, kind?: Parameters<typeof lookupPeople>[2]["kind"]) => (await lookupPeople(db, await viewerFor(ctx, key), { q, kind, limit: 25 })).map((h) => h.label);

describe("people lookup", () => {
  it("matches the start of each word typed, in any order", async () => {
    expect(await names("rod", "may par")).toContain("Maya Parker");
    expect(await names("rod", "PARKER maya")).toContain("Maya Parker");
    expect(await names("rod", "aya")).not.toContain("Maya Parker");
    expect(await names("rod", "   ")).toEqual([]);
  });
  it("treats % and _ as ordinary characters", async () => {
    expect(await names("rod", "%")).toEqual([]);
    expect(await names("rod", "_aya")).toEqual([]);
  });
  it("finds by email and phone for the office, not for coaches", async () => {
    await db.update(people).set({ phone: "(812) 555-0147" }).where(eq(people.id, ctx.people.alex_parker));
    expect(await names("erin", "812-555-0147")).toContain("Alex Parker");
    expect(await names("erin", "alex.parker@")).toContain("Alex Parker");
    expect(await names("marcus", "812-555-0147")).toEqual([]);
    expect(await names("marcus", "alex.parker@")).toEqual([]);
  });
  it("shows a coach only their own athletes and those athletes' guardians and children", async () => {
    const v = await viewerFor(ctx, "marcus");
    const scope = (await accessibleAthleteIds(db, v, "profile.read")) as string[];
    const all = await db.select({ id: athletes.id, first: people.firstName }).from(athletes).innerJoin(people, eq(people.id, athletes.personId)).where(eq(athletes.orgId, ctx.orgId));
    const outside = all.filter((a) => !scope.includes(a.id));
    expect(outside.length).toBeGreaterThan(0);
    for (const a of outside) {
      const hits = await lookupPeople(db, v, { q: a.first, kind: "athletes", limit: 25 });
      expect(hits.map((h) => h.id)).not.toContain(a.id);
    }
  });
  it("is closed to families, and billing accounts to coaches", async () => {
    await expect(lookupPeople(db, await viewerFor(ctx, "alex"), { q: "maya" })).rejects.toThrow();
    await expect(lookupPeople(db, await viewerFor(ctx, "marcus"), { q: "parker", kind: "payers" })).rejects.toThrow();
    await expect(lookupPeople(db, await viewerFor(ctx, "marcus"), { q: "parker", kind: "billable" })).rejects.toThrow();
  });
  it("finds a billing account by the child it pays for, and pairs athlete with payer", async () => {
    const byChild = await lookupPeople(db, await viewerFor(ctx, "erin"), { q: "maya", kind: "payers" });
    expect(byChild.some((h) => h.detail.includes("Maya Parker"))).toBe(true);
    const pairs = await lookupPeople(db, await viewerFor(ctx, "erin"), { q: "maya", kind: "billable" });
    expect(pairs[0].id).toMatch(/^[0-9a-f-]{36}:[0-9a-f-]{36}$/);
    expect(pairs[0].id.startsWith(ctx.athletes.maya)).toBe(true);
  });
});

describe("bill list for staff", () => {
  it("pages through every bill once, with totals over all of them", async () => {
    const v = await viewerFor(ctx, "erin");
    const all = await db.select({ id: invoices.id, total: invoices.totalMinor, status: invoices.status }).from(invoices).where(eq(invoices.orgId, ctx.orgId));
    const seen: string[] = [];
    const size = Math.max(1, Math.ceil(all.length / 3));
    for (let page = 1; ; page++) {
      const r = await searchInvoices(db, v, { page, size });
      expect(r.total).toBe(all.length);
      expect(r.totals?.totalMinor).toBe(all.filter((i) => i.status !== "void").reduce((n, i) => n + i.total, 0));
      seen.push(...r.rows.map((x) => x.invoice.id));
      if (page >= r.pages) break;
    }
    expect(seen.length).toBe(all.length);
    expect(new Set(seen).size).toBe(all.length);
  });
  it("searches by number, and refuses families and coaches", async () => {
    const v = await viewerFor(ctx, "erin");
    const [one] = await db.select().from(invoices).where(eq(invoices.orgId, ctx.orgId)).limit(1);
    const r = await searchInvoices(db, v, { q: one.number });
    expect(r.rows.map((x) => x.invoice.id)).toContain(one.id);
    expect((await searchInvoices(db, v, { q: "no such payer zzz" })).total).toBe(0);
    await expect(searchInvoices(db, await viewerFor(ctx, "alex"))).rejects.toThrow();
    await expect(searchInvoices(db, await viewerFor(ctx, "marcus"))).rejects.toThrow();
  });
});

describe("page arithmetic", () => {
  it("clamps nonsense to a real page", () => {
    for (const bad of [undefined, "", "abc", "-4", "0", "NaN"]) expect(pageWindow(120, bad, 50).page).toBe(1);
    expect(pageWindow(120, "99", 50)).toMatchObject({ page: 3, pages: 3, first: 101, last: 120 });
    expect(pageOf([], 1)).toMatchObject({ rows: [], pages: 1, first: 0, last: 0 });
    expect(pageOf([1, 2, 3], "2", 2).rows).toEqual([3]);
  });
});
