import Link from "next/link";
import { db } from "@/db";
import { ActivityTable, num, pct, WeekNav, WeekTotals, SchoolWeekTag } from "@/components/anywhere/activity-cards";
import { Callout, Card, CardBody, CardHeader, EmptyState, Table, Td, Th } from "@/components/ui";
import { athleteActivity } from "@/lib/anywhere/activity-record";
import { isYmd } from "@/lib/anywhere/calendar";
import { orgCalendarSettings } from "@/lib/anywhere/calendar-settings";
import { anywhereAccess } from "@/lib/anywhere/common";
import { addDaysYmd, fmtDate, localYmd, startOfWeekYmd } from "@/lib/time";
import { ModuleHero } from "../../training/_components/tb";
import { AnywhereTabs, AthletePills, familyContext } from "../_shared";

export const metadata = { title: "All activity" };

/**
 * Athlete and family: everything on record for one week (Teamwork sessions, On Your Own sessions
 * and outside events), the week's totals by source, how many checks were answered and which ones
 * a coach reviewed. Read only. Opening this page sends nothing and marks nothing.
 */
export default async function ActivityPage({ searchParams }: { searchParams: Promise<{ athlete?: string; week?: string }> }) {
  const sp = await searchParams;
  const { v, children, child, isAthlete } = await familyContext(sp.athlete);
  const first = child?.name.split(" ")[0];
  const hero = (
    <ModuleHero kicker="On Your Own" title={isAthlete || !first ? "All my activity" : `${first}'s activity`} description="Everything on record in one place: Teamwork sessions, On Your Own sessions, and practices, games and workouts outside Teamwork.">
      <AthletePills base="/anywhere/activity" items={children} current={child?.athleteId} />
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
  const q = multi ? `?athlete=${child.athleteId}` : "";
  const access = await anywhereAccess(db, v, child.athleteId);
  if (!access?.canSeeTraining) {
    return (
      <div className="mx-auto max-w-5xl">
        {hero}
        <AnywhereTabs current="activity" athleteId={child.athleteId} multi={multi} />
        <EmptyState title="Training activity is not shared with this account" />
      </div>
    );
  }
  const { tz } = await orgCalendarSettings(db, v.orgId);
  const today = localYmd(new Date(), tz);
  const thisWeek = startOfWeekYmd(today);
  const asked = isYmd(sp.week) ? startOfWeekYmd(sp.week) : thisWeek;
  const weekStart = asked > thisWeek ? thisWeek : asked;
  // Eight weeks ending with the chosen week: the list shows the chosen week, the table below shows all eight.
  const rec = await athleteActivity(db, v, child.athleteId, { from: addDaysYmd(weekStart, -49), to: addDaysYmd(weekStart, 6) });
  const week = rec.weeks.find((w) => w.weekStart === weekStart);
  const items = rec.items.filter((i) => i.date >= weekStart && i.date <= addDaysYmd(weekStart, 6));
  const asking = rec.items.filter((i) => i.watch?.asking);
  const hrefFor = (w: string) => `/anywhere/activity?week=${w}${multi ? `&athlete=${child.athleteId}` : ""}`;

  return (
    <div className="mx-auto max-w-5xl">
      {hero}
      <AnywhereTabs current="activity" athleteId={child.athleteId} multi={multi} />

      <div className="space-y-4">
        <Card>
          <CardHeader title={weekStart === thisWeek ? "This week" : `Week of ${fmtDate(weekStart)}`} kicker={`${fmtDate(weekStart)} to ${fmtDate(addDaysYmd(weekStart, 6))} · Monday to Sunday`} />
          <CardBody className="space-y-4">
            <WeekNav weekStart={weekStart} currentWeekStart={thisWeek} hrefFor={hrefFor} prev={addDaysYmd(weekStart, -7)} next={addDaysYmd(weekStart, 7)} />
            {week ? <WeekTotals week={week} firstName={rec.firstName} /> : null}
          </CardBody>
        </Card>

        {asking.length ? (
          <Callout tone="warn" title={`Was this ${isAthlete ? "your" : `${rec.firstName}'s`} practice?`}>
            <p>
              {asking.length === 1 ? "A watch workout" : `${asking.length} watch workouts`} could be the same activity as something already on the record. The Hub could not tell from the times, so it is listed on its own until someone answers.
            </p>
            <ul className="mt-1">
              {asking.slice(0, 5).map((i) => (
                <li key={i.key}>
                  <Link href={`${i.watch!.href}${q}`} className="inline-flex min-h-11 items-center font-semibold text-brand underline">
                    {i.title}, {fmtDate(i.date)}
                  </Link>
                </li>
              ))}
            </ul>
          </Callout>
        ) : null}

        <Card>
          <CardHeader title="What happened" kicker={`${items.length} on record this week · newest first`} />
          <CardBody>
            {items.length === 0 ? (
              <p className="text-sm text-ink-2">Nothing is on record for this week yet. Teamwork sessions appear when they are attended; outside events appear once they are over.</p>
            ) : (
              <ActivityTable
                items={items}
                tz={tz}
                caption={`Everything on record for the week of ${fmtDate(weekStart)}`}
                watchQuery={q}
                action={(i) =>
                  i.checkHref && (i.status !== "not_answered" || rec.canAnswer) ? (
                    <Link href={`${i.checkHref}${q}`} className="inline-flex min-h-11 items-center text-sm font-semibold text-brand underline">
                      {i.status === "not_answered" ? "Answer" : "Open"}
                      <span className="sr-only">
                        : {i.title}, {fmtDate(i.date)}
                      </span>
                    </Link>
                  ) : null
                }
              />
            )}
            <p className="mt-3 text-xs text-ink-3">
              &quot;Reviewed by&quot; appears only after a coach has opened the answers and marked them reviewed. Body and soreness answers are not shown on this page; they stay on the check itself for people who may see health information.
            </p>
            <p className="mt-2 text-xs text-ink-3">
              {week && week.watchCount > 0 ? "A line marked Watch has minutes recorded by a watch. " : "No watch workouts this week. "}
              <Link href={`/anywhere/devices${q}`} className="font-semibold text-brand underline">
                Watch and tracker connection
              </Link>
            </p>
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Week by week" kicker="The chosen week and the seven before it" />
          <CardBody>
            <div className="overflow-x-auto">
              <Table caption="Weekly activity, load by source, and checks answered and reviewed">
                <thead>
                  <tr>
                    <Th>Week of</Th>
                    <Th align="right">Teamwork</Th>
                    <Th align="right">Outside</Th>
                    <Th align="right">On Your Own</Th>
                    <Th align="right">Minutes</Th>
                    <Th align="right">Session load</Th>
                    <Th align="right">From outside</Th>
                    <Th>Checks answered</Th>
                    <Th>Reviewed by a coach</Th>
                  </tr>
                </thead>
                <tbody>
                  {rec.weeks.map((w) => (
                    <tr key={w.weekStart}>
                      <Td className="whitespace-nowrap tabular">
                        <Link href={hrefFor(w.weekStart)} className="font-semibold text-brand underline">
                          {fmtDate(w.weekStart)}
                        </Link>
                        <SchoolWeekTag tag={w.schoolTag} className="mt-1 whitespace-normal font-normal" />
                      </Td>
                      <Td align="right" className="tabular">
                        {w.teamwork.count}
                      </Td>
                      <Td align="right" className="tabular">
                        {w.outside.count}
                      </Td>
                      <Td align="right" className="tabular">
                        {w.onYourOwn.count}
                      </Td>
                      <Td align="right" className="tabular">
                        {num(w.totalMinutes)}
                      </Td>
                      <Td align="right" className="tabular">
                        {num(w.totalLoad)}
                      </Td>
                      <Td align="right" className="tabular">
                        {pct(w.outsideShare)}
                      </Td>
                      <Td className="tabular">{w.checksDue === 0 ? "None due" : `${w.checksAnswered} of ${w.checksDue}`}</Td>
                      <Td className="tabular">{w.checksReviewed + w.checksUnreviewed === 0 ? "Nothing to review" : `${w.checksReviewed} of ${w.checksReviewed + w.checksUnreviewed}`}</Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </div>
            <p className="mt-3 text-xs text-ink-3">&quot;Not known&quot; means no minutes or effort were given that week. It is not zero.</p>
          </CardBody>
        </Card>
      </div>
    </div>
  );
}
