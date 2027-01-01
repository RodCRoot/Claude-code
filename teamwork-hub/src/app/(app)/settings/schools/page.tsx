import Link from "next/link";
import {
  addSchoolPeriodAction,
  archiveSchoolCalendarAction,
  createSchoolCalendarAction,
  promoteTypedSchoolAction,
  refreshSchoolFeedAction,
  removeSchoolFeedAction,
  removeSchoolPeriodAction,
  reviewSchoolPeriodsAction,
  setSchoolFeedAction,
  updateSchoolCalendarAction,
  updateSchoolPeriodAction,
} from "@/app/(app)/anywhere/calendar/school-actions";
import { schoolRange } from "@/components/anywhere/school-cards";
import { ActionForm, SubmitButton } from "@/components/forms";
import { SettingsTabs } from "@/components/settings-tabs";
import { Badge, Callout, Card, CardBody, CardHeader, EmptyState, Field, Input, NotConfigured, PageHeader, Select, Table, Td, Th } from "@/components/ui";
import { db } from "@/db";
import { SCHOOL_KINDS, SCHOOL_PERIOD_TYPES } from "@/db/schema";
import { calendarLinksConfigured } from "@/lib/anywhere/calendar-links";
import { SCHOOL_KIND_LABEL, SCHOOL_KIND_SHORT, SCHOOL_PERIOD_LABEL, familyTypedSchools, schoolCalendarsAdmin, type SchoolCalendarAdmin, type SchoolPeriodView } from "@/lib/anywhere/school-calendars";
import { getOrg, requireCap } from "@/lib/auth/viewer";
import { DEFAULT_TZ, fmt, fmtDate } from "@/lib/time";

export const metadata = { title: "School calendars" };

function KindSelect({ id, defaultValue }: { id: string; defaultValue?: string }) {
  return (
    <Select id={id} name="kind" defaultValue={defaultValue ?? "k12"}>
      {SCHOOL_KINDS.map((k) => (
        <option key={k} value={k}>
          {SCHOOL_KIND_LABEL[k]}
        </option>
      ))}
    </Select>
  );
}

function TypeSelect({ id, name = "type", defaultValue, label }: { id: string; name?: string; defaultValue?: string; label?: string }) {
  return (
    <Select id={id} name={name} defaultValue={defaultValue ?? "break"} aria-label={label}>
      {SCHOOL_PERIOD_TYPES.map((t) => (
        <option key={t} value={t}>
          {SCHOOL_PERIOD_LABEL[t]}
        </option>
      ))}
    </Select>
  );
}

