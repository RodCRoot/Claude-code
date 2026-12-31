import Link from "next/link";
import { redirect } from "next/navigation";
import { ActionForm, SubmitButton } from "@/components/forms";
import { PeopleTabs } from "@/components/people-tabs";
import { PersonPicker } from "@/components/person-lookup";
import { buttonClass, Callout, Card, CardBody, CardHeader, Field, PageHeader } from "@/components/ui";
import { db } from "@/db";
import { UserError } from "@/lib/actions";
import { requireStaff } from "@/lib/auth/viewer";
import { isAdmin } from "@/lib/authz/policy";
import { likelyDuplicates, previewMerge, type MergeResult } from "@/lib/people/merge";
import { getPersonDetail } from "@/lib/people/queries";
import { fmtDate } from "@/lib/time";
import { mergePeopleAction } from "../actions";

export const metadata = { title: "Merge duplicates" };

/** What moved, in the words staff use. Everything else is counted together. */
const WORDS: Record<string, string> = {
  bookings: "visits and bookings",
  memberships: "memberships",
  credit_buckets: "credit packs",
  form_requests: "forms and waivers",
  guardianships: "family links",
  payer_authorizations: "billing accounts",
  invoice_lines: "bill lines",
  zp_bills: "old Zen Planner bills",
  workouts: "workouts",
  test_sessions: "test results",
  metric_values: "measurements",
  notes: "notes",
  tasks: "tasks",
  messages: "messages",
  coach_assignments: "coaches",
  group_members: "groups",
  person_tags: "tags",
  leads: "leads",
};
const FIELD: Record<string, string> = { preferredName: "preferred name", dateOfBirth: "birthday", email: "email", phone: "phone" };

