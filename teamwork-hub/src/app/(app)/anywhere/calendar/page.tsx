import Link from "next/link";
import { db } from "@/db";
import { AgendaList, MonthGrid, RecommendationsCard } from "@/components/anywhere/calendar-cards";
import { DaySuggestions } from "@/components/anywhere/day-suggestions";
import { MySchoolCard } from "@/components/anywhere/school-cards";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Badge, Callout, Card, CardBody, CardHeader, EmptyState, Field, Input, NotConfigured, Select } from "@/components/ui";
import { CALENDAR_LINK_CONTENTS } from "@/db/schema";
import { addMonths, athleteCalendar, isMonth, isYmd, monthGrid } from "@/lib/anywhere/calendar";
import { calendarLinksConfigured, linksForAthlete, MAX_LINKS_PER_ATHLETE, type LinkView } from "@/lib/anywhere/calendar-links";
import { orgCalendarSettings } from "@/lib/anywhere/calendar-settings";
import { LINK_CONTENT_LABEL } from "@/lib/anywhere/common";
import { athleteSchools } from "@/lib/anywhere/school-calendars";
import { AuthzError } from "@/lib/authz/policy";
import { addDaysYmd, fmt, fmtDate, localToUtc, localYmd, startOfWeekYmd } from "@/lib/time";
import { ModuleHero } from "../../training/_components/tb";
import { AnywhereTabs, AthletePills, familyContext } from "../_shared";
import { confirmLinkAction, refreshLinkAction, removeLinkAction, replaceLinkAction, stageLinkAction, updateLinkAction } from "./actions";

export const metadata = { title: "Calendar" };

const when = (d: Date | null, tz: string) => (d ? fmt(d, "MMM d, h:mm a", tz) : "never");

