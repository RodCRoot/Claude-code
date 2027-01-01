import { and, asc, eq, gt, lt, sql } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "@/db";
import { locations, organizations, scheduleSessions, serviceTypes, type ServiceKind } from "@/db/schema";
import { audit } from "@/lib/audit";
import { assertCan, type Viewer } from "@/lib/authz/policy";
import { heldByLeads } from "@/lib/scheduling/common";
import { addDaysYmd, fmt, localDayBounds, todayLocal } from "@/lib/time";

export const PUBLIC_SCHEDULE_DAYS = 14;

export type PublicSession = {
  id: string;
  title: string;
  startsAt: Date;
  endsAt: Date;
  kind: ServiceKind;
  locationName: string | null;
  /** Spots nobody holds: bookings, plus new families already given an assessment here. Never negative. */
  open: number;
};

const columns = {
  id: scheduleSessions.id,
  title: scheduleSessions.title,
  startsAt: scheduleSessions.startsAt,
  endsAt: scheduleSessions.endsAt,
  kind: serviceTypes.kind,
  locationName: locations.name,
  open: sql<number>`greatest(0, "schedule_sessions"."capacity"
    - (select count(*) from bookings b where b.session_id = "schedule_sessions"."id" and b.status in ('booked','attended','no_show'))
    - ${heldByLeads(sql`"schedule_sessions"."id"`)})::int`,
};

/** Only what staff marked public, still on, and not started. This is the one definition of "a stranger may see it". */
const visibleToAnyone = (orgId: string, now: Date) =>
  and(eq(scheduleSessions.orgId, orgId), eq(scheduleSessions.visibility, "public"), eq(scheduleSessions.status, "scheduled"), gt(scheduleSessions.startsAt, now));

/** Public sessions from now through the next two weeks. No attendee information, only open spots. */
export async function listPublicSessions(tx: Tx, orgId: string, tz: string, opts: { locationId?: string | null; now?: Date } = {}): Promise<PublicSession[]> {
  const now = opts.now ?? new Date();
  const { start: end } = localDayBounds(addDaysYmd(todayLocal(tz, now), PUBLIC_SCHEDULE_DAYS), tz);
  return tx
    .select(columns)
    .from(scheduleSessions)
    .innerJoin(serviceTypes, eq(serviceTypes.id, scheduleSessions.serviceTypeId))
    .leftJoin(locations, eq(locations.id, scheduleSessions.locationId))
    .where(and(visibleToAnyone(orgId, now), lt(scheduleSessions.startsAt, end), opts.locationId ? eq(scheduleSessions.locationId, opts.locationId) : undefined))
    .orderBy(asc(scheduleSessions.startsAt), asc(scheduleSessions.title));
}

/** One public session by the id in a page address, or null for anything a stranger may not see. */
export async function publicSession(tx: Tx, orgId: string, id: unknown, now = new Date()): Promise<PublicSession | null> {
  const parsed = z.string().uuid().safeParse(id);
  if (!parsed.success) return null;
  const [row] = await tx
    .select(columns)
    .from(scheduleSessions)
    .innerJoin(serviceTypes, eq(serviceTypes.id, scheduleSessions.serviceTypeId))
    .leftJoin(locations, eq(locations.id, scheduleSessions.locationId))
    .where(and(visibleToAnyone(orgId, now), eq(scheduleSessions.id, parsed.data)));
  return row ?? null;
}

/** "Monday, Jan 4, 5:00 PM" */
export const sessionWhen = (s: Pick<PublicSession, "startsAt">, tz: string) => fmt(s.startsAt, "EEEE, MMM d, h:mm a", tz);

export function requestLabel(kind: ServiceKind): string {
  if (kind === "assessment") return "Request this time";
  if (kind === "camp") return "Ask about this camp";
  if (kind === "event") return "Ask about this event";
  return "Ask to try it";
}

/** What a new family asked for, as kept on the lead (`inquiry.requestedSession`). */
export type RequestedSession = { id: string; title: string; startsAt: string; kind: ServiceKind; locationName: string | null; fullWhenAsked: boolean };

export function requestedSessionOf(inquiry: Record<string, unknown> | null | undefined): RequestedSession | null {
  const r = inquiry?.requestedSession as Partial<RequestedSession> | null | undefined;
  if (!r || typeof r.id !== "string" || typeof r.title !== "string" || typeof r.startsAt !== "string" || Number.isNaN(Date.parse(r.startsAt))) return null;
  return { id: r.id, title: r.title, startsAt: r.startsAt, kind: r.kind ?? "class", locationName: r.locationName ?? null, fullWhenAsked: r.fullWhenAsked === true };
}

/** Whether the read-only schedule may be shown inside another website. Off until an owner turns it on. */
export const embedEnabled = (settings: Record<string, unknown> | null | undefined) => (settings?.publicSchedule as { embed?: unknown } | undefined)?.embed === true;

export async function setEmbedEnabled(tx: Tx, v: Viewer, on: boolean) {
  assertCan(v, "settings.manage");
  const [org] = await tx.select({ settings: organizations.settings }).from(organizations).where(eq(organizations.id, v.orgId)).for("update");
  const before = embedEnabled(org.settings);
  if (before === on) return;
  await tx
    .update(organizations)
    .set({ settings: { ...org.settings, publicSchedule: { ...((org.settings?.publicSchedule as object) ?? {}), embed: on } } })
    .where(eq(organizations.id, v.orgId));
  await audit(tx, { orgId: v.orgId, actorUserId: v.userId, actorRole: v.role }, "org.public_schedule_embed", "organization", v.orgId, {
    summary: on ? "Schedule can be shown on other websites" : "Schedule can no longer be shown on other websites",
    before: { embed: before },
    after: { embed: on },
  });
}

/** The code to paste into the gym's website. */
export const embedSnippet = (appUrl: string) =>
  `<iframe src="${appUrl.replace(/\/+$/, "")}/embed/classes" title="Class schedule" width="100%" height="700" style="border:0" loading="lazy"></iframe>`;
