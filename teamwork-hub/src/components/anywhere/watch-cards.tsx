import Link from "next/link";
import { Badge, Table, Td, Th } from "@/components/ui";
import { watchWorkoutHref } from "@/lib/anywhere/activity-record";
import { kilometers } from "@/lib/anywhere/device-common";
import type { WatchWorkoutView } from "@/lib/anywhere/device-workouts";
import { fmtDate } from "@/lib/time";

/**
 * Watch and tracker pieces shared by the family pages and the coach pages. Unknown values read
 * "Not sent" or "Not answered" and are never shown as 0. Heart rate and calories appear only
 * when the lib handed them over (the viewer may see health information).
 */

export const NOT_SENT = "Not sent";

export function distanceText(meters: number | null): string {
  const km = kilometers(meters);
  return km == null ? NOT_SENT : `${km} km`;
}

export function standingText(w: WatchWorkoutView): string {
  if (w.attachedTo) return `Counted with ${w.attachedTo.label}${w.attachedTo.byPerson ? " (a person said so)" : " (matched by time)"}`;
  if (w.standing === "asking") return "Waiting for an answer: was this something already on the record?";
  return w.matchState === "detached" ? "Its own activity (a person said so)" : "Its own activity";
}

/** The small "Watch" mark used beside a line or a week that has watch minutes. Text, not colour alone. */
export function WatchMark({ className }: { className?: string }) {
  return (
    <Badge variant="blue" className={className}>
      Watch
    </Badge>
  );
}

export function WatchWorkoutTable({ workouts, caption, q = "" }: { workouts: WatchWorkoutView[]; caption: string; q?: string }) {
  const health = workouts.some((w) => w.health !== undefined);
  return (
    <div className="overflow-x-auto">
      <Table caption={caption}>
        <thead>
          <tr>
            <Th>Day</Th>
            <Th>What</Th>
            <Th align="right">Minutes</Th>
            <Th align="right">Distance</Th>
            {health ? (
              <>
                <Th align="right">Average heart rate</Th>
                <Th align="right">Highest heart rate</Th>
                <Th align="right">Active calories</Th>
              </>
            ) : null}
            <Th>On the record as</Th>
            <Th>
              <span className="sr-only">Open</span>
            </Th>
          </tr>
        </thead>
        <tbody>
          {workouts.map((w) => (
            <tr key={w.id}>
              <Td className="whitespace-nowrap tabular">{fmtDate(w.date)}</Td>
              <Td>
                <span className="font-semibold">{w.typeLabel}</span>
                <span className="block text-xs text-ink-2">
                  {w.timeText} · {w.sourceName ?? w.providerLabel}
                </span>
                {w.isDemo ? <span className="block text-xs font-semibold">Demo data</span> : null}
              </Td>
              <Td align="right" className="tabular">
                {w.minutes}
              </Td>
              <Td align="right" className="tabular">
                {w.distanceMeters == null ? <span className="text-xs text-ink-2">{NOT_SENT}</span> : distanceText(w.distanceMeters)}
              </Td>
              {health ? (
                <>
                  <Td align="right" className="tabular">
                    {w.health?.avgHeartRate ?? <span className="text-xs text-ink-2">{NOT_SENT}</span>}
                  </Td>
                  <Td align="right" className="tabular">
                    {w.health?.maxHeartRate ?? <span className="text-xs text-ink-2">{NOT_SENT}</span>}
                  </Td>
                  <Td align="right" className="tabular">
                    {w.health?.activeEnergyKcal ?? <span className="text-xs text-ink-2">{NOT_SENT}</span>}
                  </Td>
                </>
              ) : null}
              <Td className="min-w-48 text-sm">
                {standingText(w)}
                {!w.attachedTo ? <span className="block text-xs text-ink-2">Effort: {w.effort ?? "Not answered"} · Session load: {w.load ?? "Not known"}</span> : null}
              </Td>
              <Td>
                <Link href={`${watchWorkoutHref(w.id)}${q}`} className="inline-flex min-h-11 items-center text-sm font-semibold text-brand underline">
                  {w.standing === "asking" ? "Answer" : "Open"}
                  <span className="sr-only">
                    : {w.typeLabel}, {fmtDate(w.date)}
                  </span>
                </Link>
              </Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </div>
  );
}
