import { redirect } from "next/navigation";
import { ActionForm, SubmitButton } from "@/components/forms";
import { buttonClass, Callout, Card, CardBody, CardHeader, Field, Input, PageHeader, Select } from "@/components/ui";
import { db } from "@/db";
import { UserError } from "@/lib/actions";
import { getOrg, requireStaff } from "@/lib/auth/viewer";
import { can } from "@/lib/authz/policy";
import { listLocations } from "@/lib/locations";
import { closureLabel, closuresBetween, previewClosure } from "@/lib/scheduling/closures";
import { DEFAULT_TZ, fmt, todayLocal } from "@/lib/time";
import { closeGymAction, reopenGymAction } from "../actions";
import { ScheduleTabs } from "../_components/calendar";

export const metadata = { title: "Close the gym" };

export default async function ClosuresPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const v = await requireStaff();
  if (!can(v, "schedule.manage")) redirect("/denied");
  const sp = await searchParams;
  const get = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : "");
  const tz = (await getOrg(v.orgId))?.timezone ?? DEFAULT_TZ;
  const today = todayLocal(tz);
  const input = { from: get("from"), to: get("to") || null, fromTime: get("fromTime") || null, locationId: get("locationId") || null };
  const reason = get("reason").slice(0, 120);
  const now = new Date();
  const [locs, closures] = await Promise.all([listLocations(db, v.orgId, { activeOnly: true }), closuresBetween(db, v.orgId, now, new Date(now.getTime() + 400 * 86_400_000))]);
  let plan: Awaited<ReturnType<typeof previewClosure>> | null = null;
  let problem: string | null = null;
  if (input.from) {
    try {
      plan = await previewClosure(db, v, input);
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      problem = e.message;
    }
  }
  return (
    <>
      <PageHeader kicker="Schedule" title="Close the gym" description="A snow day, a holiday, or closing early. Cancels every class in that time at once, returns the credits and tells the families." />
      <ScheduleTabs current="settings" staff manager />
      <div className="grid gap-5 lg:grid-cols-2">
        <div className="space-y-5">
          <Card>
            <CardHeader title="When are you closed?" />
            <CardBody>
              <form method="get" className="grid gap-3 sm:grid-cols-2">
                <Field label="Day" htmlFor="cl-from" required>
                  <Input id="cl-from" name="from" type="date" required min={today} defaultValue={input.from || today} />
                </Field>
                <Field label="Last day" htmlFor="cl-to" hint="Leave empty for one day.">
                  <Input id="cl-to" name="to" type="date" min={today} defaultValue={input.to ?? ""} />
                </Field>
                <Field label="Closing early? From" htmlFor="cl-time" hint="Leave empty for the whole day.">
                  <Input id="cl-time" name="fromTime" type="time" defaultValue={input.fromTime ?? ""} />
                </Field>
                {locs.length > 1 ? (
                  <Field label="Location" htmlFor="cl-loc">
                    <Select id="cl-loc" name="locationId" defaultValue={input.locationId ?? ""}>
                      <option value="">Every location</option>
                      {locs.map((l) => (
                        <option key={l.id} value={l.id}>
                          {l.name}
                        </option>
                      ))}
                    </Select>
                  </Field>
                ) : null}
                <Field label="Reason" htmlFor="cl-reason" required className="sm:col-span-2" hint="Families see this.">
                  <Input id="cl-reason" name="reason" required maxLength={120} defaultValue={reason} placeholder="Snow, New Year's Day" />
                </Field>
                <div>
                  <button type="submit" className={buttonClass(plan ? "secondary" : "primary", "md", "min-h-11")}>
                    See what this cancels
                  </button>
                </div>
              </form>
              {problem ? (
                <Callout tone="bad" className="mt-4">
                  {problem}
                </Callout>
              ) : null}
            </CardBody>
          </Card>
          {plan ? (
            <Card>
              <CardHeader title={closureLabel(plan, tz)} kicker="Nothing has changed yet" />
              <CardBody className="space-y-3 text-sm">
                <p>
                  <strong>{plan.sessions.length}</strong> {plan.sessions.length === 1 ? "class" : "classes"} cancelled, <strong>{plan.bookings}</strong> {plan.bookings === 1 ? "booking" : "bookings"} released.
                </p>
                {plan.sessions.length ? (
                  <ul className="max-h-72 divide-y divide-edge overflow-y-auto rounded-md border border-edge" tabIndex={0} aria-label="Classes that would be cancelled">
                    {plan.sessions.map((s) => (
                      <li key={s.id} className="flex flex-wrap justify-between gap-x-3 px-3 py-2">
                        <span>
                          {fmt(s.startsAt, "EEE h:mm a", tz)} {s.title}
                        </span>
                        <span className="text-ink-3 tabular">{s.booked} booked</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                <p className="text-ink-3">Private sessions are cancelled too. Camps, clinics and bills are not touched. Classes added to the schedule later stay closed on these days.</p>
                {reason ? (
                  <ActionForm action={closeGymAction}>
                    {Object.entries({ ...input, reason }).map(([k, x]) => (x ? <input key={k} type="hidden" name={k} value={x} /> : null))}
                    <SubmitButton variant="danger" pendingText="Closing…" confirm={`Close ${closureLabel(plan, tz)} and cancel ${plan.sessions.length} classes?`}>
                      Close the gym
                    </SubmitButton>
                  </ActionForm>
                ) : (
                  <p className="font-semibold">Add a reason first.</p>
                )}
              </CardBody>
            </Card>
          ) : null}
        </div>
        <Card>
          <CardHeader title="Coming closures" />
          <CardBody>
            {closures.length === 0 ? (
              <p className="text-sm text-ink-3">None.</p>
            ) : (
              <ul className="divide-y divide-edge">
                {closures.map((c) => (
                  <li key={c.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
                    <div>
                      <p className="font-semibold">{closureLabel(c, tz)}</p>
                      <p className="text-ink-3">
                        {c.reason}
                        {c.location ? `, ${c.location} only` : ""}
                      </p>
                    </div>
                    <ActionForm action={reopenGymAction}>
                      <input type="hidden" name="id" value={c.id} />
                      <SubmitButton size="sm" variant="secondary" pendingText="Reopening…" confirm="Reopen? Classes come back empty, so families have to book again.">
                        Reopen
                      </SubmitButton>
                    </ActionForm>
                  </li>
                ))}
              </ul>
            )}
          </CardBody>
        </Card>
      </div>
    </>
  );
}
