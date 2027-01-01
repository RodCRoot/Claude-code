import { sql, type SQL } from "drizzle-orm";
import type { Tx } from "@/db";
import { AuthzError, accessibleAthleteIds, isStaff, type Viewer } from "@/lib/authz/policy";

export type LookupKind = "people" | "athletes" | "contacts" | "payers" | "billable";
export type LookupHit = { id: string; label: string; detail: string; /** Set when the person is an athlete. */ athleteId: string | null; inactive: boolean };

/** Escape what LIKE treats as a wildcard, so "50%" looks for a percent sign. */
const like = (s: string) => s.replace(/[\\%_]/g, "\\$&");

/**
 * Type-ahead lookup behind the top search box and the person pickers. Every word must match the
 * start of a first, preferred or last name, so "jo smi" finds Jordan Smith. Office staff can also type
 * part of an email address or phone number. Coaches find their own athletes and those athletes'
 * guardians, by name only: matching on contact details would reveal them.
 *
 * `athletes` returns athlete ids, `payers` billing account ids, `billable` one line per athlete and
 * account that pays for them ("athleteId:payerAccountId"), the others person ids.
 */
export async function lookupPeople(tx: Tx, v: Viewer, input: { q: string; kind?: LookupKind; limit?: number }): Promise<LookupHit[]> {
  if (!isStaff(v)) throw new AuthzError();
  const kind = input.kind ?? "people";
  const coach = v.role === "coach";
  if ((kind === "payers" || kind === "billable") && coach) throw new AuthzError();
  const q = input.q.trim().slice(0, 80);
  const words = q.split(/\s+/).filter(Boolean).slice(0, 5);
  if (!words.length) return [];
  const scope = await accessibleAthleteIds(tx, v, "profile.read");
  if (scope !== "all" && !scope.length) return [];
  const limit = Math.min(Math.max(input.limit ?? 8, 1), 25);

  // Also inside a double-barrelled name: "vale" finds "Ortiz-Vale" and "De Vale".
  const starts = (col: SQL, w: string) => sql`(${col} ilike ${`${like(w)}%`} or ${col} ilike ${`% ${like(w)}%`} or ${col} ilike ${`%-${like(w)}%`})`;
  const byName = sql.join(words.map((w) => sql`(${starts(sql`p.first_name`, w)} or ${starts(sql`p.last_name`, w)} or ${starts(sql`p.preferred_name`, w)})`), sql` and `);
  const ways: SQL[] = [sql`(${byName})`];
  const digits = q.replace(/\D/g, "");
  if (!coach) {
    if (q.includes("@") || (words.length === 1 && q.length >= 3)) ways.push(sql`p.email ilike ${`%${like(q)}%`}`);
    if (digits.length >= 4 && /^[\d\s()+.-]+$/.test(q)) ways.push(sql`regexp_replace(p.phone, '\\D', '', 'g') like ${`%${digits}%`}`);
  }

  if (kind === "payers") {
    const rows = await tx.execute(sql`
      select pa.id, pa.name as label,
        (select string_agg(cp.first_name || ' ' || cp.last_name, ', ' order by cp.first_name) from payer_beneficiaries pb join athletes ca on ca.id = pb.athlete_id join people cp on cp.id = ca.person_id where pb.payer_account_id = pa.id) as detail
      from payer_accounts pa
      where pa.org_id = ${v.orgId} and (
        (${sql.join(words.map((w) => starts(sql`pa.name`, w)), sql` and `)})
        or exists (select 1 from payer_authorizations z join people p on p.id = z.person_id where z.payer_account_id = pa.id and (${sql.join(ways, sql` or `)}))
        or exists (select 1 from payer_beneficiaries pb join athletes a on a.id = pb.athlete_id join people p on p.id = a.person_id where pb.payer_account_id = pa.id and (${sql.join(ways, sql` or `)})))
      order by pa.name, pa.id limit ${limit}`);
    return (rows.rows as { id: string; label: string; detail: string | null }[]).map((r) => ({ id: r.id, label: r.label, detail: r.detail ? `Pays for ${r.detail}` : "No athletes linked", athleteId: null, inactive: false }));
  }

  if (kind === "billable") {
    const rows = await tx.execute(sql`
      select a.id as athlete_id, pa.id as payer_id, p.first_name || ' ' || p.last_name as label, pa.name as payer, a.active
      from payer_beneficiaries pb join payer_accounts pa on pa.id = pb.payer_account_id join athletes a on a.id = pb.athlete_id join people p on p.id = a.person_id
      where pa.org_id = ${v.orgId} and p.archived_at is null and ((${sql.join(ways, sql` or `)}) or (${sql.join(words.map((w) => starts(sql`pa.name`, w)), sql` and `)}))
      order by not a.active, p.last_name, p.first_name, pa.name, pa.id limit ${limit}`);
    return (rows.rows as { athlete_id: string; payer_id: string; label: string; payer: string; active: boolean }[]).map((r) => ({ id: `${r.athlete_id}:${r.payer_id}`, label: `${r.label}, paid by ${r.payer}`, detail: r.active ? "Athlete" : "Inactive athlete", athleteId: r.athlete_id, inactive: !r.active }));
  }

  const conds: SQL[] = [sql`p.org_id = ${v.orgId}`, sql`p.archived_at is null`, sql`(${sql.join(ways, sql` or `)})`];
  if (kind === "athletes") conds.push(sql`a.id is not null`);
  if (kind === "contacts")
    conds.push(sql`(a.id is not null or exists (select 1 from guardianships g where g.guardian_person_id = p.id and g.status = 'active') or exists (select 1 from payer_authorizations z where z.person_id = p.id))`);
  if (scope !== "all") {
    const list = sql.join(scope.map((id) => sql`${id}`), sql`, `);
    conds.push(sql`(a.id in (${list}) or exists (select 1 from guardianships g where g.guardian_person_id = p.id and g.status = 'active' and g.athlete_id in (${list})))`);
  }
  const wards = scope === "all" ? sql`` : sql`and g.athlete_id in (${sql.join(scope.map((id) => sql`${id}`), sql`, `)})`;
  const rows = await tx.execute(sql`
    select p.id, p.first_name, p.last_name, p.preferred_name, p.status, a.id as athlete_id, a.active, a.sport,
      (select string_agg(cp.first_name, ', ' order by cp.first_name) from guardianships g join athletes ca on ca.id = g.athlete_id join people cp on cp.id = ca.person_id where g.guardian_person_id = p.id and g.status = 'active' ${wards}) as children,
      (select string_agg(gp.first_name || ' ' || gp.last_name, ', ' order by gp.first_name) from guardianships g join people gp on gp.id = g.guardian_person_id where g.athlete_id = a.id and g.status = 'active') as guardians,
      exists (select 1 from users u where u.person_id = p.id and u.role in ('owner','admin','operations','coach')) as staff
    from people p left join athletes a on a.person_id = p.id
    where ${sql.join(conds, sql` and `)}
    order by (a.id is not null and not a.active), (p.last_name ilike ${`${like(words[words.length - 1])}%`}) desc, p.last_name, p.first_name, p.id
    limit ${limit}`);
  type Row = { id: string; first_name: string; last_name: string; preferred_name: string | null; status: string; athlete_id: string | null; active: boolean | null; sport: string | null; children: string | null; guardians: string | null; staff: boolean };
  return (rows.rows as Row[]).map((r) => {
    const inactive = r.athlete_id ? r.active === false : r.status === "inactive";
    const what = [
      inactive ? "Inactive" : null,
      r.athlete_id ? "Athlete" : r.staff ? "Staff" : r.status === "lead" || r.status === "prospect" ? "Lead" : null,
      r.athlete_id ? r.sport : null,
      r.children ? `Parent of ${r.children}` : null,
      r.athlete_id && r.guardians ? `Parents: ${r.guardians}` : null,
    ].filter(Boolean);
    const nick = r.preferred_name && r.preferred_name !== r.first_name ? ` "${r.preferred_name}"` : "";
    return { id: kind === "athletes" ? r.athlete_id! : r.id, label: `${r.first_name}${nick} ${r.last_name}`, detail: what.join(" · ") || "Contact", athleteId: r.athlete_id, inactive };
  });
}
