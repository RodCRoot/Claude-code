import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { auditEvents, leads, organizations, scheduleSessions, tasks } from "@/db/schema";
import { AuthzError } from "@/lib/authz/policy";
import { createLeadFromInquiry, type InquiryInput } from "@/lib/crm/intake";
import { convertLead } from "@/lib/crm/convert";
import { changeStage, leadsForSession, scheduleAssessment, sessionToBook } from "@/lib/crm/leads";
import { bookSession } from "@/lib/scheduling/booking";
import { embedEnabled, embedSnippet, listPublicSessions, publicSession, requestedSessionOf, requestLabel, setEmbedEnabled } from "@/lib/public-schedule";
import { proxy } from "@/proxy";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";
import { DAY, HOUR, mkServiceType, mkSession } from "./scheduling-helpers";

const db = testDb();
let ctx: Awaited<ReturnType<typeof seedOrg>>;
let other: Awaited<ReturnType<typeof seedOrg>>;
let assessment: string;
let n = 0;

const ask = async (session: string | undefined, x: Partial<InquiryInput> = {}) => {
  n += 1;
  const r = await db.transaction((tx) =>
    createLeadFromInquiry(tx, ctx.orgId, {
      inquiringFor: "child",
      contactFirstName: "Pat",
      contactLastName: `Front${n}`,
      email: `pat.front${n}@example.test`,
      athleteFirstName: "Kit",
      athleteLastName: `Front${n}`,
      athleteAge: 13,
      requestedSessionId: session,
      ...x,
    }),
  );
  const [lead] = await db.select().from(leads).where(eq(leads.id, r.leadId));
  const [task] = await db.select().from(tasks).where(eq(tasks.relatedId, r.leadId));
  return { ...r, lead, task, n };
};

beforeAll(async () => {
  ctx = await seedOrg(undefined, { modules: ["scheduling"] });
  other = await seedOrg(undefined, { modules: ["scheduling"] });
  assessment = (await mkServiceType(ctx, { kind: "assessment", name: "Front door assessment" })).id;
});
afterAll(closeTestDb);

describe("what a stranger can see", () => {
  it("lists only public, scheduled sessions that have not started, within two weeks", async () => {
    const title = "Visible check";
    const shown = await mkSession(ctx, { visibility: "public", title });
    const hidden = [
      await mkSession(ctx, { visibility: "members", title }),
      await mkSession(ctx, { visibility: "private", title }),
      await mkSession(ctx, { visibility: "public", title, startsInMs: -HOUR, minutes: 180 }),
      await mkSession(ctx, { visibility: "public", title, startsInMs: 20 * DAY }),
    ];
    const off = await mkSession(ctx, { visibility: "public", title });
    await db.update(scheduleSessions).set({ status: "cancelled" }).where(eq(scheduleSessions.id, off.id));
    const ids = (await listPublicSessions(db, ctx.orgId, ctx.tz)).filter((s) => s.title === title).map((s) => s.id);
    expect(ids).toEqual([shown.id]);
    // By id: the far-off one is public, everything else reads as absent.
    for (const s of [hidden[0], hidden[1], hidden[2], off]) expect(await publicSession(db, ctx.orgId, s.id)).toBeNull();
    expect((await publicSession(db, ctx.orgId, hidden[3].id))?.id).toBe(hidden[3].id);
    // Another gym's session, junk and repeated query values are all "not found".
    expect(await publicSession(db, other.orgId, shown.id)).toBeNull();
    expect(await publicSession(db, ctx.orgId, "1' or 1=1")).toBeNull();
    expect(await publicSession(db, ctx.orgId, [shown.id, shown.id])).toBeNull();
  });

  it("counts new families already given an assessment, so the same spot is not offered twice", async () => {
    const erin = await viewerFor(ctx, "erin");
    const s = await mkSession(ctx, { serviceTypeId: assessment, visibility: "public", capacity: 1, coach: null, title: "One spot" });
    expect((await publicSession(db, ctx.orgId, s.id))?.open).toBe(1);
    const { lead } = await ask(s.id);
    // Asking holds nothing.
    expect((await publicSession(db, ctx.orgId, s.id))?.open).toBe(1);
    await db.transaction((tx) => scheduleAssessment(tx, erin, lead.id, s.id));
    expect((await publicSession(db, ctx.orgId, s.id))?.open).toBe(0);
    const late = await ask(s.id);
    expect(requestedSessionOf(late.lead.inquiry)?.fullWhenAsked).toBe(true);
  });
});

