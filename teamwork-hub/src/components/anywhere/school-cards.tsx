import { addOwnSchoolPeriodAction, linkAthleteSchoolAction, removeOwnSchoolPeriodAction, unlinkAthleteSchoolAction } from "@/app/(app)/anywhere/calendar/school-actions";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Badge, Card, CardBody, CardHeader, Field, Input, Select } from "@/components/ui";
import { SCHOOL_PERIOD_TYPES } from "@/db/schema";
import { MAX_SCHOOLS_PER_ATHLETE, SCHOOL_KIND_SHORT, SCHOOL_PERIOD_LABEL, schoolSpanText, type AthleteSchools } from "@/lib/anywhere/school-calendars";
import { fmtDate } from "@/lib/time";

export const schoolRange = (a: string, b: string) => (a === b ? fmtDate(a) : `${fmtDate(a)} to ${fmtDate(b)}`);

/**
 * "My school": the place a family (or staff) says which school an athlete goes to, next to the
 * linked calendars. Only shown to someone who may edit the athlete's season.
 */
export function MySchoolCard({ athleteId, schools, firstName, isAthlete }: { athleteId: string; schools: AthleteSchools; firstName: string; isAthlete: boolean }) {
  const whose = isAthlete ? "My school" : `${firstName}'s school`;
  return (
    <Card>
      <CardHeader title={whose} kicker="Days off show on the calendar" />
      <CardBody className="space-y-3">
        {schools.linked.length ? (
          <ul className="divide-y divide-edge">
            {schools.linked.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0">
                <p className="flex flex-wrap items-center gap-1.5 font-semibold leading-snug">
                  {s.name}
                  <Badge>{SCHOOL_KIND_SHORT[s.kind]}</Badge>
                  <span className="text-sm font-normal text-ink-2">{s.schoolYear}</span>
                </p>
                <ActionForm action={unlinkAthleteSchoolAction}>
                  <input type="hidden" name="athleteId" value={athleteId} />
                  <input type="hidden" name="calendarId" value={s.id} />
                  <SubmitButton variant="secondary" size="sm" pendingText="Removing...">
                    Remove<span className="sr-only"> {s.name}</span>
                  </SubmitButton>
                </ActionForm>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-ink-2">No school chosen yet. Pick one and its breaks and days off show on the calendar as &quot;No school&quot;.</p>
        )}

        {schools.linked.length >= MAX_SCHOOLS_PER_ATHLETE ? (
          <p className="text-sm text-ink-2">That is the most schools one athlete can have ({MAX_SCHOOLS_PER_ATHLETE}).</p>
        ) : schools.available.length ? (
          <ActionForm action={linkAthleteSchoolAction} className="flex flex-wrap items-end gap-2">
            <input type="hidden" name="athleteId" value={athleteId} />
            <Field label={schools.linked.length ? "Add another school" : "Choose a school"} htmlFor="ms-school" className="min-w-0 flex-1">
              <Select id="ms-school" name="calendarId" required defaultValue="" className="h-12 text-base">
                <option value="" disabled>
                  Choose from the list
                </option>
                {schools.available.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.schoolYear})
                  </option>
                ))}
              </Select>
            </Field>
            <SubmitButton size="lg" pendingText="Adding...">
              Add school
            </SubmitButton>
          </ActionForm>
        ) : schools.linked.length ? null : (
          <p className="text-sm text-ink-2">Teamwork has not added any school calendars yet. You can type your school&apos;s days off below.</p>
        )}

        {schools.own.length ? (
          <div>
            <p className="text-sm font-semibold">Typed in for {isAthlete ? "me" : firstName} only</p>
            <ul className="mt-1 divide-y divide-edge">
              {schools.own.map((p) => (
                <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <p className="text-sm">
                    <span className="font-semibold">{schoolSpanText({ label: p.label, type: p.type, school: p.schoolName })}</span>
                    <span className="block text-ink-2">{schoolRange(p.startDate, p.endDate)}</span>
                  </p>
                  <ActionForm action={removeOwnSchoolPeriodAction}>
                    <input type="hidden" name="periodId" value={p.id} />
                    <SubmitButton variant="secondary" size="sm" pendingText="Removing...">
                      Remove<span className="sr-only"> {p.label}</span>
                    </SubmitButton>
                  </ActionForm>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <details>
          <summary className="inline-flex min-h-11 cursor-pointer items-center text-sm font-semibold text-brand underline">My school isn&apos;t listed</summary>
          <ActionForm action={addOwnSchoolPeriodAction} resetOnSuccess className="mt-2 space-y-3">
            <input type="hidden" name="athleteId" value={athleteId} />
            <p className="text-sm text-ink-2">Type a break or a day off from your school&apos;s calendar. It shows on this calendar only. Teamwork staff see the school&apos;s name so they can add it to the list for everyone.</p>
            <Field label="School" htmlFor="os-school" required>
              <Input id="os-school" name="schoolName" maxLength={80} required className="h-12 text-base" />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="What it is" htmlFor="os-label" required hint="For example: Fall break">
                <Input id="os-label" name="label" maxLength={80} required className="h-12 text-base" />
              </Field>
              <Field label="Kind" htmlFor="os-type">
                <Select id="os-type" name="type" defaultValue="break" className="h-12 text-base">
                  {SCHOOL_PERIOD_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {SCHOOL_PERIOD_LABEL[t]}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="First day off" htmlFor="os-start" required>
                <Input id="os-start" name="startDate" type="date" required className="h-12 text-base" />
              </Field>
              <Field label="Last day off" htmlFor="os-end" required hint="The same day for a single day.">
                <Input id="os-end" name="endDate" type="date" required className="h-12 text-base" />
              </Field>
            </div>
            <SubmitButton size="lg" className="w-full" pendingText="Saving...">
              Add these days
            </SubmitButton>
          </ActionForm>
        </details>
        <p className="text-xs text-ink-3">A school day off is only shown. It is not a rest day and it does not change what is booked.</p>
      </CardBody>
    </Card>
  );
}
