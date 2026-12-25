import Link from "next/link";
import { setEventKindAction } from "@/app/(app)/anywhere/calendar/actions";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Badge, ButtonLink, Card, CardBody, CardHeader, type BadgeVariant } from "@/components/ui";
import { SEASON_EVENT_KINDS, type SeasonEventKind } from "@/db/schema";
import { weekdayName, type AthleteCalendar, type CalendarDay, type CalendarEntry } from "@/lib/anywhere/calendar";
import { EVENT_KIND_LABEL } from "@/lib/anywhere/common";
import { PRIMER_LABEL, type Recommendation, type TrainingRecommendations } from "@/lib/anywhere/recommend";
import type { SchoolDayNote } from "@/lib/anywhere/school-calendars";
import { fmt, fmtTime, localToUtc, startOfWeekYmd } from "@/lib/time";

/**
 * Shared calendar pieces for the athlete and guardian calendar, Athlete Home and the coach's
 * athlete page. Kinds are always written out as text (a badge with the kind's name), never shown
 * by color alone. Times are rendered in the facility time zone.
 */

export const KIND_BADGE: Record<SeasonEventKind, BadgeVariant> = {
  other: "neutral",
  game: "brand",
  tournament: "brand",
  practice: "blue",
  private_training: "blue",
  school_workout: "blue",
  travel: "yellow",
  rest: "neutral",
};

export const RECOMMENDATION_NOTE = "Based on the schedule only. It does not look at how anyone feels and it is not clearance to train. Nothing is booked for you.";

const dayLabel = (ymd: string, tz: string) => fmt(localToUtc(ymd, "12:00", tz), "EEE, MMM d", tz);
export const longDay = (ymd: string, tz: string) => `${weekdayName(ymd)}, ${fmt(localToUtc(ymd, "12:00", tz), "MMMM d", tz)}`;
const eventTitle = (e: Extract<CalendarEntry, { type: "event" }>) => e.item.title ?? (e.item.opponent ? `${EVENT_KIND_LABEL[e.item.kind]} vs ${e.item.opponent}` : EVENT_KIND_LABEL[e.item.kind]);
const withAthlete = (href: string, athleteId: string | null) => (athleteId ? `${href}${href.includes("?") ? "&" : "?"}athlete=${athleteId}` : href);

const CHECK_WORD = { answered: "Check done", cancelled: "Cancelled", did_not_go: "Did not go", open: "Check open" } as const;

