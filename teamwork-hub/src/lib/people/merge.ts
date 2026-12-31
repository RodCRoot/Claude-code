import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { DB, Tx } from "@/db";
import { athletes, commPreferences, externalIds, people, users } from "@/db/schema";
import { UserError } from "@/lib/actions";
import { audit } from "@/lib/audit";
import { AuthzError, isAdmin, type Viewer } from "@/lib/authz/policy";
import { logConsentEvent } from "@/lib/messaging/preferences";

/**
 * Two records for one real person become one. Everything on the duplicate moves to the record that is
 * kept; the duplicate is archived with a pointer, never deleted. Owner and admin only: it widens who can
 * see what (a parent of one record sees the other's history), and there is no undo button.
 *
 * Every column that points at a person or an athlete is listed here with what to do. The test compares
 * this list with the database, so a new table cannot be forgotten.
 *
 *  move    everything moves. Where the kept record already has the same thing (both in one group, both
 *          in one past class), the duplicate's copy stays on the archived record.
 *  live    like move, but a clash means both are holding something real (a spot, a sign-up): stop and say so.
 *  frozen  the database refuses changes to these rows. They stay on the archived record as history.
 *  consent like frozen, but the app reads them to decide what may be shown in public: refuse the merge.
 *  own     handled by name below.
 */
type Rule = "move" | "live" | "frozen" | "consent" | "own";
export const MERGE_RULES: { athletes: Record<string, Rule>; people: Record<string, Rule> } = {
  athletes: {
    "activity_sessions.athlete_id": "move",
    "alumni.athlete_id": "move",
    "anywhere_after_checks.athlete_id": "move",
    "anywhere_assignments.athlete_id": "move",
    "anywhere_calendar_links.athlete_id": "move",
    "anywhere_completions.athlete_id": "move",
    "anywhere_season_events.athlete_id": "move",
    "anywhere_seasons.athlete_id": "move",
    "anywhere_sport_logs.athlete_id": "move",
    "anywhere_training_targets.athlete_id": "move",
    "athlete_badges.athlete_id": "move",
    "athlete_checkin_pins.athlete_id": "move",
    "athlete_goals.athlete_id": "move",
    "athlete_school_calendars.athlete_id": "move",
    "athlete_school_periods.athlete_id": "move",
    "body_region_reports.athlete_id": "move",
    "bookings.athlete_id": "live",
    "checkin_kiosk_passes.athlete_id": "move",
    "coach_assignments.athlete_id": "move",
    "community_challenge_completions.athlete_id": "move",
    "community_display_prefs.athlete_id": "own",
    "community_shoutouts.athlete_id": "move",
    "competition_team_athletes.athlete_id": "move",
    "credit_buckets.athlete_id": "move",
    "credit_ledger.athlete_id": "move",
    "device_connections.athlete_id": "move",
    "device_pairing_codes.athlete_id": "move",
    "device_workouts.athlete_id": "move",
    "event_registrations.athlete_id": "live",
    "event_waitlist_entries.athlete_id": "live",
    "form_requests.athlete_id": "move",
    "goals.athlete_id": "move",
    "group_members.athlete_id": "move",
    "guardianships.athlete_id": "move",
    "habit_assignments.athlete_id": "move",
    "habit_checkins.athlete_id": "move",
    "invoice_lines.athlete_id": "move",
    "journey_steps.athlete_id": "move",
    "journeys.athlete_id": "move",
    "kpi_targets.athlete_id": "move",
    "leads.converted_athlete_id": "move",
    "maxes.athlete_id": "move",
    "member_request_athletes.athlete_id": "move",
    "memberships.athlete_id": "move",
    "metric_values.athlete_id": "move",
    "monthly_recaps.athlete_id": "frozen",
    "movement_screens.athlete_id": "move",
    "news_negatives.athlete_id": "move",
    "news_watch_athletes.athlete_id": "own",
    "news_watch_events.athlete_id": "consent",
    "offer_dismissals.athlete_id": "move",
    "offer_events.athlete_id": "move",
    "payer_beneficiaries.athlete_id": "move",
    "person_skills.athlete_id": "move",
    "program_assignments.athlete_id": "move",
    "progress_reports.athlete_id": "move",
    "questionnaire_responses.athlete_id": "move",
    "referral_rewards.athlete_id": "move",
    "referrals.converted_athlete_id": "move",
    "retention_actions.athlete_id": "move",
    "session_checkins.athlete_id": "move",
    "session_feedback.athlete_id": "move",
    "set_logs.athlete_id": "move",
    "shop_orders.athlete_id": "move",
    "showcase_consents.athlete_id": "consent",
    "showcases.athlete_id": "move",
    "signup_flows.athlete_id": "live",
    "test_sessions.athlete_id": "move",
    "threads.athlete_id": "move",
    "training_plan_blocks.athlete_id": "move",
    "trial_passes.athlete_id": "move",
    "vbt_max_dismissals.athlete_id": "move",
    "vbt_readings.athlete_id": "move",
    "wearable_observations.athlete_id": "move",
    "win_consent_events.athlete_id": "consent",
    "win_leads.athlete_id": "move",
    "wins.athlete_id": "move",
    "workouts.athlete_id": "move",
    "xp_events.athlete_id": "frozen",
    "zp_bills.athlete_id": "move",
  },
  people: {
    "alerts.person_id": "move",
    "archived_documents.person_id": "move",
    "athletes.person_id": "own",
    "campaign_recipients.person_id": "move",
    "comm_consent_events.person_id": "frozen",
    "comm_preferences.person_id": "own",
    "form_requests.subject_person_id": "own",
    "guardianships.guardian_person_id": "move",
    "household_members.person_id": "move",
    "import_rows.match_person_id": "move",
    "inbound_messages.matched_person_id": "move",
    "leads.contact_person_id": "move",
    "leads.person_id": "move",
    "member_requests.requester_person_id": "move",
    "message_deliveries.recipient_person_id": "move",
    "messages.sender_person_id": "move",
    "news_watch_events.actor_person_id": "frozen",
    "notes.subject_person_id": "move",
    "payer_authorizations.person_id": "move",
    "person_tags.person_id": "move",
    "phone_calls.matched_person_id": "move",
    "showcase_consents.actor_person_id": "frozen",
    "signatures.signer_person_id": "frozen",
    "signer_step_up_challenges.signer_person_id": "move",
    "stored_objects.owner_person_id": "move",
    "tasks.related_person_id": "move",
    "thread_participants.person_id": "move",
    "trial_passes.person_id": "move",
    "users.person_id": "own",
    "win_consent_events.actor_person_id": "frozen",
    "zp_bills.person_id": "move",
    "zp_person_details.person_id": "move",
    "zp_person_health.person_id": "move",
  },
};

