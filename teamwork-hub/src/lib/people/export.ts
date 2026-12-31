import { asc, eq, sql } from "drizzle-orm";
import type { Tx } from "@/db";
import { athletes, people } from "@/db/schema";
import { assertCan, type Viewer } from "@/lib/authz/policy";
import { toCsv } from "@/lib/training/reports";
import { peopleWhere, type PeopleFilter } from "./queries";

/** Everyone a People filter matches, one row each. No health, payment or note data. */
export async function peopleCsv(tx: Tx, v: Viewer, f: PeopleFilter) {
  assertCan(v, "people.manage");
  const where = await peopleWhere(tx, v, f);
  const list = (q: ReturnType<typeof sql>) => sql<string | null>`(${q})`;
  const rows = where
    ? await tx
        .select({
          first: people.firstName,
          last: people.lastName,
          email: people.email,
          phone: people.phone,
          dob: people.dateOfBirth,
          status: people.status,
          athlete: athletes.active,
          sport: athletes.sport,
          level: athletes.level,
          school: athletes.school,
          grad: athletes.gradYear,
          groups: list(sql`select string_agg(g.name, '; ' order by g.name) from group_members gm join groups g on g.id = gm.group_id where gm.athlete_id = ${sql.raw('"athletes"."id"')}`),
          tags: list(sql`select string_agg(t.name, '; ' order by t.name) from person_tags pt join tags t on t.id = pt.tag_id where pt.person_id = ${sql.raw('"people"."id"')}`),
          guardians: list(sql`select string_agg(concat_ws(' ', p.first_name, p.last_name, '<' || p.email || '>', p.phone), '; ' order by p.last_name) from guardianships gs join people p on p.id = gs.guardian_person_id where gs.athlete_id = ${sql.raw('"athletes"."id"')} and gs.status = 'active'`),
        })
        .from(people)
        .leftJoin(athletes, eq(athletes.personId, people.id))
        .where(where)
        .orderBy(asc(people.lastName), asc(people.firstName))
    : [];
  const header = ["First name", "Last name", "Email", "Phone", "Birthday", "Status", "Athlete", "Sport", "Level", "School", "Grad year", "Groups", "Tags", "Guardians"];
  return { count: rows.length, csv: toCsv(header, rows.map((r) => [r.first, r.last, r.email, r.phone, r.dob, r.status, r.athlete == null ? "" : r.athlete ? "active" : "inactive", r.sport, r.level, r.school, r.grad, r.groups, r.tags, r.guardians])) };
}