function ReviewList({ c, rows, title, suggested }: { c: SchoolCalendarAdmin; rows: SchoolPeriodView[]; title: string; suggested: boolean }) {
  if (!rows.length) return null;
  const body = (
    <ActionForm action={reviewSchoolPeriodsAction} className="mt-2 space-y-2">
      <input type="hidden" name="calendarId" value={c.id} />
      <ul className="divide-y divide-edge rounded-md border border-edge bg-surface">
        {rows.map((p) => (
          <li key={p.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
            <label className="flex min-h-11 min-w-0 flex-1 items-center gap-2 text-sm">
              <input type="checkbox" name="periodId" value={p.id} defaultChecked={suggested} />
              <span className="min-w-0">
                <span className="block font-semibold">{p.label}</span>
                <span className="block text-ink-2">{schoolRange(p.startDate, p.endDate)}</span>
              </span>
            </label>
            <TypeSelect id={`rv-${p.id}`} name={`type:${p.id}`} defaultValue={p.type} label={`Kind for ${p.label}`} />
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <SubmitButton name="do" value="confirm" pendingText="Confirming...">
          Confirm ticked
        </SubmitButton>
        <SubmitButton name="do" value="dismiss" variant="secondary" pendingText="Setting aside...">
          Set ticked aside
        </SubmitButton>
      </div>
    </ActionForm>
  );
  if (!suggested)
    return (
      <details>
        <summary className="inline-flex min-h-11 cursor-pointer items-center text-sm font-semibold text-brand underline">
          {title} ({rows.length})
        </summary>
        <p className="text-sm text-ink-2">These titles do not look like days off (a concert, a board meeting, an e-learning day). Tick one only if school is really out.</p>
        {body}
      </details>
    );
  return (
    <div className="rounded-md border border-edge bg-surface-2 p-3">
      <p className="font-semibold">
        {title} ({rows.length})
      </p>
      <p className="text-sm text-ink-2">Read from the school&apos;s feed. Families see nothing from this list until you confirm it. Untick anything that is not a day off.</p>
      {body}
    </div>
  );
}

function CalendarCard({ c, tz, configured }: { c: SchoolCalendarAdmin; tz: string; configured: boolean }) {
  return (
    <Card>
      <CardHeader
        title={c.name}
        kicker={`${SCHOOL_KIND_SHORT[c.kind]} · ${c.schoolYear} · ${c.athletes} ${c.athletes === 1 ? "athlete" : "athletes"} linked`}
        action={c.archived ? <Badge variant="yellow">Archived</Badge> : c.review.length ? <Badge variant="yellow">{c.review.length} to review</Badge> : null}
      />
      <CardBody className="space-y-4">
        {c.sourcePageUrl ? (
          <p className="text-sm text-ink-2">
            Dates published at{" "}
            <a href={c.sourcePageUrl} target="_blank" rel="noopener noreferrer" className="break-all font-semibold text-brand underline">
              {c.sourcePageUrl}
            </a>
          </p>
        ) : null}

        <ReviewList c={c} rows={c.review} title="Waiting for you to confirm" suggested />

        {c.periods.length ? (
          <Table caption={`Days off at ${c.name}`}>
            <thead>
              <tr>
                <Th>What</Th>
                <Th>Dates</Th>
                <Th>Kind</Th>
                <Th>From</Th>
                <Th />
              </tr>
            </thead>
            <tbody>
              {c.periods.map((p) => (
                <tr key={p.id}>
                  <th scope="row" className="border-b border-edge/70 px-3 py-2 text-left align-middle font-semibold">
                    {p.label}
                  </th>
                  <Td className="whitespace-nowrap tabular">{schoolRange(p.startDate, p.endDate)}</Td>
                  <Td>{SCHOOL_PERIOD_LABEL[p.type]}</Td>
                  <Td className="text-sm text-ink-2">
                    {p.origin === "feed" ? "The school's feed, confirmed" : "Typed in"} by {p.confirmedBy ?? "staff"}
                    {p.confirmedAt ? ` on ${fmtDate(p.confirmedAt, tz)}` : ""}
                  </Td>
                  <Td>
                    <details>
                      <summary className="inline-flex min-h-11 cursor-pointer items-center text-sm font-semibold text-brand underline">
                        Change<span className="sr-only"> {p.label}</span>
                      </summary>
                      <ActionForm action={updateSchoolPeriodAction} className="mt-2 w-64 space-y-2">
                        <input type="hidden" name="periodId" value={p.id} />
                        <Field label="What it is" htmlFor={`pl-${p.id}`}>
                          <Input id={`pl-${p.id}`} name="label" defaultValue={p.label} maxLength={80} required />
                        </Field>
                        <Field label="Kind" htmlFor={`pt-${p.id}`}>
                          <TypeSelect id={`pt-${p.id}`} defaultValue={p.type} />
                        </Field>
                        {p.origin === "manual" ? (
                          <>
                            <Field label="First day" htmlFor={`ps-${p.id}`}>
                              <Input id={`ps-${p.id}`} name="startDate" type="date" defaultValue={p.startDate} required />
                            </Field>
                            <Field label="Last day" htmlFor={`pe-${p.id}`}>
                              <Input id={`pe-${p.id}`} name="endDate" type="date" defaultValue={p.endDate} required />
                            </Field>
                          </>
                        ) : (
                          <>
                            <input type="hidden" name="startDate" value={p.startDate} />
                            <input type="hidden" name="endDate" value={p.endDate} />
                            <p className="text-xs text-ink-3">The dates follow the school&apos;s feed.</p>
                          </>
                        )}
                        <SubmitButton size="sm">Save</SubmitButton>
                      </ActionForm>
                      <ActionForm action={removeSchoolPeriodAction} className="mt-2">
                        <input type="hidden" name="periodId" value={p.id} />
                        <SubmitButton size="sm" variant="secondary" pendingText="Removing...">
                          Remove<span className="sr-only"> {p.label}</span>
                        </SubmitButton>
                      </ActionForm>
                    </details>
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        ) : (
          <p className="text-sm text-ink-2">No days off yet. Type them in below{c.feed ? ", or confirm entries from the feed" : ""}.</p>
        )}

        {!c.archived ? (
          <details open={c.periods.length === 0 && c.review.length === 0}>
            <summary className="inline-flex min-h-11 cursor-pointer items-center text-sm font-semibold text-brand underline">Type in days off</summary>
            <ActionForm action={addSchoolPeriodAction} resetOnSuccess className="mt-2 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
              <input type="hidden" name="calendarId" value={c.id} />
              <Field label="What it is" htmlFor={`np-l-${c.id}`} required hint="For example: Fall break" className="lg:col-span-2">
                <Input id={`np-l-${c.id}`} name="label" maxLength={80} required />
              </Field>
              <Field label="Kind" htmlFor={`np-t-${c.id}`}>
                <TypeSelect id={`np-t-${c.id}`} />
              </Field>
              <Field label="First day off" htmlFor={`np-s-${c.id}`} required>
                <Input id={`np-s-${c.id}`} name="startDate" type="date" required />
              </Field>
              <Field label="Last day off" htmlFor={`np-e-${c.id}`} required>
                <Input id={`np-e-${c.id}`} name="endDate" type="date" required />
              </Field>
              <div className="sm:col-span-2 lg:col-span-5">
                <SubmitButton pendingText="Adding...">Add days off</SubmitButton>
              </div>
            </ActionForm>
          </details>
        ) : null}

        {!c.archived ? (
          <div className="rounded-md border border-edge p-3">
            <p className="font-semibold">Calendar feed</p>
            {c.feed ? (
              <>
                <p className="text-sm text-ink-2">
                  {/* Only the host and a masked tail are ever shown. */}
                  <span className="break-all">
                    {c.feed.host}
                    {c.feed.tail ? ` · ends in ${c.feed.tail}` : ""}
                  </span>
                  {c.feed.lastRefreshedAt ? ` · Last read ${fmt(c.feed.lastRefreshedAt, "MMM d, h:mm a", tz)}` : ""}
                </p>
                {c.feed.status === "failed" ? (
                  <Callout tone="warn" className="mt-2">
                    The last read failed: {c.feed.message ?? "the calendar could not be read"}. Confirmed entries stay as they are.
                  </Callout>
                ) : null}
                <div className="mt-2 flex flex-wrap gap-2">
                  <ActionForm action={refreshSchoolFeedAction}>
                    <input type="hidden" name="calendarId" value={c.id} />
                    <SubmitButton size="sm" variant="secondary" pendingText="Reading...">
                      Read the feed now<span className="sr-only"> for {c.name}</span>
                    </SubmitButton>
                  </ActionForm>
                  <ActionForm action={removeSchoolFeedAction}>
                    <input type="hidden" name="calendarId" value={c.id} />
                    <SubmitButton size="sm" variant="secondary" pendingText="Removing...">
                      Remove the feed<span className="sr-only"> from {c.name}</span>
                    </SubmitButton>
                  </ActionForm>
                </div>
                <div className="mt-2">
                  <ReviewList c={c} rows={c.others} title="Other all-day events on the feed" suggested={false} />
                </div>
              </>
            ) : (
              <p className="text-sm text-ink-2">Optional. If the school publishes a calendar you can subscribe to, paste its link and the days off are read from it for you to confirm. Most districts only publish a PDF: type those in above.</p>
            )}
            {configured ? (
              <details>
                <summary className="inline-flex min-h-11 cursor-pointer items-center text-sm font-semibold text-brand underline">{c.feed ? "Replace the feed link" : "Link a calendar feed"}</summary>
                <ActionForm action={setSchoolFeedAction} resetOnSuccess className="mt-2 space-y-2">
                  <input type="hidden" name="calendarId" value={c.id} />
                  <Field label="Feed link" htmlFor={`fd-${c.id}`} required hint="Starts with https:// or webcal://. It is stored encrypted and only the site name is shown afterwards.">
                    <Input id={`fd-${c.id}`} name="url" type="text" inputMode="url" autoComplete="off" spellCheck={false} maxLength={2000} required />
                  </Field>
                  <SubmitButton pendingText="Reading the calendar...">Read the feed</SubmitButton>
                </ActionForm>
              </details>
            ) : null}
          </div>
        ) : null}

        <details>
          <summary className="inline-flex min-h-11 cursor-pointer items-center text-sm font-semibold text-brand underline">
            Edit or archive<span className="sr-only"> {c.name}</span>
          </summary>
          <ActionForm action={updateSchoolCalendarAction} className="mt-2 grid gap-3 sm:grid-cols-2">
            <input type="hidden" name="calendarId" value={c.id} />
            <Field label="School or school system" htmlFor={`ec-n-${c.id}`} required>
              <Input id={`ec-n-${c.id}`} name="name" defaultValue={c.name} maxLength={80} required />
            </Field>
            <Field label="School year" htmlFor={`ec-y-${c.id}`} required>
              <Input id={`ec-y-${c.id}`} name="schoolYear" defaultValue={c.schoolYear} maxLength={20} required />
            </Field>
            <Field label="Kind" htmlFor={`ec-k-${c.id}`}>
              <KindSelect id={`ec-k-${c.id}`} defaultValue={c.kind} />
            </Field>
            <Field label="Page where the dates are published" htmlFor={`ec-p-${c.id}`} hint="Optional. Shown as a link for staff. It is never read by the system.">
              <Input id={`ec-p-${c.id}`} name="sourcePageUrl" type="url" defaultValue={c.sourcePageUrl ?? ""} maxLength={500} />
            </Field>
            <div className="sm:col-span-2">
              <SubmitButton>Save</SubmitButton>
            </div>
          </ActionForm>
          <ActionForm action={archiveSchoolCalendarAction} className="mt-3">
            <input type="hidden" name="calendarId" value={c.id} />
            <input type="hidden" name="do" value={c.archived ? "restore" : "archive"} />
            <SubmitButton variant="secondary" pendingText="Saving...">
              {c.archived ? "Bring back" : "Archive"}
              <span className="sr-only"> {c.name}</span>
            </SubmitButton>
            <p className="mt-1 text-xs text-ink-3">{c.archived ? "Bringing it back shows its days off to linked athletes again." : "Archiving takes it off every athlete's calendar and off the list families pick from. Nothing is deleted."}</p>
          </ActionForm>
        </details>
      </CardBody>
    </Card>
  );
}

/**
 * Staff keep the school calendars here: owner, admin and operations (schedule.manage). Dates come
 * only from what a staff member types or confirms from a school's own feed.
 */
export default async function SchoolCalendarsPage() {
  const v = await requireCap("schedule.manage");
  const org = (await getOrg(v.orgId))!;
  const tz = org.timezone || DEFAULT_TZ;
  const calendars = await schoolCalendarsAdmin(db, v);
  const typed = await familyTypedSchools(db, v);
  const configured = calendarLinksConfigured();
  return (
    <>
      <PageHeader
        kicker="Settings"
        title="School calendars"
        description="Breaks and days off by school, so each athlete's calendar can say when there is no school. A staff member types the dates or confirms them from the school's own feed. Nothing is published without a person. Changes are audited."
      />
      <SettingsTabs current="schools" />
      <p className="mb-4 text-sm text-ink-2">
        A day off is only shown on the calendar. It is never a rest day and it does not change bookings. The one rule that uses it is optional and lives under{" "}
        <Link href="/settings/calendar" className="font-semibold text-brand underline">
          Calendar &amp; after checks
        </Link>
        . Upcoming breaks for planning:{" "}
        <Link href="/training/anywhere/schools" className="font-semibold text-brand underline">
          School breaks, next 8 weeks
        </Link>
        .
      </p>
      {!configured ? (
        <div className="mb-4">
          <NotConfigured provider="Calendar links" envVars={["CALENDAR_TOKEN_KEY"]}>
            A school&apos;s calendar feed cannot be linked yet: feed addresses are stored encrypted and this server has no key for that. Typing the dates in works as usual.
          </NotConfigured>
        </div>
      ) : null}

      <div className="space-y-4">
        {calendars.length === 0 ? <EmptyState title="No school calendars yet">Add the schools your athletes go to, then type in each one&apos;s breaks and days off.</EmptyState> : null}
        {calendars.map((c) => (
          <CalendarCard key={c.id} c={c} tz={tz} configured={configured} />
        ))}

        <Card>
          <CardHeader title="Add a school" />
          <CardBody>
            <ActionForm action={createSchoolCalendarAction} resetOnSuccess className="grid gap-3 sm:grid-cols-2">
              <Field label="School or school system" htmlFor="sc-name" required>
                <Input id="sc-name" name="name" maxLength={80} required />
              </Field>
              <Field label="School year" htmlFor="sc-year" required hint="For example: 2026-27">
                <Input id="sc-year" name="schoolYear" maxLength={20} required />
              </Field>
              <Field label="Kind" htmlFor="sc-kind" hint="The optional school-day rule applies to K to 12 only.">
                <KindSelect id="sc-kind" />
              </Field>
              <Field label="Page where the dates are published" htmlFor="sc-page" hint="Optional. A link for staff. It is never read by the system.">
                <Input id="sc-page" name="sourcePageUrl" type="url" maxLength={500} />
              </Field>
              <div className="sm:col-span-2">
                <SubmitButton pendingText="Adding...">Add school</SubmitButton>
              </div>
            </ActionForm>
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Schools families typed in" kicker="Not on the shared list yet" />
          <CardBody>
            {typed.length === 0 ? (
              <p className="text-sm text-ink-2">None. When a family&apos;s school is not on the list they can type its days off for their own athlete, and the school&apos;s name shows up here.</p>
            ) : (
              <ul className="divide-y divide-edge">
                {typed.map((t, i) => (
                  <li key={t.name} className="py-3 first:pt-0 last:pb-0">
                    <p className="font-semibold">{t.name}</p>
                    <p className="text-sm text-ink-2">
                      {t.athletes} {t.athletes === 1 ? "athlete" : "athletes"} · {t.entries} typed {t.entries === 1 ? "entry" : "entries"}
                    </p>
                    <details>
                      <summary className="inline-flex min-h-11 cursor-pointer items-center text-sm font-semibold text-brand underline">
                        Make this a shared calendar<span className="sr-only">: {t.name}</span>
                      </summary>
                      <ActionForm action={promoteTypedSchoolAction} className="mt-2 flex flex-wrap items-end gap-3">
                        <input type="hidden" name="typedName" value={t.name} />
                        <Field label="School year" htmlFor={`tp-y-${i}`} required>
                          <Input id={`tp-y-${i}`} name="schoolYear" maxLength={20} required />
                        </Field>
                        <Field label="Kind" htmlFor={`tp-k-${i}`}>
                          <KindSelect id={`tp-k-${i}`} />
                        </Field>
                        <SubmitButton pendingText="Saving...">Make shared</SubmitButton>
                      </ActionForm>
                      <p className="mt-1 text-xs text-ink-3">The typed dates become this calendar&apos;s days off, confirmed by you. Check them against the school&apos;s own calendar first. Those athletes are linked to it.</p>
                    </details>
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