const LIVE_CLASH: Record<string, string> = {
  bookings: "Both are booked into the same class. Cancel one of the bookings first.",
  event_registrations: "Both are registered for the same camp or clinic. Cancel one registration first.",
  event_waitlist_entries: "Both are on the waitlist for the same camp or clinic. Remove one first.",
  signup_flows: "Both have a membership sign-up in progress. Finish or cancel one first.",
};
/** A leftover row that still matters today. Two visits recorded in one past class do not. */
const STILL_LIVE: Record<string, string> = { bookings: "t.status in ('booked','waitlisted')", event_registrations: "t.status in ('held','confirmed')", event_waitlist_entries: "t.status in ('waiting','offered')", signup_flows: "t.status = 'open'" };

const isUnique = (e: unknown) => {
  const x = e as { code?: string; cause?: { code?: string } };
  return (x.code ?? x.cause?.code) === "23505";
};

/** Points `table.column` rows at the kept record. Returns the ids moved and how many stayed because it already has the same. */
async function repoint(tx: Tx, key: string, from: string, to: string) {
  const [table, column] = key.split(".");
  const t = sql.identifier(table);
  const c = sql.identifier(column);
  const ids = (rows: Record<string, unknown>[]) => rows.map((r) => (r.id as string | null) ?? "");
  try {
    const all = await tx.transaction((sp) => sp.execute(sql`update ${t} as x set ${c} = ${to} where x.${c} = ${from} returning to_jsonb(x)->>'id' as id`));
    return { moved: ids(all.rows), left: 0 };
  } catch (e) {
    if (!isUnique(e)) throw e;
  }
  const moved: string[] = [];
  let left = 0;
  for (const r of (await tx.execute(sql`select ctid::text as at from ${t} as x where x.${c} = ${from}`)).rows) {
    try {
      const one = await tx.transaction((sp) => sp.execute(sql`update ${t} as x set ${c} = ${to} where x.ctid = ${r.at}::tid returning to_jsonb(x)->>'id' as id`));
      moved.push(...ids(one.rows));
    } catch (e) {
      if (!isUnique(e)) throw e;
      left++;
    }
  }
  return { moved, left };
}

