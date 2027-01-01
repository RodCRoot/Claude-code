import Link from "next/link";
import { Badge, Table, Td, Th } from "@/components/ui";
import type { CheckReview } from "@/lib/anywhere/after-check";
import { ACTIVITY_SOURCE_LABEL, RECORDED_BY_LABEL, type ActivityItem, type ActivitySource, type ActivityWeek, type SourceTotals } from "@/lib/anywhere/activity-record";
import { fmtDate } from "@/lib/time";

/**
 * "All activity" pieces shared by the athlete and family page and the coach pages. Every state is
 * written in words (and an icon where it helps); nothing is told by colour alone. Unknown values
 * read "Not known" or "Not answered" and are never shown as 0.
 */

export const NOT_KNOWN = "Not known";
export const num = (n: number | null) => (n == null ? NOT_KNOWN : String(n));
export const pct = (share: number | null) => (share == null ? NOT_KNOWN : `${Math.round(share * 100)}%`);

/** "Reviewed by Tess on Dec 12" with the coach's note. Only ever rendered from a stored review. */
export function ReviewedLine({ review, tz, className }: { review: CheckReview | null | undefined; tz: string; className?: string }) {
  if (review === undefined) return null;
  if (review === null) return <span className={`text-xs text-ink-2 ${className ?? ""}`}>Not reviewed by a coach yet</span>;
  return (
    <span className={`block text-xs ${className ?? ""}`}>
      <span className="font-semibold text-ink">
        <span aria-hidden>✓ </span>Reviewed by {review.by} on {fmtDate(review.at, tz)}
      </span>
      {review.note ? <span className="block text-ink-2">Coach&apos;s note: {review.note}</span> : null}
    </span>
  );
}

const STATUS_TEXT: Record<ActivityItem["status"], string> = { logged: "On record", not_answered: "Not answered", cancelled: "Cancelled", did_not_go: "Did not go" };

export function SourceBadge({ source }: { source: ActivitySource }) {
  return <Badge variant={source === "teamwork" ? "brand" : source === "outside" ? "blue" : "neutral"}>{ACTIVITY_SOURCE_LABEL[source]}</Badge>;
}

