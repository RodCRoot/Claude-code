import Link from "next/link";
import { db } from "@/db";
import { SchoolWeekTag, num, pct } from "@/components/anywhere/activity-cards";
import { WatchMark } from "@/components/anywhere/watch-cards";
import { Card, CardBody, CardHeader, EmptyState, Table, Td, Th } from "@/components/ui";
import { BOARD_SORTS, sortBoard, workloadBoard, type ActivityWeek, type BoardSort, type WorkloadRow } from "@/lib/anywhere/activity-record";
import { requireStaff } from "@/lib/auth/viewer";
import { addDaysYmd, fmtDate } from "@/lib/time";
import { TrainingNav } from "../../_components/training-nav";
import { HeroLink, HeroStat, ModuleHero } from "../../_components/tb";

export const metadata = { title: "Workload board" };

const SORT_LABEL: Record<BoardSort, string> = { name: "Name", load: "Load this week", minutes: "Minutes this week", outside: "Share from outside", unanswered: "Checks not answered", unreviewed: "Checks to review" };

const FLAG_TEXT: Record<NonNullable<WorkloadRow["flag"]>, string> = { acwr_high: "Load ratio above the limit", acwr_low: "Load ratio below the limit", insufficient_data: "Not enough load data yet" };

function WeekCells({ w }: { w: ActivityWeek }) {
  const unanswered = w.checksDue - w.checksAnswered;
  return (
    <>
      <Td align="right" className="tabular">
        {w.teamwork.count}
      </Td>
      <Td align="right" className="tabular">
        {w.outside.count}
        {w.onYourOwn.count ? <span className="block text-xs text-ink-2">+{w.onYourOwn.count} on their own</span> : null}
      </Td>
      <Td align="right" className="tabular">
        {num(w.totalMinutes)}
        {w.watchCount > 0 ? (
          <span className="mt-0.5 block whitespace-nowrap text-xs" data-testid="watch-indicator">
            <WatchMark /> {w.watchMinutes} min
          </span>
        ) : null}
      </Td>
      <Td align="right" className="tabular">
        {num(w.totalLoad)}
        {w.unknown > 0 && w.totalLoad != null ? <span className="block text-xs text-ink-2">at least</span> : null}
      </Td>
      <Td align="right" className="tabular">
        {pct(w.outsideShare)}
      </Td>
      <Td className="tabular">
        {w.checksDue === 0 ? (
          <span className="text-ink-2">None due</span>
        ) : (
          <>
            {w.checksAnswered} of {w.checksDue}
            {unanswered > 0 ? (
              <span className="block text-xs font-semibold">
                <span aria-hidden>! </span>
                {unanswered} not answered
              </span>
            ) : null}
          </>
        )}
      </Td>
    </>
  );
}

/**
 * Coach workload board: one row per athlete in the coach's own scope, this week and last week.
 * Read only. The load flag is the existing one from the load screen and links there.
 */