export type MergeResult = { keepName: string; dupName: string; moved: Record<string, number>; left: Record<string, number>; filled: string[]; notes: string[] };

/** Moves everything from `dupId` to `keepId`. Both must be current records of this organization. */
export async function mergePeople(tx: Tx, v: Viewer, keepId: string, dupId: string): Promise<MergeResult> {
  if (!isAdmin(v)) throw new AuthzError("Only an owner or admin can merge people.");
  if (![keepId, dupId].every((id) => z.uuid().safeParse(id).success)) throw new UserError("Choose two people.");
  if (keepId === dupId) throw new UserError("That is the same record twice. Choose two different ones.");
  const load = async (id: string) => (await tx.select().from(people).where(and(eq(people.id, id), eq(people.orgId, v.orgId), isNull(people.archivedAt))).for("update"))[0];
  const first = await load(keepId < dupId ? keepId : dupId); // always the same lock order
  const second = await load(keepId < dupId ? dupId : keepId);
  if (!first || !second) throw new UserError("One of those records is gone. It may have been merged already.");
  const [keep, dup] = first.id === keepId ? [first, second] : [second, first];
  const name = (p: typeof keep) => `${p.firstName} ${p.lastName}`;
  if (keep.dateOfBirth && dup.dateOfBirth && keep.dateOfBirth !== dup.dateOfBirth) throw new UserError("Their birthdays differ, so these look like two people. If one birthday is a typo, correct it first.");

  const athleteOf = async (personId: string) => (await tx.select().from(athletes).where(eq(athletes.personId, personId)).for("update"))[0];
  const keepA = await athleteOf(keep.id);
  const dupA = await athleteOf(dup.id);
  const related = await tx.execute(sql`select 1 from guardianships where (guardian_person_id = ${keep.id} and athlete_id = ${dupA?.id ?? null}) or (guardian_person_id = ${dup.id} and athlete_id = ${keepA?.id ?? null}) limit 1`);
  if (related.rows.length) throw new UserError("One of these is the other's parent or guardian, so they are two people.");

  const login = async (personId: string) => (await tx.select({ id: users.id, disabledAt: users.disabledAt }).from(users).where(eq(users.personId, personId)))[0];
  const keepU = await login(keep.id);
  const dupU = await login(dup.id);
  if (keepU && dupU && !dupU.disabledAt) throw new UserError(keepU.disabledAt ? "The other record has the working login. Swap them and keep that one." : "Both have a working login. Turn one off in Settings > Users first.");

  const moved: Record<string, string[]> = {};
  const left: Record<string, number> = {};
  const notes: string[] = [];
  const put = async (key: string, from: string, to: string) => {
    const r = await repoint(tx, key, from, to);
    const table = key.split(".")[0];
    if (r.moved.length) moved[key] = r.moved;
    if (r.left) left[table] = (left[table] ?? 0) + r.left;
    return r;
  };

  if (dupU && !keepU) await put("users.person_id", dup.id, keep.id);

  // The athlete record itself moves when only the duplicate has one. Otherwise its rows do.
  if (dupA && !keepA) await put("athletes.person_id", dup.id, keep.id);
  else if (dupA && keepA) {
    for (const [key, rule] of Object.entries(MERGE_RULES.athletes)) {
      const [table, column] = key.split(".");
      if (rule === "consent") {
        const any = await tx.execute(sql`select 1 from ${sql.identifier(table)} where ${sql.identifier(column)} = ${dupA.id} limit 1`);
        if (any.rows.length) throw new UserError("The duplicate has public sharing choices on file (a showcase, a win or news). Swap them and keep that record.");
      } else if (rule === "move" || rule === "live") {
        const r = await put(key, dupA.id, keepA.id);
        if (rule === "live" && r.left && (await tx.execute(sql`select 1 from ${sql.identifier(table)} t where t.${sql.identifier(column)} = ${dupA.id} and ${sql.raw(STILL_LIVE[table])} limit 1`)).rows.length) throw new UserError(LIVE_CLASH[table]);
      }
    }
    // Public display choices are never carried over: the kept record's own choices stand.
    const blank = (["sport", "position", "gradYear", "school", "level", "bodyMassKg"] as const).filter((k) => keepA[k] == null && dupA[k] != null);
    const set = { ...Object.fromEntries(blank.map((k) => [k, dupA[k]])), ...(dupA.active && !keepA.active ? { active: true, inactiveReason: null } : {}) };
    if (Object.keys(set).length) await tx.update(athletes).set(set).where(eq(athletes.id, keepA.id));
    await tx.update(athletes).set({ active: false, inactiveReason: "Merged into another record" }).where(eq(athletes.id, dupA.id));
    await tx.update(externalIds).set({ localId: keepA.id }).where(and(eq(externalIds.orgId, v.orgId), eq(externalIds.localEntityType, "athlete"), eq(externalIds.localId, dupA.id)));
    const active = await tx.execute(sql`select count(*)::int as n from memberships where athlete_id = ${keepA.id} and status in ('active','trialing','past_due','on_hold')`);
    if (Number(active.rows[0].n) > 1) notes.push("They now have more than one current membership. Check whether one should end.");
    if ((await tx.execute(sql`select 1 from xp_events where athlete_id = ${dupA.id} limit 1`)).rows.length) notes.push("Points the duplicate earned stay on the archived record.");
  }

  for (const [key, rule] of Object.entries(MERGE_RULES.people)) if (rule === "move") await put(key, dup.id, keep.id);
  if (left.zp_person_health) notes.push("Both have health details from Zen Planner. The kept record's details stay; compare them first if one has an allergy or condition the other does not.");

  // A signature seals the form to the record it was signed on, so signed forms keep that name and only their athlete changes.
  const forms = await tx.execute(sql`update form_requests r set subject_person_id = ${keep.id} where r.subject_person_id = ${dup.id} and not exists (select 1 from signatures s where s.form_request_id = r.id) returning r.id`);
  if (forms.rows.length) moved["form_requests.subject_person_id"] = forms.rows.map((r) => r.id as string);
  const athleteId = keepA?.id ?? dupA?.id;
  if (athleteId) await tx.execute(sql`update form_requests set athlete_id = ${athleteId} where subject_person_id = ${dup.id} and athlete_id is null`);

  // Texting and email consent: an opt-out on either record wins.
  const prefs = await tx.select().from(commPreferences).where(eq(commPreferences.personId, keep.id));
  for (const d of await tx.select().from(commPreferences).where(eq(commPreferences.personId, dup.id))) {
    const k = prefs.find((p) => p.channel === d.channel);
    const wins = !k || (d.consent === "opted_out" && k.consent !== "opted_out") || (k.consent === "unknown" && d.consent !== "unknown");
    if (!wins) continue;
    const consentSource = `${d.consentSource ?? "duplicate record"} (via merge)`;
    const values = { consent: d.consent, consentSource, capturedAt: d.capturedAt };
    if (k) await tx.update(commPreferences).set(values).where(eq(commPreferences.id, k.id));
    else await tx.insert(commPreferences).values({ orgId: v.orgId, personId: keep.id, channel: d.channel, quietStartLocal: d.quietStartLocal, quietEndLocal: d.quietEndLocal, ...values });
    await logConsentEvent(tx, { orgId: v.orgId, personId: keep.id, channel: d.channel, consent: d.consent, source: "staff", detail: consentSource, actorUserId: v.userId, now: new Date() });
  }

  // Future imports find the kept record by the same outside ids.
  await tx.update(externalIds).set({ localId: keep.id }).where(and(eq(externalIds.orgId, v.orgId), eq(externalIds.localEntityType, "person"), eq(externalIds.localId, dup.id)));

  const blanks = (["preferredName", "dateOfBirth", "email", "phone"] as const).filter((k) => !keep[k] && dup[k]);
  const own = Object.fromEntries(Object.entries(keep.customFields as Record<string, unknown>).filter(([, x]) => x != null && x !== ""));
  await tx
    .update(people)
    .set({
      ...Object.fromEntries(blanks.map((k) => [k, dup[k]])),
      customFields: { ...(dup.customFields as Record<string, unknown>), ...own },
      ...(dup.status === "active" && keep.status !== "active" ? { status: "active" as const } : {}),
      updatedAt: new Date(),
    })
    .where(eq(people.id, keep.id));
  await tx
    .update(people)
    .set({ status: "archived", archivedAt: new Date(), updatedAt: new Date(), customFields: { ...(dup.customFields as Record<string, unknown>), mergedIntoPersonId: keep.id } })
    .where(eq(people.id, dup.id));

  // Row ids, so a wrong merge can be taken apart by hand.
  await audit(tx, { orgId: v.orgId, actorUserId: v.userId, actorRole: v.role }, "person.merge", "person", keep.id, {
    summary: `Merged a duplicate record for ${name(keep)}`,
    before: { duplicatePersonId: dup.id, duplicateAthleteId: dupA?.id ?? null, keptAthleteId: keepA?.id ?? null },
    after: { moved, left, filled: blanks },
  });
  const count: Record<string, number> = {};
  for (const [key, ids] of Object.entries(moved)) count[key.split(".")[0]] = (count[key.split(".")[0]] ?? 0) + ids.length;
  return { keepName: name(keep), dupName: name(dup), moved: count, left, filled: blanks, notes };
}

