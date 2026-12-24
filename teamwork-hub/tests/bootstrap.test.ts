import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { closeTestDb, testDb, seedOrg } from "./helpers/db";
import { bootstrapOwner, reissueLapsedOwnerInvite } from "@/lib/auth/bootstrap";
import { sha256 } from "@/lib/auth/session";
import { organizations, users } from "@/db/schema";

beforeAll(async () => {
  await seedOrg(undefined, { modules: [] });
});
afterAll(closeTestDb);

const valid = { orgName: "Teamwork Bloomington", slug: "teamwork-bloomington", email: "owner@example.test", displayName: "Owner" };

describe("bootstrapOwner", () => {
  it("refuses when any organization exists (no second owner / takeover)", async () => {
    const db = testDb();
    await expect(db.transaction((tx) => bootstrapOwner(tx, valid))).rejects.toThrow(/already exists/);
    // Nothing of the refused bootstrap exists. (A count of every owner would race with other test files, which seed
    // organizations, each with an owner, in parallel.)
    expect((await db.execute(sql`select count(*)::int as n from organizations where slug = ${valid.slug}`)).rows[0]).toEqual({ n: 0 });
    expect((await db.execute(sql`select count(*)::int as n from users where email = ${valid.email}`)).rows[0]).toEqual({ n: 0 });
  });

  it("validates input before touching the database", async () => {
    const db = testDb();
    await expect(db.transaction((tx) => bootstrapOwner(tx, { ...valid, slug: "Bad Slug!" }))).rejects.toThrow(/slug/);
    await expect(db.transaction((tx) => bootstrapOwner(tx, { ...valid, email: "nope" }))).rejects.toThrow();
  });
});

describe("a new owner invite when the first ran out unused", () => {
  const HOUR = 3600_000;
  let k = 0;
  async function org(over: Partial<typeof users.$inferInsert> = {}) {
    const db = testDb();
    const slug = `reinvite-${process.pid}-${Date.now()}-${k++}`;
    const [o] = await db.insert(organizations).values({ name: "Reinvite", slug, isDemo: false }).returning();
    const [u] = await db
      .insert(users)
      .values({ orgId: o.id, email: "Owner@example.test", role: "owner", displayName: "Owner", inviteTokenHash: sha256(slug), inviteExpiresAt: new Date(Date.now() - HOUR), ...over })
      .returning();
    return { orgId: o.id, user: u };
  }
  const again = (orgId: string, email = "owner@example.test") => testDb().transaction((tx) => reissueLapsedOwnerInvite(tx, orgId, email));
  const row = async (id: string) => (await testDb().select().from(users).where(eq(users.id, id)))[0];

  it("gives the same owner a new link that replaces the old one", async () => {
    const { orgId, user } = await org();
    const r = await again(orgId);
    expect(r).toMatchObject({ orgId, userId: user.id, reissued: true });
    const after = await row(user.id);
    expect(after.inviteTokenHash).toBe(sha256(r!.token));
    expect(after.inviteExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 71 * HOUR);
  });

  it("changes nothing while the first link still works, for another email, or for a login that is not an active owner", async () => {
    const cases = [
      { o: await org({ inviteExpiresAt: new Date(Date.now() + HOUR) }), email: undefined },
      { o: await org(), email: "someone-else@example.test" },
      { o: await org({ role: "coach" }), email: undefined },
      { o: await org({ disabledAt: new Date() }), email: undefined },
    ];
    for (const { o, email } of cases) {
      expect(await again(o.orgId, email)).toBeNull();
      expect((await row(o.user.id)).inviteTokenHash).toBe(o.user.inviteTokenHash);
    }
  });

  it("changes nothing once anyone in the organization has set a password", async () => {
    const { orgId, user } = await org();
    await testDb().insert(users).values({ orgId, email: "staff@example.test", role: "coach", displayName: "Staff", passwordHash: "x" });
    expect(await again(orgId)).toBeNull();
    expect((await row(user.id)).inviteTokenHash).toBe(user.inviteTokenHash);
  });
});