describe("giving out the spot", () => {
  it("staff booking, the session roster and the lead page agree on who holds it", async () => {
    const [erin, marcus, tess] = await Promise.all((["erin", "marcus", "tess"] as const).map((k) => viewerFor(ctx, k)));
    const s = await mkSession(ctx, { serviceTypeId: assessment, visibility: "public", capacity: 1, title: "Shared spot" });
    const a = await ask(s.id, { goals: "Jump higher" });
    const b = await ask(s.id);
    // Both are waiting; the people who manage leads see that, the coach does not.
    expect((await leadsForSession(db, erin, s)).asked.map((x) => x.id)).toEqual([a.leadId, b.leadId]);
    expect(await leadsForSession(db, marcus, s)).toEqual({ given: [], asked: [] });
    await db.transaction((tx) => scheduleAssessment(tx, erin, a.leadId, s.id));
    await expect(db.transaction((tx) => scheduleAssessment(tx, erin, b.leadId, s.id))).rejects.toThrow(/full/);
    // The session's own coach sees who is coming and why, with no contact details; another coach sees nothing.
    const mine = await leadsForSession(db, marcus, s);
    expect(mine.given).toEqual([{ id: a.leadId, name: `Kit Front${a.n}`, age: 13, sport: null, goals: "Jump higher" }]);
    expect(await leadsForSession(db, tess, s)).toEqual({ given: [], asked: [] });
    // The front desk cannot put an athlete into the spot either.
    await expect(db.transaction((tx) => bookSession(tx, erin, { sessionId: s.id, athleteId: ctx.athletes.maya, comp: { reason: "test" }, override: { reason: "test" } }))).rejects.toThrow(/full/);
    // Marking the family lost lets the spot go.
    await db.transaction((tx) => changeStage(tx, erin, a.leadId, { stage: "lost", lostReason: "Moved away" }));
    expect((await publicSession(db, ctx.orgId, s.id))?.open).toBe(1);
    expect((await leadsForSession(db, erin, s)).given).toEqual([]);
  });

  it("a converted athlete is flagged until they are booked", async () => {
    const erin = await viewerFor(ctx, "erin");
    const s = await mkSession(ctx, { serviceTypeId: assessment, visibility: "public", capacity: 1, title: "Convert me" });
    const { leadId } = await ask(s.id);
    await db.transaction((tx) => scheduleAssessment(tx, erin, leadId, s.id));
    const load = async () => (await db.select().from(leads).where(eq(leads.id, leadId)))[0];
    expect(await sessionToBook(db, erin, await load())).toBeNull();
    await db.transaction((tx) => convertLead(tx, erin, { leadId, dateOfBirth: "2013-01-01" }));
    const lead = await load();
    expect((await sessionToBook(db, erin, lead))?.id).toBe(s.id);
    await db.transaction((tx) => bookSession(tx, erin, { sessionId: s.id, athleteId: lead.convertedAthleteId!, comp: { reason: "First visit" }, override: { reason: "First visit" } }));
    expect(await sessionToBook(db, erin, lead)).toBeNull();
    expect((await publicSession(db, ctx.orgId, s.id))?.open).toBe(0);
  });
});

describe("asking for a session", () => {
  it("keeps the chosen session on the lead and in the follow-up task, and books nothing", async () => {
    const s = await mkSession(ctx, { visibility: "public", title: "Try me class" });
    const r = await ask(s.id);
    expect(requestedSessionOf(r.lead.inquiry)).toMatchObject({ id: s.id, title: "Try me class", startsAt: s.startsAt.toISOString(), fullWhenAsked: false });
    expect(r.lead.assessmentSessionId).toBeNull();
    expect(r.task.description).toContain("Asked for: Try me class, ");
  });

  it("still takes the inquiry when the session is not one a stranger may see", async () => {
    const members = await mkSession(ctx, { visibility: "members", title: "Members secret" });
    for (const id of [members.id, "junk", undefined]) {
      const r = await ask(id);
      expect(r.requestedSession).toBeNull();
      expect(requestedSessionOf(r.lead.inquiry)).toBeNull();
      expect(r.task.description).not.toContain("Asked for");
    }
  });

  it("reads damaged stored values as nothing, and words each kind", () => {
    for (const bad of [null, {}, { requestedSession: "x" }, { requestedSession: { id: "a", title: "b", startsAt: "never" } }]) expect(requestedSessionOf(bad)).toBeNull();
    expect([requestLabel("assessment"), requestLabel("class"), requestLabel("camp")]).toEqual(["Request this time", "Ask to try it", "Ask about this camp"]);
  });
});

describe("showing the schedule on another website", () => {
  it("is off until an owner turns it on, and the change is audited", async () => {
    const settings = async () => (await db.select({ s: organizations.settings }).from(organizations).where(eq(organizations.id, ctx.orgId)))[0].s;
    const before = await settings();
    expect(embedEnabled(before)).toBe(false);
    const marcus = await viewerFor(ctx, "marcus");
    await expect(db.transaction((tx) => setEmbedEnabled(tx, marcus, true))).rejects.toBeInstanceOf(AuthzError);
    const rod = await viewerFor(ctx, "rod");
    await db.transaction((tx) => setEmbedEnabled(tx, rod, true));
    await db.transaction((tx) => setEmbedEnabled(tx, rod, true)); // no second audit line
    const after = await settings();
    expect(embedEnabled(after)).toBe(true);
    expect(after).toMatchObject(before ?? {});
    const log = (await db.select().from(auditEvents).where(eq(auditEvents.orgId, ctx.orgId))).filter((a) => a.action === "org.public_schedule_embed");
    expect(log).toHaveLength(1);
    await db.transaction((tx) => setEmbedEnabled(tx, rod, false));
    expect(embedEnabled(await settings())).toBe(false);
    expect(embedSnippet("https://hub.example.test/")).toContain('src="https://hub.example.test/embed/classes"');
  });

  it("only that one page may be framed, and it can submit no forms", () => {
    const get = (path: string) => proxy(new NextRequest(`http://localhost:3105${path}`)).headers;
    const embed = get("/embed/classes");
    expect(embed.get("x-frame-options")).toBeNull();
    expect(embed.get("content-security-policy")).toContain("frame-ancestors *");
    expect(embed.get("content-security-policy")).toContain("form-action 'none'");
    for (const path of ["/", "/classes", "/inquire", "/login", "/embed/classes/x", "/embed", "/embed/classesx"]) {
      expect(get(path).get("x-frame-options"), path).toBe("DENY");
      expect(get(path).get("content-security-policy"), path).toContain("frame-ancestors 'none'");
    }
  });
});