class Rollback extends Error {
  constructor(readonly result: MergeResult) {
    super("preview");
  }
}

/** Runs the real merge and rolls it back, so the preview cannot disagree with what happens. */
export async function previewMerge(db: DB, v: Viewer, keepId: string, dupId: string): Promise<MergeResult> {
  try {
    return await db.transaction(async (tx) => {
      throw new Rollback(await mergePeople(tx, v, keepId, dupId));
    });
  } catch (e) {
    if (e instanceof Rollback) return e.result;
    throw e;
  }
}

/** Where a merged record went, for old links and bookmarks. */
export async function mergedInto(tx: Tx, orgId: string, personId: string): Promise<string | null> {
  let id = personId;
  for (let i = 0; i < 5; i++) {
    const [p] = z.uuid().safeParse(id).success ? await tx.select({ to: sql<string | null>`${people.customFields} ->> 'mergedIntoPersonId'` }).from(people).where(and(eq(people.id, id), eq(people.orgId, orgId))) : [];
    if (!p?.to) break;
    id = p.to;
  }
  return id === personId ? null : id;
}

export type DuplicatePair = { a: string; b: string; aName: string; bName: string; why: string };

/**
 * Records that look like one person: the same name, plus the same birthday, email or phone, and never
 * two different birthdays. Pairs where one is the other's guardian are left out.
 */