export default async function MergePage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const v = await requireStaff();
  if (!isAdmin(v)) redirect("/denied");
  const { keep, dup } = await searchParams;
  const id = (s?: string) => (/^[0-9a-f-]{36}$/i.test(s ?? "") ? s! : null);
  const [k, d] = await Promise.all([id(keep) ? getPersonDetail(db, v, keep!) : null, id(dup) ? getPersonDetail(db, v, dup!) : null]);
  const picked = (x: typeof k) => (x ? [{ id: x.person.id, label: `${x.person.firstName} ${x.person.lastName}` }] : []);
  let plan: MergeResult | null = null;
  let problem: string | null = null;
  if (k && d) {
    try {
      plan = await previewMerge(db, v, k.person.id, d.person.id);
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      problem = e.message;
    }
  }
  const pairs = k || d ? [] : await likelyDuplicates(db, v);
  const known = plan ? Object.entries(plan.moved).filter(([t]) => WORDS[t]) : [];
  const other = plan ? Object.entries(plan.moved).filter(([t]) => !WORDS[t]).reduce((s, [, n]) => s + n, 0) : 0;
  return (
    <>
      <PageHeader kicker="People" title="Merge duplicates" description="Two records for one person become one. Everything on the duplicate moves to the record you keep." />
      <PeopleTabs current="directory" showRequests />
      <div className="grid gap-5 lg:grid-cols-2">
        <Card>
          <CardHeader title="Choose the two records" />
          <CardBody>
            <form method="get" key={`${keep}-${dup}`} className="space-y-3">
              <Field label="Keep this record" htmlFor="m-keep">
                <PersonPicker id="m-keep" name="keep" kind="people" required initial={picked(k)} />
              </Field>
              <Field label="Duplicate to fold in" htmlFor="m-dup">
                <PersonPicker id="m-dup" name="dup" kind="people" required initial={picked(d)} />
              </Field>
              <div className="flex flex-wrap gap-2">
                <button type="submit" className={buttonClass(plan ? "secondary" : "primary", "md", "min-h-11")}>
                  Compare
                </button>
                {k && d ? (
                  <Link href={`/people/merge?keep=${d.person.id}&dup=${k.person.id}`} className={buttonClass("secondary", "md", "min-h-11")}>
                    Swap them
                  </Link>
                ) : null}
              </div>
            </form>
          </CardBody>
        </Card>
        {k || d ? (
          <Card>
            <CardHeader title="Side by side" />
            <CardBody>
              <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="The two records">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left">
                      <th scope="col" className="py-1.5 pr-3 font-semibold text-ink-3"><span className="sr-only">Detail</span></th>
                      <th scope="col" className="py-1.5 pr-3 font-semibold">Keep</th>
                      <th scope="col" className="py-1.5 font-semibold">Duplicate</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ROWS.map(([label, get]) => (
                      <tr key={label} className="border-t border-edge align-top">
                        <th scope="row" className="py-1.5 pr-3 text-left font-normal text-ink-3">{label}</th>
                        <td className="py-1.5 pr-3 break-words">{k ? get(k) || "none" : ""}</td>
                        <td className="py-1.5 break-words">{d ? get(d) || "none" : ""}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </CardBody>
          </Card>
        ) : (
          <Card>
            <CardHeader title="Likely duplicates" />
            <CardBody>
              {pairs.length === 0 ? <p className="text-sm text-ink-3">None found. This looks for the same name with the same birthday, email or phone.</p> : null}
              <ul className="divide-y divide-edge">
                {pairs.map((p) => (
                  <li key={p.a + p.b} className="flex items-center justify-between gap-3 py-2 text-sm">
                    <span>
                      <span className="font-semibold">{p.aName}</span>
                      <span className="block text-ink-3">{p.why}</span>
                    </span>
                    <Link href={`/people/merge?keep=${p.a}&dup=${p.b}`} className={buttonClass("secondary", "sm")}>
                      Compare<span className="sr-only"> {p.aName}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </CardBody>
          </Card>
        )}
        {problem ? (
          <Callout tone="bad" className="lg:col-span-2">
            {problem}
          </Callout>
        ) : null}
        {plan ? (
          <Card className="lg:col-span-2">
            <CardHeader title="What will happen" kicker="Nothing has changed yet" />
            <CardBody className="space-y-3 text-sm">
              <ul className="list-disc space-y-1 pl-5">
                {known.map(([t, n]) => (
                  <li key={t}>
                    {n.toLocaleString("en-US")} {WORDS[t]} move over
                  </li>
                ))}
                {other ? <li>{other.toLocaleString("en-US")} other records move over</li> : null}
                {plan.filled.length ? <li>The kept record gains: {plan.filled.map((f) => FIELD[f]).join(", ")}</li> : null}
                <li>The duplicate is archived. Old links to it open the kept record.</li>
              </ul>
              {plan.notes.map((n) => (
                <Callout key={n} tone="warn">
                  {n}
                </Callout>
              ))}
              <p>Parents and coaches of either record will see everything on the kept one. There is no undo button.</p>
              <ActionForm action={mergePeopleAction}>
                <input type="hidden" name="keep" value={k!.person.id} />
                <input type="hidden" name="dup" value={d!.person.id} />
                <SubmitButton variant="danger" pendingText="Merging…" confirm={`Merge the duplicate into ${plan.keepName}? This cannot be undone.`}>
                  Merge into {plan.keepName}
                </SubmitButton>
              </ActionForm>
            </CardBody>
          </Card>
        ) : null}
      </div>
    </>
  );
}

type Detail = NonNullable<Awaited<ReturnType<typeof getPersonDetail>>>;
const ROWS: [string, (d: Detail) => string | null | undefined][] = [
  ["Name", (d) => `${d.person.firstName} ${d.person.lastName}`],
  ["Birthday", (d) => (d.person.dateOfBirth ? fmtDate(d.person.dateOfBirth) : null)],
  ["Email", (d) => d.person.email],
  ["Phone", (d) => d.person.phone],
  ["Status", (d) => d.person.status],
  ["Athlete", (d) => (d.athlete ? (d.athlete.active ? "yes" : "inactive") : "no")],
  ["Guardians", (d) => d.guardians.map((g) => `${g.guardian.firstName} ${g.guardian.lastName}`).join(", ")],
  ["Groups", (d) => d.groups.map((g) => g.name).join(", ")],
  ["Added", (d) => fmtDate(d.person.createdAt.toISOString().slice(0, 10))],
];
