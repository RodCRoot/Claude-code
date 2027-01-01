import Link from "next/link";
import { notFound } from "next/navigation";
import { db } from "@/db";
import { distanceText, NOT_SENT, standingText } from "@/components/anywhere/watch-cards";
import { longDay } from "@/components/anywhere/calendar-cards";
import { Question, ScalePick } from "@/components/checkins/parts";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Badge, Callout, Card, CardBody, CardHeader } from "@/components/ui";
import { AFTER_CHECK } from "@/lib/anywhere/after-check-questions";
import { DEVICE_DECISION_MAX_DAYS_BACK } from "@/lib/anywhere/device-common";
import type { MatchCandidate } from "@/lib/anywhere/device-match";
import { watchWorkoutDetail, type WatchWorkoutDetail } from "@/lib/anywhere/device-workouts";
import { requireViewer } from "@/lib/auth/viewer";
import { AuthzError, isStaff } from "@/lib/authz/policy";
import { fmt, fmtTime } from "@/lib/time";
import { ModuleHero } from "../../../../training/_components/tb";
import { attachWorkoutAction, detachWorkoutAction, rateWorkoutAction, resetWorkoutMatchAction } from "../../actions";

export const metadata = { title: "Watch workout" };

const candidateText = (c: MatchCandidate, tz: string) =>
  `${c.type}${c.title && c.title !== c.type ? `: ${c.title}` : ""}${c.startsAt ? `, ${fmtTime(c.startsAt, tz)}${c.endsAt ? ` to ${fmtTime(c.endsAt, tz)}` : ""}` : c.kind === "event" ? ", no time given" : ""}${c.from && c.from !== "Teamwork" ? ` · ${c.from}` : ""}${c.note ? ` · ${c.note}` : ""}`;

function AttachButtons({ workoutId, candidates, tz, yes }: { workoutId: string; candidates: MatchCandidate[]; tz: string; yes: boolean }) {
  return (
    <ul className="space-y-2">
      {candidates.map((c) => (
        <li key={`${c.kind}:${c.id}`} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-edge bg-surface p-3">
          <span className="min-w-0 text-sm">{candidateText(c, tz)}</span>
          <ActionForm action={attachWorkoutAction}>
            <input type="hidden" name="workoutId" value={workoutId} />
            <input type="hidden" name="kind" value={c.kind} />
            <input type="hidden" name="targetId" value={c.id} />
            <SubmitButton variant={yes ? "primary" : "secondary"} className="h-11!" pendingText="Saving…">
              {yes ? "Yes, it was this" : "Attach to this"}
              <span className="sr-only">: {c.type}, {c.title}</span>
            </SubmitButton>
          </ActionForm>
        </li>
      ))}
    </ul>
  );
}

/**
 * One watch workout: what the watch sent, how it sits on the record, and the three things a
 * person can do with it. Read by anyone with training access to the athlete; heart rate and
 * calories only by people who may see health information. Scope is re-checked in the lib.
 */