function LinkCard({ l, tz }: { l: LinkView; tz: string }) {
  const p = l.preview;
  return (
    <li className="py-3 first:pt-0 last:pb-0">
      <p className="flex flex-wrap items-center gap-1.5 font-semibold leading-snug">
        {l.label}
        <Badge>{LINK_CONTENT_LABEL[l.content]}</Badge>
        {l.status === "pending" ? <Badge variant="yellow">Waiting for you to confirm</Badge> : null}
      </p>
      <p className="text-sm text-ink-2">
        {/* Only the host and a masked tail are ever shown. The full address is a private key to the calendar. */}
        <span className="break-all">
          {l.host}
          {l.tail ? ` · ends in ${l.tail}` : ""}
        </span>
        {l.status === "active" ? (l.hasAddress ? ` · Last refreshed ${when(l.lastOkAt, tz)}` : " · No address stored") : ""}
      </p>
      {l.lastError ? (
        <Callout tone="warn" className="mt-2">
          Last try ({when(l.lastFetchedAt, tz)}): {l.lastError}
          {l.retryAt ? ` It will be tried again after ${when(l.retryAt, tz)}.` : ""} The events already on the calendar stay as they are.
        </Callout>
      ) : null}

      {p ? (
        <div className="mt-2 rounded-md border border-edge bg-surface-2 p-3">
          <p className="text-sm font-semibold">
            {p.replacing ? "Preview of the new address" : "Preview"}: {p.total} event{p.total === 1 ? "" : "s"} found
            {p.byKind.length ? ` (${p.byKind.map((k) => `${k.count} ${k.label.toLowerCase()}`).join(", ")})` : ""}
          </p>
          {p.replacing ? (
            <p className="text-xs text-ink-2">
              New address: {p.host}
              {p.tail ? ` · ends in ${p.tail}` : ""}
            </p>
          ) : null}
          {p.warnings.length ? (
            <ul className="mt-1 list-disc space-y-0.5 pl-4 text-sm text-ink-2">
              {p.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          ) : null}
          {p.first.length ? (
            <ul className="mt-2 divide-y divide-edge rounded-md border border-edge bg-surface text-sm" aria-label="First events found">
              {p.first.map((e, i) => (
                <li key={`${e.title}-${e.date}-${i}`} className="px-2.5 py-1.5">
                  <span className="font-semibold">{e.title}</span> <span className="text-ink-3">({e.kindLabel})</span>
                  <span className="block text-xs text-ink-2">
                    {e.weekly ? "Weekly, next on " : ""}
                    {fmtDate(e.date)}
                    {e.time ? ` at ${e.time}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1 text-sm text-ink-2">No events were found in this calendar.</p>
          )}
          <ActionForm action={confirmLinkAction} className="mt-3">
            <input type="hidden" name="linkId" value={l.id} />
            <DaySuggestions items={p.suggestions.map((x) => ({ uid: x.uid, title: x.title, when: `${x.weekly ? "weekly, next on " : ""}${fmtDate(x.date)}`, suggest: x.suggest }))} />
            <div className="flex flex-wrap gap-2">
              <SubmitButton name="do" value="confirm" size="lg" className="flex-1">
                {p.replacing ? "Use the new address" : "Add these to the calendar"}
              </SubmitButton>
              <SubmitButton name="do" value="discard" variant="secondary" size="lg">
                Discard
              </SubmitButton>
            </div>
          </ActionForm>
          <p className="mt-2 text-xs text-ink-3">Nothing is added until you confirm. A preview nobody confirms is deleted after a day.</p>
        </div>
      ) : null}

      {l.status === "active" ? (
        <div className="mt-1 flex flex-wrap items-start gap-x-4 gap-y-1">
          {l.hasAddress ? (
            <ActionForm action={refreshLinkAction}>
              <input type="hidden" name="linkId" value={l.id} />
              <SubmitButton variant="secondary" className="h-11!" pendingText="Reading...">
                Refresh now<span className="sr-only">: {l.label}</span>
              </SubmitButton>
            </ActionForm>
          ) : null}
          <details>
            <summary className="inline-flex min-h-11 cursor-pointer items-center text-sm font-semibold text-brand underline">
              Change or remove<span className="sr-only">: {l.label}</span>
            </summary>
            <div className="mt-2 space-y-4 rounded-md border border-edge bg-surface-2 p-3">
              <ActionForm action={updateLinkAction} className="space-y-2">
                <input type="hidden" name="linkId" value={l.id} />
                <Field label="Name" htmlFor={`ln-${l.id}`}>
                  <Input id={`ln-${l.id}`} name="label" defaultValue={l.label} maxLength={60} required className="h-11 text-base" />
                </Field>
                <Field label="What is on this calendar" htmlFor={`lc-${l.id}`}>
                  <Select id={`lc-${l.id}`} name="content" defaultValue={l.content} className="h-11 text-base">
                    {CALENDAR_LINK_CONTENTS.map((c) => (
                      <option key={c} value={c}>
                        {LINK_CONTENT_LABEL[c]}
                      </option>
                    ))}
                  </Select>
                </Field>
                <SubmitButton variant="secondary" className="h-11!">
                  Save
                </SubmitButton>
              </ActionForm>
              <ActionForm action={replaceLinkAction} resetOnSuccess className="space-y-2">
                <input type="hidden" name="linkId" value={l.id} />
                <Field label="Replace the address" htmlFor={`lu-${l.id}`} hint="Paste the new link. You will see a preview first. The old address is deleted when you confirm.">
                  <Input id={`lu-${l.id}`} name="url" type="text" inputMode="url" autoComplete="off" spellCheck={false} maxLength={2000} required className="h-11 text-base" />
                </Field>
                <SubmitButton variant="secondary" className="h-11!" pendingText="Reading...">
                  Check the new address
                </SubmitButton>
              </ActionForm>
              <ActionForm action={removeLinkAction}>
                <input type="hidden" name="linkId" value={l.id} />
                <SubmitButton variant="outline" className="h-11!" confirm={`Remove "${l.label}"? Its upcoming events leave the calendar and the stored address is deleted. Days that were already logged stay in the history.`}>
                  Remove this calendar
                </SubmitButton>
              </ActionForm>
            </div>
          </details>
        </div>
      ) : null}
    </li>
  );
}

export default async function CalendarPage({ searchParams }: { searchParams: Promise<{ athlete?: string; month?: string; week?: string; view?: string }> }) {
  const sp = await searchParams;
  const { v, children, child, isAthlete } = await familyContext(sp.athlete);
  const first = child?.name.split(" ")[0];
  const hero = (
    <ModuleHero kicker="On Your Own" title={isAthlete || !first ? "My calendar" : `${first}'s calendar`} description="Team practices and games, school workouts, private training and Teamwork sessions in one place, with the gym days that fit best.">
      <AthletePills base="/anywhere/calendar" items={children} current={child?.athleteId} />
    </ModuleHero>
  );
  if (!child) {
    return (
      <div className="mx-auto max-w-5xl">
        {hero}
        <EmptyState title="No athletes linked to your account yet">Ask the front desk to link your athlete to your account.</EmptyState>
      </div>
    );
  }
  const multi = children.length > 1;
  const athleteParam = multi ? child.athleteId : null;
  const now = new Date();

  // One load covers both views: the month grid always contains the week shown in the list.
  let cal;
  let grid;
  let month: string;
  let weekStart: string;
  try {
    const today = localYmd(now, (await orgCalendarSettings(db, v.orgId)).tz);
    weekStart = startOfWeekYmd(isYmd(sp.week) ? sp.week : today);
    month = isMonth(sp.month) ? sp.month : (isYmd(sp.week) ? addDaysYmd(weekStart, 3) : today).slice(0, 7);
    grid = monthGrid(month);
    // A week picked by hand can sit outside the month grid: widen the range to hold both.
    const from = weekStart < grid.from ? weekStart : grid.from;
    const weekEnd = addDaysYmd(weekStart, 6);
    const to = weekEnd > grid.to ? weekEnd : grid.to;
    cal = await athleteCalendar(db, v, child.athleteId, { from, to }, now);
  } catch (e) {
    if (!(e instanceof AuthzError)) throw e;
    return (
      <div className="mx-auto max-w-5xl">
        {hero}
        <AnywhereTabs current="calendar" athleteId={child.athleteId} multi={multi} />
        <EmptyState title="The calendar is not shared with this account" />
      </div>
    );
  }
  const tz = cal.tz;
  const editable = cal.access.canEditSeason;
  const links = editable ? await linksForAthlete(db, v, child.athleteId, now) : [];
  const schools = editable ? await athleteSchools(db, v, child.athleteId, cal.today) : null;
  const configured = calendarLinksConfigured();
  // An explicit choice shows that view at every width. With none, phones get the list and wide screens the month.
  const view = sp.view === "month" || sp.view === "list" ? sp.view : isYmd(sp.week) ? "list" : isMonth(sp.month) ? "month" : null;
  const q = (extra: Record<string, string>) => {
    const u = new URLSearchParams({ ...(athleteParam ? { athlete: athleteParam } : {}), ...extra });
    const s = u.toString();
    return `/anywhere/calendar${s ? `?${s}` : ""}`;
  };
  const weekDays = cal.days.filter((d) => d.date >= weekStart && d.date <= addDaysYmd(weekStart, 6));
  const monthName = fmt(localToUtc(`${month}-01`, "12:00", tz), "MMMM yyyy", tz);
  const navLink = "inline-flex min-h-11 items-center rounded-md border border-edge bg-surface px-3 text-sm font-semibold text-ink hover:bg-surface-2";
  const active = links.filter((l) => l.status === "active").length;

  return (
    <div className="mx-auto max-w-6xl">
      {hero}
      <AnywhereTabs current="calendar" athleteId={child.athleteId} multi={multi} />

      <div className="space-y-4">
        <div className="min-w-0 space-y-4">
          <nav aria-label="Calendar view" className="flex flex-wrap items-center gap-2">
            <Link href={q({ view: "list" })} aria-current={view === "list" ? "true" : undefined} className={navLink}>
              List by day
            </Link>
            <Link href={q({ view: "month" })} aria-current={view === "month" ? "true" : undefined} className={navLink}>
              Month
            </Link>
            <Link href={q({})} className={navLink}>
              Today
            </Link>
          </nav>

          <section aria-labelledby="cal-list-h" className={view === "list" ? "" : view === "month" ? "hidden" : "lg:hidden"}>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h2 id="cal-list-h" className="text-lg font-extrabold">
                Week of {fmtDate(weekStart)}
              </h2>
              <div className="flex gap-2">
                <Link href={q({ week: addDaysYmd(weekStart, -7) })} className={navLink}>
                  <span aria-hidden>←</span>
                  <span className="ml-1">Earlier week</span>
                </Link>
                <Link href={q({ week: addDaysYmd(weekStart, 7) })} className={navLink}>
                  <span className="mr-1">Later week</span>
                  <span aria-hidden>→</span>
                </Link>
              </div>
            </div>
            <AgendaList cal={cal} days={weekDays} athleteParam={athleteParam} editable={editable} />
          </section>

          <section aria-labelledby="cal-month-h" className={view === "month" ? "" : view === "list" ? "hidden" : "hidden lg:block"}>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h2 id="cal-month-h" className="text-lg font-extrabold">
                {monthName}
              </h2>
              <div className="flex gap-2">
                <Link href={q({ month: addMonths(month, -1) })} className={navLink}>
                  <span aria-hidden>←</span>
                  <span className="ml-1">Earlier month</span>
                </Link>
                <Link href={q({ month: addMonths(month, 1) })} className={navLink}>
                  <span className="mr-1">Later month</span>
                  <span aria-hidden>→</span>
                </Link>
              </div>
            </div>
            <div className="overflow-x-auto rounded-md border border-edge bg-surface">
              <div className="min-w-[46rem]">
                <MonthGrid cal={cal} weeks={grid.weeks} month={month} dayHref={(date) => `${q({ week: startOfWeekYmd(date) })}#day-${date}`} />
              </div>
            </div>
            <p className="mt-2 text-xs text-ink-3">Pick a day number to open that week as a list. Every entry says what it is in words: Practice, Game, School workout, Private training, Teamwork, or Recommended.</p>
          </section>
        </div>

        <div className="grid min-w-0 items-start gap-4 lg:grid-cols-2 [&>*]:min-w-0">
          <RecommendationsCard recs={cal.recommendations} tz={tz} firstName={cal.firstName} isAthlete={isAthlete} />

          {editable ? (
            <Card>
              <CardHeader title="Linked calendars" kicker={`${active} of ${MAX_LINKS_PER_ATHLETE} linked · refreshed about once a day`} />
              <CardBody className="space-y-3">
                {links.length ? (
                  <ul className="divide-y divide-edge">
                    {links.map((l) => (
                      <LinkCard key={l.id} l={l} tz={tz} />
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-ink-2">No calendar is linked yet. Link a team schedule, a school workout calendar or a private training calendar and its events show up here on their own.</p>
                )}
                {!configured ? (
                  <NotConfigured provider="Calendar links" envVars={["CALENDAR_TOKEN_KEY"]}>
                    Calendar addresses are stored encrypted, and this server has no key for that yet, so links cannot be added or refreshed. Nothing was fetched. You can still upload a calendar file under My Season.
                  </NotConfigured>
                ) : links.length >= MAX_LINKS_PER_ATHLETE ? (
                  <p className="text-sm text-ink-2">That is the most calendars one athlete can link ({MAX_LINKS_PER_ATHLETE}). Remove one to add another.</p>
                ) : (
                  <details open={links.length === 0}>
                    <summary className="inline-flex min-h-11 cursor-pointer items-center text-sm font-semibold text-brand underline">Link a calendar</summary>
                    <ActionForm action={stageLinkAction} resetOnSuccess className="mt-2 space-y-3">
                      <input type="hidden" name="athleteId" value={child.athleteId} />
                      <Field label="Name" htmlFor="cl-label" required hint="For example: Varsity schedule">
                        <Input id="cl-label" name="label" maxLength={60} required className="h-12 text-base" />
                      </Field>
                      <Field label="What is on this calendar" htmlFor="cl-content">
                        <Select id="cl-content" name="content" defaultValue="team" className="h-12 text-base">
                          {CALENDAR_LINK_CONTENTS.map((c) => (
                            <option key={c} value={c}>
                              {LINK_CONTENT_LABEL[c]}
                            </option>
                          ))}
                        </Select>
                      </Field>
                      <Field label="Calendar link" htmlFor="cl-url" required hint="Paste the subscribe or share link from the calendar app. It starts with https:// or webcal://. Treat it like a password: anyone who has it can read that calendar.">
                        <Input id="cl-url" name="url" type="text" inputMode="url" autoComplete="off" spellCheck={false} maxLength={2000} required className="h-12 text-base" />
                      </Field>
                      <SubmitButton size="lg" className="w-full" pendingText="Reading the calendar...">
                        Read and preview
                      </SubmitButton>
                      <p className="text-xs text-ink-3">The link is stored encrypted. After saving, only the site name and the last four characters are shown. Teamwork reads the calendar; it never changes it.</p>
                    </ActionForm>
                  </details>
                )}
              </CardBody>
            </Card>
          ) : null}

          {schools ? <MySchoolCard athleteId={child.athleteId} schools={schools} firstName={cal.firstName} isAthlete={isAthlete} /> : null}

          <Card>
            <CardBody className="text-sm text-ink-2">
              <p>
                To type in a season by hand or upload a calendar file, use{" "}
                <Link href={`/anywhere/season${athleteParam ? `?athlete=${athleteParam}` : ""}`} className="font-semibold text-brand underline">
                  My Season
                </Link>
                .
              </p>
            </CardBody>
          </Card>
        </div>
      </div>
    </div>
  );
}
