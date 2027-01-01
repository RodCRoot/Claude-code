import { createHmac, timingSafeEqual } from "node:crypto";
import { and, asc, eq, gte, inArray, lt, ne } from "drizzle-orm";
import type { Tx } from "@/db";
import { athletes, bookings, people, scheduleSessions } from "@/db/schema";
import { UserError } from "@/lib/actions";
import { AuthzError, accessibleAthleteIds, athleteCapabilities, can, type Viewer } from "@/lib/authz/policy";
import { env } from "@/lib/env";
import { boundLocationId } from "@/lib/locations";
import { localDayBounds, todayLocal } from "@/lib/time";
import { markAttendance } from "./booking";
import { orgTimezone } from "./common";

/**
 * Check in from your own phone by scanning the code on the front-desk screen.
 *
 * The code is a link that is good for DOOR_CODE_MINUTES and is replaced on screen every couple of
 * minutes, so a photo of it from last week does nothing. It proves only "someone near the kiosk just
 * scanned this": the person still signs in, and sees and checks in only athletes they may book for.
 */
export const DOOR_CODE_MINUTES = 15;
const OPENS_MINUTES_BEFORE = 60;

const mac = (orgId: string, minute: number, loc: string) => createHmac("sha256", env().SESSION_SECRET).update(`door:${orgId}:${minute}:${loc}`).digest("base64url").slice(0, 24);

/** The code for a kiosk screen. A kiosk tied to a location makes codes for that location only. */
export async function doorCode(tx: Tx, v: Viewer, now = new Date()): Promise<string> {
  if (!can(v, "schedule.checkin")) throw new AuthzError();
  const loc = (v.role === "kiosk" ? await boundLocationId(tx, v) : null) ?? "any";
  const minute = Math.floor(now.getTime() / 60_000);
  return `${minute.toString(36)}.${loc}.${mac(v.orgId, minute, loc)}`;
}

/** null when the code is wrong, from another gym, or too old. */
export function readDoorCode(orgId: string, code: string, now = new Date()): { locationId: string | null } | null {
  const m = /^([0-9a-z]{1,8})\.(any|[0-9a-f-]{36})\.([A-Za-z0-9_-]{24})$/.exec(code);
  if (!m) return null;
  const minute = parseInt(m[1], 36);
  const age = Math.floor(now.getTime() / 60_000) - minute;
  if (age < -1 || age > DOOR_CODE_MINUTES) return null;
  if (!timingSafeEqual(Buffer.from(m[3]), Buffer.from(mac(orgId, minute, m[2])))) return null;
  return { locationId: m[2] === "any" ? null : m[2] };
}

export type DoorBooking = { bookingId: string; name: string; title: string; startsAt: Date; endsAt: Date; state: "open" | "in" | "early" | "over" };

/** Today's bookings for the athletes this person looks after, at the scanned location. */
export async function doorBookings(tx: Tx, v: Viewer, code: string, now = new Date()): Promise<DoorBooking[] | null> {
  const ok = readDoorCode(v.orgId, code, now);
  if (!ok) return null;
  const ids = await accessibleAthleteIds(tx, v, "booking.create");
  if (ids === "all" || !ids.length) return [];
  const tz = await orgTimezone(tx, v.orgId);
  const { start, end } = localDayBounds(todayLocal(tz, now), tz);
  const rows = await tx
    .select({ bookingId: bookings.id, status: bookings.status, first: people.firstName, title: scheduleSessions.title, startsAt: scheduleSessions.startsAt, endsAt: scheduleSessions.endsAt })
    .from(bookings)
    .innerJoin(scheduleSessions, eq(scheduleSessions.id, bookings.sessionId))
    .innerJoin(athletes, eq(athletes.id, bookings.athleteId))
    .innerJoin(people, eq(people.id, athletes.personId))
    .where(
      and(
        eq(bookings.orgId, v.orgId),
        inArray(bookings.athleteId, ids),
        inArray(bookings.status, ["booked", "attended"]),
        ne(scheduleSessions.status, "cancelled"),
        gte(scheduleSessions.startsAt, start),
        lt(scheduleSessions.startsAt, end),
        ok.locationId ? eq(scheduleSessions.locationId, ok.locationId) : undefined,
      ),
    )
    .orderBy(asc(scheduleSessions.startsAt), asc(people.firstName));
  return rows.map((r) => ({
    bookingId: r.bookingId,
    name: r.first,
    title: r.title,
    startsAt: r.startsAt,
    endsAt: r.endsAt,
    state: r.status === "attended" ? "in" : now > r.endsAt ? "over" : now.getTime() < r.startsAt.getTime() - OPENS_MINUTES_BEFORE * 60_000 ? "early" : "open",
  }));
}

export async function doorCheckIn(tx: Tx, v: Viewer, input: { code: string; bookingId: string; now?: Date }) {
  const now = input.now ?? new Date();
  const list = await doorBookings(tx, v, input.code, now);
  if (!list) throw new UserError("That code has run out. Scan the one on the screen again.");
  const b = list.find((x) => x.bookingId === input.bookingId);
  if (!b) throw new UserError("That booking isn't on today's list. Please see the front desk.");
  if (b.state === "in") return { changed: false };
  if (b.state !== "open") throw new UserError(b.state === "early" ? "Check-in opens an hour before the session." : "This session has ended. Please see the front desk.");
  const [row] = await tx.select({ athleteId: bookings.athleteId }).from(bookings).where(eq(bookings.id, b.bookingId));
  if (!(await athleteCapabilities(tx, v, row.athleteId)).has("booking.create")) throw new AuthzError();
  await markAttendance(tx, v, { bookingId: b.bookingId, outcome: "attended", method: "self", now }, { atTheDoor: true });
  return { changed: true };
}