export default async function WatchWorkoutPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ athlete?: string }> }) {
  const { id } = await params;
  const sp = await searchParams;
  const v = await requireViewer();
  let d: WatchWorkoutDetail;
  try {
    d = await watchWorkoutDetail(db, v, id);
  } catch (e) {
    if (e instanceof AuthzError) notFound();
    throw e;
  }
  const w = d.workout;
  const staff = isStaff(v);
  const q = sp.athlete === w.athleteId ? `?athlete=${w.athleteId}` : "";
  const back = staff ? { href: `/training/anywhere/workload/${w.athleteId}?week=${w.date}`, label: `Back to ${d.firstName}'s activity` } : { href: `/anywhere/activity?week=${w.date}${q ? `&athlete=${w.athleteId}` : ""}`, label: "Back to All activity" };
  const about = v.role === "athlete" ? null : d.firstName;
  const row = (label: string, value: React.ReactNode) => (
    <div className="flex flex-wrap justify-between gap-x-4 gap-y-0.5 py-2">
      <dt className="text-sm text-ink-2">{label}</dt>
      <dd className="text-sm font-semibold">{value}</dd>
    </div>
  );
  const notSent = <span className="font-normal text-ink-3">{NOT_SENT}</span>;
  const others = w.sameDay.filter((c) => !w.offers.some((o) => o.kind === c.kind && o.id === c.id));

  return (
    <div className="mx-auto max-w-2xl">
      <ModuleHero kicker={`Watch workout · ${w.providerLabel}`} title={w.typeLabel} description={`${longDay(w.date, d.tz)}, ${w.timeText}`} />
      <p className="mb-4">
        <Link href={back.href} className="inline-flex min-h-11 items-center text-sm font-semibold text-brand underline">
          {back.label}
        </Link>
      </p>

      <div className="space-y-4">
        <Card>
          <CardHeader title="What the watch sent" action={w.isDemo ? <Badge variant="yellow">Demo data</Badge> : null} />
          <CardBody>
            <dl className="divide-y divide-edge">
              {row("Type", w.typeLabel)}
              {row("Start and end", w.timeText)}
              {row("Minutes", w.minutes)}
              {row("Distance", w.distanceMeters == null ? notSent : distanceText(w.distanceMeters))}
              {w.health ? (
                <>
                  {row("Average heart rate", w.health.avgHeartRate ?? notSent)}
                  {row("Highest heart rate", w.health.maxHeartRate ?? notSent)}
                  {row("Active calories", w.health.activeEnergyKcal ?? notSent)}
                </>
              ) : null}
              {row("Recorded by", w.sourceName ?? w.providerLabel)}
              {row("Received", fmt(w.receivedAt, "MMM d, h:mm a", d.tz))}
            </dl>
            {!w.health ? <p className="mt-3 text-xs text-ink-3">Heart rate and calories are health information and are not shown to this account.</p> : null}
            <p className="mt-3 text-xs text-ink-3">These numbers come from the watch as it recorded them. They are not a medical opinion.</p>
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="On the record" />
          <CardBody className="space-y-4">
            <p className="text-sm font-semibold" data-testid="watch-standing">
              {standingText(w)}
            </p>

            {w.attachedTo ? (
              <>
                <p className="text-sm text-ink-2">
                  The watch minutes are shown beside that line as &quot;Watch: {w.minutes} min&quot;. Minutes and effort a person typed for it stay as they are, and the activity is counted once.
                </p>
                {d.canDecide ? (
                  <ActionForm action={detachWorkoutAction}>
                    <input type="hidden" name="workoutId" value={w.id} />
                    <SubmitButton variant="secondary" className="h-11!" pendingText="Saving…">
                      That is wrong: this was something else
                    </SubmitButton>
                  </ActionForm>
                ) : null}
              </>
            ) : null}

            {w.standing === "asking" ? (
              d.canDecide ? (
                <section aria-labelledby="ask-title" className="space-y-3 rounded-md border-2 border-brand bg-brand/5 p-3">
                  <h3 id="ask-title" className="text-base font-bold">
                    Was this {w.offers.length === 1 ? `${about ? `${about}'s` : "your"} ${w.offers[0].type.toLowerCase()}` : "one of these"}?
                  </h3>
                  <p className="text-sm text-ink-2">The Hub could not tell from the times alone, so it is asking. Until someone answers, this workout is listed on its own.</p>
                  <AttachButtons workoutId={w.id} candidates={w.offers} tz={d.tz} yes />
                  <ActionForm action={detachWorkoutAction}>
                    <input type="hidden" name="workoutId" value={w.id} />
                    <SubmitButton variant="secondary" className="h-11!" pendingText="Saving…">
                      No, it was something else
                    </SubmitButton>
                  </ActionForm>
                </section>
              ) : (
                <Callout tone="info">
                  This could be the same activity as something already on the record that day. {staff ? "The athlete, a parent of a younger athlete, or a coach who may log training for them can answer." : `${d.firstName} answers this from their own login.`}
                </Callout>
              )
            ) : null}

            {!w.attachedTo && w.standing !== "asking" ? (
              <>
                <dl className="divide-y divide-edge">
                  {row("Minutes (from the watch)", w.minutes)}
                  {row("Effort (0 to 10)", w.effort ?? <span className="font-normal text-ink-3">Not answered</span>)}
                  {row("Session load", w.load ?? <span className="font-normal text-ink-3">Not known</span>)}
                </dl>
                {d.canDecide ? (
                  <ActionForm action={rateWorkoutAction} className="space-y-3">
                    <input type="hidden" name="workoutId" value={w.id} />
                    <Question title={about ? `How hard was it for ${about}?` : AFTER_CHECK.effort.question} hint={AFTER_CHECK.effort.hint}>
                      <ScalePick name="rpe" options={[...AFTER_CHECK.effort.options]} defaultValue={w.effort} cols="grid-cols-4 sm:grid-cols-6" />
                    </Question>
                    <SubmitButton className="h-11!">{w.effort == null ? "Save the effort" : "Change the effort"}</SubmitButton>
                    <p className="text-xs text-ink-3">One answer gives this workout a session load: the watch&apos;s minutes times the effort. Until then its load is not known; it is never counted as zero.</p>
                  </ActionForm>
                ) : null}
              </>
            ) : null}

            {d.canDecide && (w.matchState === "person" || w.matchState === "detached") ? (
              <ActionForm action={resetWorkoutMatchAction}>
                <input type="hidden" name="workoutId" value={w.id} />
                <SubmitButton variant="ghost" className="h-11!" pendingText="Saving…">
                  Clear this answer and let the Hub match it by time again
                </SubmitButton>
              </ActionForm>
            ) : null}

            {d.canDecide && !w.attachedTo && others.length ? (
              <details>
                <summary className="min-h-11 cursor-pointer py-2 text-sm font-semibold">Attach it to something else from that day</summary>
                <div className="mt-2">
                  <AttachButtons workoutId={w.id} candidates={others} tz={d.tz} yes={false} />
                </div>
              </details>
            ) : null}

            {!d.canDecide && w.standing !== "asking" ? (
              <p className="text-xs text-ink-3">
                Changes can be made for {DEVICE_DECISION_MAX_DAYS_BACK} days, by the athlete, a parent of an athlete under 13, or a coach who may log training for them.
              </p>
            ) : null}
          </CardBody>
        </Card>
      </div>
    </div>
  );
}