function RecommendationBody({ rec, recs, tz, bookLabel }: { rec: Recommendation; recs: TrainingRecommendations; tz: string; bookLabel: string }) {
  return (
    <>
      <p className="text-sm text-ink-2">{rec.reason}</p>
      {rec.sessions.length ? (
        <ul className="mt-1.5 flex flex-wrap gap-2">
          {rec.sessions.map((s) => (
            <li key={s.sessionId}>
              <Link href={recs.bookingPath(s.sessionId)} className="inline-flex min-h-11 items-center rounded-md border border-edge bg-surface px-3 text-sm font-semibold text-brand underline hover:bg-surface-2">
                {bookLabel}: {s.title}, {fmtTime(s.startsAt, tz)}
                <span className="sr-only"> on {longDay(rec.date, tz)}</span>
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-sm text-ink-2">
          {rec.windows ? `No open session fits that day. A good time would be ${rec.windows.charAt(0).toLowerCase()}${rec.windows.slice(1)}.` : "No open session fits that day, and the day's other activity leaves no room around the times sessions usually run."}{" "}
          <Link href={recs.messageHref} className="inline-flex min-h-11 items-center font-semibold text-brand underline">
            Message the front desk
          </Link>
        </p>
      )}
    </>
  );
}

/** Recommended training days for the next 14 days. Links go to the existing booking pages; nothing is booked here. */
export function RecommendationsCard({ recs, tz, firstName, isAthlete, limit, calendarHref, staff }: { recs: TrainingRecommendations; tz: string; firstName: string; isAthlete: boolean; limit?: number; calendarHref?: string; staff?: boolean }) {
  const list = limit ? recs.recommendations.slice(0, limit) : recs.recommendations;
  const done = recs.weeks.every((w) => w.stillNeeded === 0);
  // The list is in rank order: week by week, best fit first.
  const firstOfWeek = new Set<string>();
  const seenWeeks = new Set<string>();
  for (const r of recs.recommendations) {
    const w = startOfWeekYmd(r.date);
    if (!seenWeeks.has(w)) firstOfWeek.add(r.date);
    seenWeeks.add(w);
  }
  return (
    <Card>
      <CardHeader
        title="Recommended training times"
        kicker={`Next 14 days · target ${recs.target.sessions} a week${recs.target.source === "coach" ? " (set by a coach)" : ""}`}
        action={
          calendarHref ? (
            <Link href={calendarHref} className="text-sm font-semibold text-brand underline">
              Open calendar
            </Link>
          ) : null
        }
      />
      <CardBody>
        {list.length === 0 ? (
          <p className="text-sm text-ink-2">
            {recs.target.sessions === 0
              ? "No weekly gym target is set, so there is nothing to recommend."
              : done
                ? `${isAthlete ? "You are" : `${firstName} is`} booked for this week's and next week's target. Nothing more to add.`
                : "No day in the next two weeks fits the rules. Look at the calendar, or ask the front desk."}{" "}
            {!done && recs.target.sessions > 0 ? (
              <Link href={recs.messageHref} className="font-semibold text-brand underline">
                Message the front desk
              </Link>
            ) : null}
          </p>
        ) : (
          <ol className="divide-y divide-edge">
            {list.map((r) => (
              <li key={r.date} className="py-2.5 first:pt-0 last:pb-0">
                <p className="flex flex-wrap items-center gap-1.5 font-semibold leading-snug">
                  <span className="tabular">{longDay(r.date, tz)}</span>
                  {/* No session and no window: the day has no open time, so it is not called a fit. */}
                  {r.sessions.length || r.windows ? <Badge variant="green">{firstOfWeek.has(r.date) ? "Best fit that week" : "Also fits"}</Badge> : <Badge variant="yellow">Tight day</Badge>}
                  {r.primer ? <Badge variant="blue">{PRIMER_LABEL}</Badge> : null}
                </p>
                <RecommendationBody rec={r} recs={recs} tz={tz} bookLabel={staff ? "Open" : "Book"} />
              </li>
            ))}
          </ol>
        )}
        {limit && recs.recommendations.length > limit && calendarHref ? (
          <p className="mt-2 text-sm">
            <Link href={calendarHref} className="font-semibold text-brand underline">
              {recs.recommendations.length - limit} more on the calendar
            </Link>
          </p>
        ) : null}
        {recs.schoolRule ? (
          <p className="mt-3 text-xs text-ink-2">
            On school days, sessions that start before {fmt(localToUtc(recs.from, recs.schoolRule.notBefore, tz), "h:mm a", tz)} are left out. Days marked &quot;No school&quot; on the calendar are not school days.
          </p>
        ) : null}
        <p className="mt-3 text-xs text-ink-3">
          {RECOMMENDATION_NOTE}
          {staff && !recs.rulesSaved ? " The rules are sample values until an owner saves them in Settings, Calendar." : ""}
        </p>
      </CardBody>
    </Card>
  );
}

function EntryRow({ e, cal, athleteParam, editable, staff }: { e: CalendarEntry; cal: AthleteCalendar; athleteParam: string | null; editable: boolean; staff: boolean }) {
  const tz = cal.tz;
  if (e.type === "booking") {
    return (
      <li className="py-2 first:pt-0 last:pb-0">
        <p className="flex flex-wrap items-center gap-1.5 leading-snug">
          <span className="w-20 shrink-0 text-sm font-semibold tabular">{fmtTime(e.startsAt, tz)}</span>
          <Link href={e.href} className="font-semibold text-brand underline">
            {e.title}
          </Link>
          <Badge variant="green">Teamwork session</Badge>
          {e.primer ? <Badge variant="blue">{PRIMER_LABEL}</Badge> : null}
          <span className="text-sm text-ink-2">{e.status === "waitlisted" ? "On the waitlist" : e.status === "attended" ? "Attended" : "Booked"}</span>
        </p>
      </li>
    );
  }
  if (e.type === "recommendation") {
    return (
      <li className="py-2 first:pt-0 last:pb-0">
        <p className="flex flex-wrap items-center gap-1.5 leading-snug">
          <span className="w-20 shrink-0 text-sm font-semibold text-ink-3">Idea</span>
          <span className="font-semibold">Good day for the gym</span>
          <Badge variant="green">Recommended</Badge>
          {e.rec.primer ? <Badge variant="blue">{PRIMER_LABEL}</Badge> : null}
        </p>
        <div className="sm:pl-[5.375rem]">
          <RecommendationBody rec={e.rec} recs={cal.recommendations} tz={tz} bookLabel={staff ? "Open" : "Book"} />
        </div>
      </li>
    );
  }
  const i = e.item;
  const title = eventTitle(e);
  return (
    <li className="py-2 first:pt-0 last:pb-0">
      <p className="flex flex-wrap items-center gap-1.5 leading-snug">
        <span className="w-20 shrink-0 text-sm font-semibold tabular">{i.startsAt ? fmtTime(i.startsAt, tz) : "All day"}</span>
        <span className="font-semibold">{title}</span>
        <Badge variant={KIND_BADGE[i.kind]}>{EVENT_KIND_LABEL[i.kind]}</Badge>
        {e.check && e.check !== "open" ? <Badge variant={e.check === "answered" ? "green" : "neutral"}>{CHECK_WORD[e.check]}</Badge> : null}
      </p>
      <p className="text-sm text-ink-2 sm:pl-[5.375rem]">
        {[i.teamName, i.durationMinutes ? `${i.durationMinutes} min` : null, i.location].filter(Boolean).join(" · ") || "No details"}
      </p>
      <div className="flex flex-wrap items-center gap-x-3 sm:pl-[5.375rem]">
        {e.check === "open" && e.checkHref && cal.canAnswer ? (
          <ButtonLink href={withAthlete(e.checkHref, athleteParam)} variant="secondary" className="mt-1 h-11!">
            How did it go?<span className="sr-only"> {title}, {longDay(i.date, tz)}</span>
          </ButtonLink>
        ) : null}
        {e.check === "open" && !cal.canAnswer ? <span className="text-sm text-ink-3">No check yet</span> : null}
        {e.check && e.check !== "open" && e.checkHref ? (
          <Link href={withAthlete(e.checkHref, athleteParam)} className="inline-flex min-h-11 items-center text-sm font-semibold text-brand underline">
            {cal.canAnswer ? "View or change the check" : "View the check"}
            <span className="sr-only">: {title}, {longDay(i.date, tz)}</span>
          </Link>
        ) : null}
        {editable && i.linkId ? (
          <details>
            <summary className="inline-flex min-h-11 cursor-pointer items-center text-sm font-semibold text-brand underline">
              Wrong type?<span className="sr-only"> {title}, {longDay(i.date, tz)}</span>
            </summary>
            <ActionForm action={setEventKindAction} className="mt-1 flex flex-wrap items-end gap-2 pb-2">
              <input type="hidden" name="eventId" value={i.eventId} />
              <label className="text-sm font-medium text-ink-2">
                This is a
                <select name="kind" defaultValue={i.kind} className="mt-1 block h-11 rounded-md border border-edge bg-surface px-2 text-base text-ink">
                  {SEASON_EVENT_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {EVENT_KIND_LABEL[k]}
                    </option>
                  ))}
                </select>
              </label>
              <SubmitButton variant="secondary" className="h-11!">
                Save
              </SubmitButton>
            </ActionForm>
          </details>
        ) : null}
      </div>
    </li>
  );
}

const SCHOOL_CHIP: Partial<Record<SchoolDayNote["type"], string>> = { break: "No school", no_school: "No school", early_release: "Early release" };

/** School days off for one day, as all-day text. Words, not colour: "No school: Fall break (Sample County Schools)". */
export function SchoolBanners({ notes }: { notes: SchoolDayNote[] }) {
  if (!notes.length) return null;
  return (
    <ul className="mb-1.5 space-y-1" aria-label="School, all day">
      {notes.map((x) => (
        <li key={x.key} className="rounded border border-dashed border-ink-3 bg-surface-2 px-2 py-1 text-sm font-semibold text-ink">
          {x.text}
        </li>
      ))}
    </ul>
  );
}

/** List by day. The default on a phone. */
export function AgendaList({ cal, days, athleteParam, editable, staff, hideEmpty }: { cal: AthleteCalendar; days: CalendarDay[]; athleteParam: string | null; editable: boolean; staff?: boolean; hideEmpty?: boolean }) {
  const shown = hideEmpty ? days.filter((d) => d.entries.length || d.school.length || d.isToday) : days;
  return (
    <ol className="space-y-3">
      {shown.map((d) => (
        <li key={d.date} id={`day-${d.date}`} className={`rounded-md border bg-surface px-3 py-3 sm:px-4 ${d.isToday ? "border-brand border-l-4" : "border-edge"}`}>
          <h3 className="mb-1.5 flex flex-wrap items-center gap-2 text-[15px] font-bold">
            <span className="tabular">{longDay(d.date, cal.tz)}</span>
            {d.isToday ? <Badge variant="green">Today</Badge> : null}
          </h3>
          <SchoolBanners notes={d.school} />
          {d.entries.length === 0 ? (
            d.school.length ? null : (
              <p className="text-sm text-ink-3">Nothing on.</p>
            )
          ) : (
            <ul className="divide-y divide-edge">
              {d.entries.map((e) => (
                <EntryRow key={e.key} e={e} cal={cal} athleteParam={athleteParam} editable={editable} staff={!!staff} />
              ))}
            </ul>
          )}
        </li>
      ))}
    </ol>
  );
}

const chipText = (e: CalendarEntry, tz: string): { time: string | null; kind: string; title: string } => {
  if (e.type === "booking") return { time: fmtTime(e.startsAt, tz), kind: e.primer ? `Teamwork · ${PRIMER_LABEL}` : "Teamwork", title: e.title };
  if (e.type === "recommendation") return { time: null, kind: "Recommended", title: e.rec.primer ? PRIMER_LABEL : "Good gym day" };
  return { time: e.item.startsAt ? fmtTime(e.item.startsAt, tz) : null, kind: EVENT_KIND_LABEL[e.item.kind], title: e.item.title ?? e.item.opponent ?? "" };
};

const CHIP: Record<CalendarEntry["type"], string> = {
  event: "border-info/30 bg-info/5",
  booking: "border-ok/40 bg-ok/10",
  recommendation: "border-dashed border-ok/60 bg-surface",
};

/**
 * Month view for wide screens: a real table (weekday column headers, one cell per day). Each day
 * number links to that week's list, where everything can be opened. Entries carry their kind as
 * text, so nothing depends on color.
 */
export function MonthGrid({ cal, weeks, month, dayHref }: { cal: AthleteCalendar; weeks: string[][]; month: string; dayHref: (date: string) => string }) {
  const byDate = new Map(cal.days.map((d) => [d.date, d]));
  const MAX = 3;
  return (
    <table className="w-full table-fixed border-collapse text-left text-xs">
      <caption className="sr-only">
        {fmt(localToUtc(`${month}-01`, "12:00", cal.tz), "MMMM yyyy", cal.tz)}: outside events, Teamwork sessions and recommended gym days for {cal.firstName}
      </caption>
      <thead>
        <tr>
          {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d, i) => (
            <th key={d} scope="col" className="border border-edge bg-surface-2 px-2 py-1.5 text-[11px] font-bold uppercase tracking-wider text-ink-2">
              <abbr title={["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"][i]} className="no-underline">
                {d}
              </abbr>
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {weeks.map((w) => (
          <tr key={w[0]}>
            {w.map((date) => {
              const d = byDate.get(date);
              const inMonth = date.startsWith(month);
              const n = d?.entries.length ?? 0;
              return (
                <td key={date} className={`h-32 border border-edge p-1 align-top ${d?.isToday ? "bg-brand/5 outline-2 -outline-offset-2 outline-brand" : inMonth ? "bg-surface" : "bg-surface-2"}`}>
                  <div className="flex items-center justify-between gap-1">
                    <Link
                      href={dayHref(date)}
                      aria-label={`${longDay(date, cal.tz)}${d?.isToday ? ", today" : ""}: ${n === 0 ? "nothing on" : `${n} item${n === 1 ? "" : "s"}`}${d?.school.length ? `. ${d.school.map((x) => x.text).join(". ")}` : ""}`}
                      className={`inline-flex size-7 items-center justify-center rounded-full text-sm font-bold tabular hover:bg-surface-2 ${inMonth ? "text-ink" : "text-ink-3"}`}
                    >
                      {Number(date.slice(8))}
                    </Link>
                    {d?.isToday ? <span className="text-[10px] font-bold uppercase tracking-wider text-brand">Today</span> : null}
                  </div>
                  {(d?.school ?? []).slice(0, 1).map((x) => (
                    <p key={x.key} title={x.text} className="mt-0.5 rounded border border-dashed border-ink-3 bg-surface-2 px-1 py-0.5 leading-tight text-ink">
                      <span className="block truncate font-semibold">{SCHOOL_CHIP[x.type] ?? x.label}</span>
                      <span className="block truncate text-ink-2">{x.type === "other" ? x.school : x.label}</span>
                    </p>
                  ))}
                  <ul className="mt-0.5 space-y-0.5">
                    {(d?.entries ?? []).slice(0, MAX).map((e) => {
                      const c = chipText(e, cal.tz);
                      return (
                        <li key={e.key} className={`rounded border px-1 py-0.5 leading-tight text-ink ${CHIP[e.type]}`}>
                          <span className="block truncate font-semibold">{c.kind}</span>
                          <span className="block truncate text-ink-2">
                            {c.time ? <span className="tabular">{c.time.replace(":00", "").replace(" ", "").toLowerCase()}</span> : null}
                            {c.title && c.title !== c.kind ? `${c.time ? " " : ""}${c.title}` : ""}
                          </span>
                        </li>
                      );
                    })}
                    {n > MAX ? <li className="px-1 text-ink-2">and {n - MAX} more</li> : null}
                  </ul>
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export { dayLabel };