/** The chronological list. `action` renders the last cell (answer link for a family, review form for a coach). */
export function ActivityTable({ items, tz, caption, action, watchQuery = "" }: { items: ActivityItem[]; tz: string; caption: string; action?: (i: ActivityItem) => React.ReactNode; /** Added to watch links ("?athlete=..."). */ watchQuery?: string }) {
  return (
    <div className="overflow-x-auto">
      <Table caption={caption}>
        <thead>
          <tr>
            <Th>Day</Th>
            <Th>What</Th>
            <Th>Where</Th>
            <Th align="right">Minutes</Th>
            <Th align="right">Effort (0 to 10)</Th>
            <Th align="right">Session load</Th>
            <Th>Coach</Th>
            {action ? (
              <Th>
                <span className="sr-only">Actions</span>
              </Th>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {items.map((i) => {
            const happened = i.status === "logged";
            const blank = i.status === "not_answered" ? "Not answered" : happened ? "Not recorded" : "";
            return (
              <tr key={i.key}>
                <Td className="whitespace-nowrap tabular">{fmtDate(i.date)}</Td>
                <Td>
                  <span className="font-semibold">{i.title || i.type}</span>
                  <span className="block text-xs text-ink-2">
                    {i.type}
                    {i.from && i.from !== "Teamwork" ? ` · ${i.from}` : ""}
                    {i.recordedBy ? ` · ${i.recordedBy === "device" && i.watch ? `Recorded by ${i.watch.label}` : RECORDED_BY_LABEL[i.recordedBy]}` : ""}
                  </span>
                  {i.status !== "logged" ? <span className="block text-xs font-semibold">{STATUS_TEXT[i.status]}</span> : null}
                  {i.watch ? (
                    <span className="mt-1 block text-xs">
                      <Badge variant="blue">Watch</Badge>{" "}
                      <Link href={`${i.watch.href}${watchQuery}`} className="font-semibold text-brand underline">
                        {i.watch.own ? (i.watch.asking ? "Was this something already on the record? Answer" : i.effort == null ? "Rate the effort" : "Open the watch entry") : `Watch: ${i.watch.minutes} min`}
                        <span className="sr-only">
                          : {i.title}, {fmtDate(i.date)}
                        </span>
                      </Link>
                      {!i.watch.own && i.watch.count > 1 ? <span className="text-ink-2"> ({i.watch.count} recordings)</span> : null}
                    </span>
                  ) : null}
                </Td>
                <Td>
                  <SourceBadge source={i.source} />
                </Td>
                <Td align="right" className="tabular">
                  {i.minutes ?? <span className="text-xs text-ink-2">{blank}</span>}
                  {i.watch?.own ? <span className="block text-xs text-ink-2">from the watch</span> : null}
                </Td>
                <Td align="right" className="tabular">
                  {i.effort ?? <span className="text-xs text-ink-2">{i.watch?.own ? "Not answered" : blank}</span>}
                </Td>
                <Td align="right" className="tabular">
                  {i.load ?? <span className="text-xs text-ink-2">{happened || i.status === "not_answered" ? NOT_KNOWN : ""}</span>}
                </Td>
                <Td className="min-w-40">
                  <ReviewedLine review={i.review} tz={tz} />
                </Td>
                {action ? <Td>{action(i)}</Td> : null}
              </tr>
            );
          })}
        </tbody>
      </Table>
    </div>
  );
}

function TotalsRow({ label, t }: { label: string; t: SourceTotals }) {
  return (
    <tr>
      <th scope="row" className="border-b border-edge/70 px-3 py-2 text-left font-semibold">
        {label}
      </th>
      <Td align="right" className="tabular">
        {t.count}
      </Td>
      <Td align="right" className="tabular">
        {num(t.minutes)}
      </Td>
      <Td align="right" className="tabular">
        {num(t.load)}
        {t.unknown > 0 ? <span className="block text-xs text-ink-2">{t.unknown} not counted</span> : null}
      </Td>
    </tr>
  );
}

/** One week's totals by source, with the answered and reviewed counts in words. */
/** A small text tag for a week that contains school days off. Text only; says nothing about training. */
export function SchoolWeekTag({ tag, prefix, className }: { tag: string | null | undefined; prefix?: string; className?: string }) {
  if (!tag) return null;
  return (
    <span className={`block w-fit rounded border border-dashed border-ink-3 bg-surface-2 px-1.5 py-0.5 text-xs font-semibold text-ink ${className ?? ""}`}>
      {prefix ? `${prefix}: ` : ""}
      {tag}
    </span>
  );
}

export function WeekTotals({ week, firstName }: { week: ActivityWeek; firstName: string }) {
  const unanswered = week.checksDue - week.checksAnswered;
  return (
    <div className="space-y-3">
      <SchoolWeekTag tag={week.schoolTag} />
      <div className="overflow-x-auto">
        <Table caption={`Totals for the week of ${fmtDate(week.weekStart)}, by where the activity happened`}>
          <thead>
            <tr>
              <Th>Where</Th>
              <Th align="right">Activities</Th>
              <Th align="right">Minutes</Th>
              <Th align="right">Session load</Th>
            </tr>
          </thead>
          <tbody>
            <TotalsRow label="Teamwork" t={week.teamwork} />
            <TotalsRow label="Outside Teamwork" t={week.outside} />
            <TotalsRow label="On Your Own" t={week.onYourOwn} />
            {week.other.count > 0 || week.other.unknown > 0 ? <TotalsRow label="Other" t={week.other} /> : null}
            <tr className="font-semibold">
              <th scope="row" className="border-b border-edge/70 px-3 py-2 text-left">
                Whole week
              </th>
              <Td align="right" className="tabular">
                {week.activities}
              </Td>
              <Td align="right" className="tabular">
                {num(week.totalMinutes)}
              </Td>
              <Td align="right" className="tabular">
                {num(week.totalLoad)}
                {week.unknown > 0 && week.totalLoad != null ? <span className="block text-xs font-normal text-ink-2">at least; {week.unknown} not counted</span> : null}
              </Td>
            </tr>
          </tbody>
        </Table>
      </div>
      <ul className="space-y-1 text-sm">
        <li>
          <span className="font-semibold">After-activity checks:</span>{" "}
          {week.checksDue === 0 ? "none due this week." : `${week.checksAnswered} of ${week.checksDue} answered${unanswered > 0 ? `, ${unanswered} not answered` : ""}.`}
        </li>
        <li>
          <span className="font-semibold">Reviewed by a coach:</span>{" "}
          {week.checksReviewed + week.checksUnreviewed === 0 ? "nothing to review yet." : `${week.checksReviewed} of ${week.checksReviewed + week.checksUnreviewed} answered checks.`}
        </li>
        {week.watchCount > 0 ? (
          <li>
            <span className="font-semibold">Watch or tracker:</span> {week.watchCount} workout{week.watchCount === 1 ? "" : "s"}, {week.watchMinutes} min recorded. Each one is counted once: with the practice, game or session it belongs to, or on its own.
            {week.watchAsking > 0 ? ` ${week.watchAsking} waiting for an answer.` : ""}
          </li>
        ) : null}
        <li>
          <span className="font-semibold">Share of load from outside Teamwork:</span> {week.outsideShare == null ? `${NOT_KNOWN}.` : `${pct(week.outsideShare)}${week.unknown > 0 ? " of the load that is known" : ""}.`}
        </li>
      </ul>
      <p className="text-xs text-ink-3">
        Session load is minutes times effort, the same number the load screen uses. An activity with no answer is listed and left out of the totals; it is never counted as zero. These numbers describe what {firstName} did. They are not a medical
        opinion and they do not say whether {firstName} is ready to train.
      </p>
    </div>
  );
}

/** Week navigation: previous, this week, next (never past the current week). */
export function WeekNav({ weekStart, currentWeekStart, hrefFor, prev, next }: { weekStart: string; currentWeekStart: string; hrefFor: (weekStart: string) => string; prev: string; next: string }) {
  const link = "inline-flex min-h-11 items-center rounded-md border border-edge bg-surface px-3 text-sm font-semibold text-ink hover:bg-surface-2";
  return (
    <nav aria-label="Choose week" className="flex flex-wrap items-center gap-2">
      <Link href={hrefFor(prev)} className={link}>
        <span aria-hidden>← </span>Week before
      </Link>
      {weekStart !== currentWeekStart ? (
        <>
          <Link href={hrefFor(currentWeekStart)} className={link}>
            This week
          </Link>
          {next <= currentWeekStart ? (
            <Link href={hrefFor(next)} className={link}>
              Week after<span aria-hidden> →</span>
            </Link>
          ) : null}
        </>
      ) : null}
    </nav>
  );
}