export default async function WorkloadBoardPage({ searchParams }: { searchParams: Promise<{ sort?: string; unreviewed?: string }> }) {
  const viewer = await requireStaff();
  const sp = await searchParams;
  const sort: BoardSort = BOARD_SORTS.includes(sp.sort as BoardSort) ? (sp.sort as BoardSort) : "name";
  const onlyUnreviewed = sp.unreviewed === "1";
  const board = await workloadBoard(db, viewer);
  const rows = sortBoard(onlyUnreviewed ? board.rows.filter((r) => r.unreviewed > 0) : board.rows, sort);
  const href = (s: BoardSort, u: boolean) => `/training/anywhere/workload?sort=${s}${u ? "&unreviewed=1" : ""}`;
  const waiting = board.rows.reduce((n, r) => n + r.unreviewed, 0);
  const pill = (on: boolean) => `inline-flex min-h-11 items-center rounded-md border px-3 text-sm font-semibold ${on ? "border-ink bg-ink text-white" : "border-edge bg-surface text-ink hover:bg-surface-2"}`;

  return (
    <div>
      <ModuleHero
        kicker="Training · On Your Own"
        title="Workload board"
        description="What each of your athletes did this week and last week, inside and outside Teamwork, and which after-activity checks still need a coach."
        actions={
          <>
            <HeroLink href="/training/anywhere#after-checks">Checks to review</HeroLink>
            <HeroLink href="/training/anywhere/schools">School breaks</HeroLink>
          </>
        }
      >
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <HeroStat label="Athletes with activity" value={board.rows.length} hint="This week or last week" />
          <HeroStat label="Checks to review" value={waiting} hint="Answered, not yet reviewed" />
          <HeroStat label="Week" value={fmtDate(board.weekStart)} hint={`to ${fmtDate(addDaysYmd(board.weekStart, 6))}`} />
        </div>
      </ModuleHero>
      <TrainingNav viewer={viewer} current="anywhere" />

      <Card>
        <CardHeader title="Athletes" kicker={`${rows.length} shown · sorted by ${SORT_LABEL[sort].toLowerCase()}`} />
        <CardBody className="space-y-3">
          <nav aria-label="Sort the board" className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-ink-2">Sort by</span>
            {BOARD_SORTS.map((s) => (
              <Link key={s} href={href(s, onlyUnreviewed)} aria-current={s === sort ? "true" : undefined} className={pill(s === sort)}>
                {SORT_LABEL[s]}
              </Link>
            ))}
          </nav>
          <nav aria-label="Filter the board" className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-ink-2">Show</span>
            <Link href={href(sort, false)} aria-current={!onlyUnreviewed ? "true" : undefined} className={pill(!onlyUnreviewed)}>
              All athletes
            </Link>
            <Link href={href(sort, true)} aria-current={onlyUnreviewed ? "true" : undefined} className={pill(onlyUnreviewed)}>
              Has unreviewed checks
            </Link>
          </nav>

          {rows.length === 0 ? (
            <EmptyState title={onlyUnreviewed ? "No athlete has a check waiting for review" : "Nothing on record this week or last week"}>
              {onlyUnreviewed ? "Every answered check in these two weeks has been reviewed." : "Rows appear when an athlete attends a session, finishes an On Your Own session, or has an outside event that is over."}
            </EmptyState>
          ) : (
            <Table caption="Workload by athlete: this week and last week">
              <thead>
                <tr>
                  <th scope="col" rowSpan={2} className="border-b border-edge bg-th px-3 py-2 text-left text-[11px] font-bold uppercase tracking-wide text-ink-2">
                    Athlete
                  </th>
                  <th scope="colgroup" colSpan={6} className="border-b border-l border-edge bg-th px-3 py-2 text-left text-[11px] font-bold uppercase tracking-wide text-ink-2">
                    This week (from {fmtDate(board.weekStart)})
                  </th>
                  <th scope="colgroup" colSpan={6} className="border-b border-l border-edge bg-th px-3 py-2 text-left text-[11px] font-bold uppercase tracking-wide text-ink-2">
                    Last week (from {fmtDate(board.lastWeekStart)})
                  </th>
                  <th scope="col" rowSpan={2} className="border-b border-l border-edge bg-th px-3 py-2 text-left text-[11px] font-bold uppercase tracking-wide text-ink-2">
                    To review
                  </th>
                  <th scope="col" rowSpan={2} className="border-b border-edge bg-th px-3 py-2 text-left text-[11px] font-bold uppercase tracking-wide text-ink-2">
                    Load monitoring
                  </th>
                </tr>
                <tr>
                  {[0, 1].map((k) => (
                    <WeekHead key={k} />
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.athleteId}>
                    <th scope="row" className="border-b border-edge/70 px-3 py-2 text-left align-middle">
                      <Link href={`/training/anywhere/workload/${r.athleteId}`} className="font-semibold text-brand underline">
                        {r.name}
                      </Link>
                      <SchoolWeekTag tag={r.thisWeek.schoolTag} prefix="This week" className="mt-1 font-normal" />
                      <SchoolWeekTag tag={r.lastWeek.schoolTag} prefix="Last week" className="mt-1 font-normal" />
                    </th>
                    <WeekCells w={r.thisWeek} />
                    <WeekCells w={r.lastWeek} />
                    <Td>
                      {r.unreviewed > 0 ? (
                        <Link href={`/training/anywhere/workload/${r.athleteId}`} className="inline-flex min-h-11 items-center font-semibold text-brand underline">
                          <span aria-hidden>● </span>
                          {r.unreviewed} to review<span className="sr-only">: {r.name}</span>
                        </Link>
                      ) : (
                        <span className="text-ink-2">
                          <span aria-hidden>✓ </span>None waiting
                        </span>
                      )}
                    </Td>
                    <Td>
                      {r.flag ? (
                        <span className="block text-xs font-semibold">
                          <span aria-hidden>{r.flag === "insufficient_data" ? "… " : "⚠ "}</span>
                          {FLAG_TEXT[r.flag]}
                        </span>
                      ) : (
                        <span className="block text-xs text-ink-2">No flag</span>
                      )}
                      <Link href={`/science/load?athlete=${r.athleteId}`} className="inline-flex min-h-11 items-center text-sm font-semibold text-brand underline">
                        Load detail<span className="sr-only">: {r.name}</span>
                      </Link>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          <p className="text-xs text-ink-3">
            Activities are counted when they are on record: an attended Teamwork session, a finished On Your Own session, or an outside event with an answer. Session load is minutes times effort. &quot;Not known&quot; means nobody gave minutes or effort;
            it is never counted as zero, and &quot;at least&quot; marks a total with something missing. &quot;Watch&quot; under the minutes is what a watch or tracker recorded that week; a watch workout during a practice or session is counted with it, once. The load flag is the one from the load screen, with the limits set there. It describes training load only. It is not a medical opinion and does not
            say an athlete is ready or not ready to train.
            {board.quiet > 0 ? ` ${board.quiet} athlete${board.quiet === 1 ? "" : "s"} in your scope with nothing on record in these two weeks ${board.quiet === 1 ? "is" : "are"} not listed.` : ""}
          </p>
        </CardBody>
      </Card>
    </div>
  );
}

function WeekHead() {
  return (
    <>
      <Th align="right" className="border-l">
        Teamwork
      </Th>
      <Th align="right">Outside</Th>
      <Th align="right">Minutes</Th>
      <Th align="right">Load</Th>
      <Th align="right">From outside</Th>
      <Th>Checks answered</Th>
    </>
  );
}