export async function likelyDuplicates(tx: Tx, v: Viewer, limit = 50): Promise<DuplicatePair[]> {
  if (!isAdmin(v)) throw new AuthzError();
  const res = await tx.execute(sql`
    with p as (
      select id, created_at, first_name || ' ' || last_name as name, lower(regexp_replace(first_name || last_name, '[^[:alnum:]]', '', 'g')) as k,
        date_of_birth as dob, lower(nullif(email, '')) as email, nullif(right(regexp_replace(coalesce(phone, ''), '\\D', '', 'g'), 10), '') as phone
      from people where org_id = ${v.orgId} and archived_at is null)
    select a.id as a, b.id as b, a.name as a_name, b.name as b_name,
      concat_ws(', ', 'same name', case when a.dob = b.dob then 'same birthday' end, case when a.email = b.email then 'same email' end, case when a.phone = b.phone then 'same phone' end) as why
    from p a join p b on a.k = b.k and a.k <> '' and (a.created_at, a.id) < (b.created_at, b.id)
    where (a.dob = b.dob or a.email = b.email or a.phone = b.phone) and (a.dob is null or b.dob is null or a.dob = b.dob)
      and not exists (select 1 from guardianships g join athletes x on x.id = g.athlete_id where (g.guardian_person_id = a.id and x.person_id = b.id) or (g.guardian_person_id = b.id and x.person_id = a.id))
    order by a.name, a.id limit ${limit}`);
  return res.rows.map((r) => ({ a: r.a as string, b: r.b as string, aName: r.a_name as string, bName: r.b_name as string, why: r.why as string }));
}
