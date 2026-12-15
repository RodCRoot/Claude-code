import Link from "next/link";
import { db } from "@/db";
import { ReviewedLine } from "@/components/anywhere/activity-cards";
import { longDay } from "@/components/anywhere/calendar-cards";
import { Badge, ButtonLink, Card, CardBody, CardHeader, EmptyState, Table, Td, Th } from "@/components/ui";
import { afterCheckHistory, afterCheckTrends, openAfterChecks } from "@/lib/anywhere/after-check";
import { AFTER_CHECK, PARTICIPATED_LABEL } from "@/lib/anywhere/after-check-questions";
import { orgCalendarSettings } from "@/lib/anywhere/calendar-settings";
import { anywhereAccess, EVENT_KIND_LABEL } from "@/lib/anywhere/common";
import { addDaysYmd, fmtDate, localYmd } from "@/lib/time";
import { ModuleHero } from "../../training/_components/tb";
import { AnywhereTabs, AthletePills, familyContext } from "../_shared";

export const metadata = { title: "After checks" };

export default async function ChecksPage({ searchParams }: { searchParams: Promise<{ athlete?: string }> }) {
  const sp = await searchParams;
  const { v, children, child, isAthlete } = await familyContext(sp.athlete);
  const first = child?.name.split(" ")[0];
  const hero = (
    <ModuleHero kicker="On Your Own" title={isAthlete || !first ? "My after checks" : `${first}'s after checks`} description="A short check after each practice, game, school workout or private session: how long, how hard, what went well and what to work on.">
      <AthletePills base="/anywhere/checks" items={children} current={child?.athleteId} />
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
        <AnywhereTabs current="checks" athleteId={child.athleteId} multi={multi} />
        <EmptyState title="After checks are not shared with this account" />
      </div>
    );
  }
  const { tz } = await orgCalendarSettings(db, v.orgId);
  const today = localYmd(new Date(), tz);
  const [open, history] = await Promise.all([openAfterChecks(db, v, child.athleteId), afterCheckHistory(db, v, child.athleteId, { days: 90 })]);
  const trends = afterCheckTrends(history);
  const maxMinutes = Math.max(1, ...trends.map((t) => t.minutes));
  const showHealth = history.some((h) => h.health !== undefined);
  // The list shows the last week. Older days stay answerable from the calendar for up to 30 days.
  const allOpen = open?.items ?? [];
  const openItems = allOpen.filter((o) => o.date >= addDaysYmd(today, -7));
  const olderOpen = allOpen.length - openItems.length;

  return (
    <div className="mx-auto max-w-5xl">
      {hero}
      <AnywhereTabs current="checks" athleteId={child.athleteId} multi={multi} />

      <div className="space-y-4">
        <Card>
          <CardHeader title="Waiting for a check" kicker={openItems.length ? `${openItems.length} from the last 7 days` : "Nothing from the last 7 days"} />
          <CardBody>
            {openItems.length === 0 ? (
              <p className="text-sm text-ink-2">Nothing is waiting. A check opens here when a practice, game, school workout or private session is over.</p>
            ) : (
              <ul className="divide-y divide-edge">
                {openItems.map((o) => (
                  <li key={`${o.eventId}-${o.date}`} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2 first:pt-0 last:pb-0">
                    <span className="min-w-0">
                      <span className="flex flex-wrap items-center gap-1.5 font-semibold leading-snug">
                        {o.title}
                        <Badge variant="blue">{EVENT_KIND_LABEL[o.kind]}</Badge>
                      </span>
                      <span className="text-sm text-ink-2">
                        {longDay(o.date, tz)}
                        {o.source ? ` · ${o.source}` : ""}
                      </span>
                    </span>
                    {open?.canAnswer ? (
                      <ButtonLink href={`/anywhere/check/${o.eventId}/${o.date}${q}`} variant={o.inWindow ? "primary" : "secondary"} className="h-11! w-full sm:w-auto">
                        How did it go?<span className="sr-only"> {o.title}, {longDay(o.date, tz)}</span>
                      </ButtonLink>
                    ) : (
                      <span className="text-sm text-ink-3">Not answered yet</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {olderOpen > 0 ? (
              <p className="mt-2 text-sm text-ink-2">
                {olderOpen} older day{olderOpen === 1 ? " has" : "s have"} no check. They can still be answered from the{" "}
                <Link href={`/anywhere/calendar${q}`} className="font-semibold text-brand underline">
                  calendar
                </Link>{" "}
                for up to 30 days.
              </p>
            ) : null}
            <p className="mt-3 text-xs text-ink-3">A day nobody answers stays unknown. It is never counted as zero.</p>
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Trends by week" kicker="Minutes and effort for each kind of activity · last 90 days" />
          <CardBody>
            {trends.length === 0 ? (
              <p className="text-sm text-ink-2">No trend yet. It fills in as checks are sent.</p>
            ) : (
              <div className="overflow-x-auto">
                <Table caption="Minutes and average effort by week and kind of activity">
                  <thead>
                    <tr>
                      <Th>Week of</Th>
                      <Th>Kind</Th>
                      <Th align="right">Times</Th>
                      <Th align="right">Minutes</Th>
                      <Th>
                        <span className="sr-only">Minutes, drawn as a bar</span>
                      </Th>
                      <Th align="right">Average effort (0 to 10)</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {trends.map((t) => (
                      <tr key={`${t.weekStart}-${t.kind}`}>
                        <Td className="tabular">{fmtDate(t.weekStart)}</Td>
                        <Td>{EVENT_KIND_LABEL[t.kind]}</Td>
                        <Td align="right" className="tabular">
                          {t.sessions}
                        </Td>
                        <Td align="right" className="tabular">
                          {t.minutes}
                        </Td>
                        <Td className="w-32">
                          {/* Decoration only: the number is in the column before it. */}
                          <span aria-hidden className="block h-2 rounded-full bg-surface-2">
                            <span className="block h-2 rounded-full bg-ink-2" style={{ width: `${Math.max(4, Math.round((t.minutes / maxMinutes) * 100))}%` }} />
                          </span>
                        </Td>
                        <Td align="right" className="tabular">
                          {t.avgEffort ?? "Not answered"}
                        </Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              </div>
            )}
            <p className="mt-3 text-xs text-ink-3">Only checks where the athlete took part are counted. A week with no row has no answers; that is unknown, not zero.</p>
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Sent checks" kicker={`${history.length} in the last 90 days`} />
          <CardBody>
            {history.length === 0 ? (
              <p className="text-sm text-ink-2">No checks have been sent yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <Table caption="After-activity checks sent in the last 90 days">
                  <thead>
                    <tr>
                      <Th>Day</Th>
                      <Th>What</Th>
                      <Th>Took part</Th>
                      <Th align="right">Minutes</Th>
                      <Th align="right">Effort</Th>
                      {showHealth ? <Th>Body</Th> : null}
                      <Th>Notes</Th>
                      <Th>Coach</Th>
                      <Th>
                        <span className="sr-only">Open</span>
                      </Th>
                    </tr>
                  </thead>
                  <tbody>
                    {history.map((h) => (
                      <tr key={h.id}>
                        <Td className="whitespace-nowrap tabular">{fmtDate(h.date)}</Td>
                        <Td>
                          <span className="font-semibold">{h.title}</span>
                          <span className="block text-xs text-ink-2">
                            {EVENT_KIND_LABEL[h.kind]}
                            {h.loggedAs === "guardian" ? ` · ${AFTER_CHECK.loggedByParent}` : h.loggedAs === "staff" ? " · Entered by staff" : ""}
                          </span>
                        </Td>
                        <Td>{PARTICIPATED_LABEL[h.participated]}</Td>
                        <Td align="right" className="tabular">
                          {h.durationMinutes ?? ""}
                        </Td>
                        <Td align="right" className="tabular">
                          {h.rpe ?? ""}
                        </Td>
                        {showHealth ? (
                          <Td className="text-xs">
                            {h.health
                              ? [h.health.hurt ? (h.health.sharp ? "Sharp pain reported" : "Something hurt") : null, h.health.soreness != null ? `Soreness ${h.health.soreness}` : null, h.health.fatigue != null ? `Tiredness ${h.health.fatigue}` : null].filter(Boolean).join(" · ")
                              : ""}
                          </Td>
                        ) : null}
                        <Td className="max-w-64 text-xs">
                          {[h.wentWell ? `Went well: ${h.wentWell}` : null, h.improve ? `To work on: ${h.improve}` : null, h.coachNote ? `For the coach: ${h.coachNote}` : null].filter(Boolean).map((x) => (
                            <span key={x} className="block">
                              {x}
                            </span>
                          ))}
                        </Td>
                        <Td className="min-w-40">
                          <ReviewedLine review={h.review} tz={tz} />
                        </Td>
                        <Td>
                          {h.eventId ? (
                            <Link href={`/anywhere/check/${h.eventId}/${h.date}${q}`} className="inline-flex min-h-11 items-center text-sm font-semibold text-brand underline">
                              Open<span className="sr-only">: {h.title}, {fmtDate(h.date)}</span>
                            </Link>
                          ) : null}
                        </Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              </div>
            )}
          </CardBody>
        </Card>
      </div>
    </div>
  );
}
