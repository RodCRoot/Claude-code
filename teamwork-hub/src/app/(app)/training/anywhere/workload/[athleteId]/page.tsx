import Link from "next/link";
import { notFound } from "next/navigation";
import { reviewAfterCheckAction, reviewWeekAction } from "@/app/(app)/anywhere/calendar/actions";
import { db } from "@/db";
import { ActivityTable, WeekNav, WeekTotals } from "@/components/anywhere/activity-cards";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Badge, Card, CardBody, CardHeader, Field, Input } from "@/components/ui";
import { deleteDeviceDataAction, disconnectDeviceAction } from "@/app/(app)/anywhere/devices/actions";
import { orgDeviceSettings } from "@/lib/anywhere/device-common";
import { connectionsFor, deviceAccess } from "@/lib/anywhere/devices";
import { athleteActivity, type AthleteActivity } from "@/lib/anywhere/activity-record";
import { isYmd } from "@/lib/anywhere/calendar";
import { orgCalendarSettings } from "@/lib/anywhere/calendar-settings";
import { requireStaff } from "@/lib/auth/viewer";
import { AuthzError } from "@/lib/authz/policy";
import { addDaysYmd, fmtDate, localYmd, startOfWeekYmd } from "@/lib/time";
import { TrainingNav } from "../../../_components/training-nav";
import { HeroLink, ModuleHero } from "../../../_components/tb";

export const metadata = { title: "Athlete activity" };

/** Coach view of one athlete's record for a week, with the review actions. Scope is re-checked in the lib. */
export default async function AthleteWorkloadPage({ params, searchParams }: { params: Promise<{ athleteId: string }>; searchParams: Promise<{ week?: string }> }) {
  const viewer = await requireStaff();
  const { athleteId } = await params;
  const sp = await searchParams;
  if (!/^[0-9a-f-]{36}$/i.test(athleteId)) notFound();
  const { tz } = await orgCalendarSettings(db, viewer.orgId);
  const today = localYmd(new Date(), tz);
  const thisWeek = startOfWeekYmd(today);
  const asked = isYmd(sp.week) ? startOfWeekYmd(sp.week) : thisWeek;
  const weekStart = asked > thisWeek ? thisWeek : asked;
  let rec: AthleteActivity;
  try {
    rec = await athleteActivity(db, viewer, athleteId, { from: weekStart, to: addDaysYmd(weekStart, 6) });
  } catch (e) {
    if (e instanceof AuthzError) notFound();
    throw e;
  }
  const week = rec.weeks.find((w) => w.weekStart === weekStart);
  const { settings: deviceSettings } = await orgDeviceSettings(db, viewer.orgId);
  const devices = await deviceAccess(db, viewer, athleteId, today);
  const connections = devices?.canSee ? await connectionsFor(db, viewer.orgId, athleteId) : [];
  const active = connections.filter((c) => c.active);
  const waiting = rec.items.filter((i) => i.review === null).length;
  const hrefFor = (w: string) => `/training/anywhere/workload/${athleteId}?week=${w}`;

  return (
    <div>
      <ModuleHero
        kicker="Training · Workload board"
        title={`${rec.firstName}'s activity`}
        description="Everything on record for the week: Teamwork sessions, On Your Own sessions and outside events, with the after-activity checks that need a coach."
        actions={
          <>
            <HeroLink href="/training/anywhere/workload">Back to the board</HeroLink>
            <HeroLink href={`/training/athletes/${athleteId}`}>Training page</HeroLink>
          </>
        }
      />
      <TrainingNav viewer={viewer} current="anywhere" />

      <div className="space-y-5">
        <Card>
          <CardHeader title={weekStart === thisWeek ? "This week" : `Week of ${fmtDate(weekStart)}`} kicker={`${fmtDate(weekStart)} to ${fmtDate(addDaysYmd(weekStart, 6))} · Monday to Sunday`} />
          <CardBody className="space-y-4">
            <WeekNav weekStart={weekStart} currentWeekStart={thisWeek} hrefFor={hrefFor} prev={addDaysYmd(weekStart, -7)} next={addDaysYmd(weekStart, 7)} />
            {week ? <WeekTotals week={week} firstName={rec.firstName} /> : null}
            <p className="text-sm">
              <Link href={`/science/load?athlete=${athleteId}`} className="font-semibold text-brand underline">
                Open the load detail for {rec.firstName}
              </Link>{" "}
              for the load ratio, monotony and strain.
            </p>
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="What happened" kicker={`${rec.items.length} on record · ${waiting} waiting for a coach`} />
          <CardBody className="space-y-4">
            {rec.canReview && waiting > 0 ? (
              <ActionForm action={reviewWeekAction} className="flex flex-wrap items-end gap-2 rounded-md border border-edge bg-surface-2 p-3">
                <input type="hidden" name="athleteId" value={athleteId} />
                <input type="hidden" name="weekStart" value={weekStart} />
                <Field label={`Note to ${rec.firstName} (optional)`} htmlFor="week-note" hint="Goes on the newest check of the week. The athlete and family can read it." className="min-w-0 flex-1 basis-64">
                  <Input id="week-note" name="note" maxLength={300} className="h-11 text-base" />
                </Field>
                <SubmitButton variant="secondary" className="h-11!">
                  Mark all {waiting} reviewed for this week
                </SubmitButton>
              </ActionForm>
            ) : null}
            {rec.items.length === 0 ? (
              <p className="text-sm text-ink-2">Nothing is on record for this week.</p>
            ) : (
              <ActivityTable
                items={rec.items}
                tz={tz}
                caption={`Everything on record for ${rec.firstName}, week of ${fmtDate(weekStart)}`}
                action={(i) => (
                  <div className="space-y-1">
                    {i.checkHref && i.status !== "not_answered" ? (
                      <Link href={i.checkHref} className="inline-flex min-h-11 items-center text-sm font-semibold text-brand underline">
                        Open the answers<span className="sr-only">: {i.title}, {fmtDate(i.date)}</span>
                      </Link>
                    ) : null}
                    {rec.canReview && i.review === null && i.checkId ? (
                      <ActionForm action={reviewAfterCheckAction} className="flex flex-wrap items-end gap-2">
                        <input type="hidden" name="checkId" value={i.checkId} />
                        <label className="sr-only" htmlFor={`note-${i.checkId}`}>
                          Note to {rec.firstName} about {i.title}, {fmtDate(i.date)} (optional)
                        </label>
                        <Input id={`note-${i.checkId}`} name="note" maxLength={300} placeholder="Note (optional)" className="h-11 w-44 text-base" />
                        <SubmitButton variant="secondary" size="sm" className="h-11!" pendingText="...">
                          Mark reviewed<span className="sr-only">: {i.title}, {fmtDate(i.date)}</span>
                        </SubmitButton>
                      </ActionForm>
                    ) : null}
                  </div>
                )}
              />
            )}
            <p className="text-xs text-ink-3">
              Marking a check reviewed stores your name and the time, and {rec.firstName} and the family see &quot;Reviewed by&quot; with your first name. Nothing is marked by opening this page. If the athlete changes the answers later, the check waits
              for review again. Body and soreness answers are on the check itself, for staff who may see health information.
            </p>
          </CardBody>
        </Card>

        <Card id="watch">
          <CardHeader title="Watch and tracker" kicker={!deviceSettings.familiesMayConnect ? "Connecting is turned off in settings" : active.length ? `${active.length} phone${active.length === 1 ? "" : "s"} connected` : "Nothing connected"} />
          <CardBody className="space-y-3">
            {active.length === 0 ? (
              <p className="text-sm">
                <span className="font-semibold">No watch is connected for {rec.firstName}.</span> {deviceSettings.familiesMayConnect ? "The athlete or a parent connects one from their own account. Staff cannot connect a watch for someone." : "Families cannot connect one until an owner turns it on in Settings, Calendar."}
              </p>
            ) : (
              <ul className="divide-y divide-edge">
                {active.map((c) => (
                  <li key={c.id} className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
                    <div className="min-w-0 text-sm">
                      <p className="font-semibold">
                        {c.deviceLabel} {c.isDemo ? <Badge variant="yellow">Demo</Badge> : null}
                      </p>
                      <p className="text-ink-2">
                        {c.providerLabel} · connected {fmtDate(c.pairedAt, tz)} · {c.lastSyncAt ? `last workouts received ${fmtDate(c.lastSyncAt, tz)}` : "no workouts received yet"}
                      </p>
                      <p className="text-xs text-ink-3">
                        Agreed by {c.consentByName} ({c.consentAs === "guardian" ? "parent or guardian" : "the athlete"}) on {fmtDate(c.consentAt, tz)} · wording {c.consentVersion}
                      </p>
                    </div>
                    {devices?.canDisconnect ? (
                      <ActionForm action={disconnectDeviceAction}>
                        <input type="hidden" name="connectionId" value={c.id} />
                        <SubmitButton variant="secondary" className="h-11!" pendingText="Disconnecting…">
                          Disconnect<span className="sr-only">: {c.deviceLabel}</span>
                        </SubmitButton>
                      </ActionForm>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            {week && week.watchCount > 0 ? (
              <p className="text-sm">
                This week the watch recorded {week.watchCount} workout{week.watchCount === 1 ? "" : "s"}, {week.watchMinutes} min. Lines marked &quot;Watch&quot; above open the entry.
              </p>
            ) : null}
            {devices?.canDeleteData && connections.length > 0 ? (
              <details>
                <summary className="min-h-11 cursor-pointer py-2 text-sm font-semibold">Disconnect and delete watch data (for a family&apos;s deletion request)</summary>
                <ActionForm action={deleteDeviceDataAction} className="mt-2 space-y-3">
                  <input type="hidden" name="athleteId" value={athleteId} />
                  <p className="text-sm">Disconnects every phone connected for {rec.firstName} and deletes every workout a watch has sent. Minutes and effort that a person typed are kept. This cannot be undone and is written to the audit log with your name.</p>
                  <label className="flex min-h-11 items-start gap-2 text-sm font-semibold">
                    <input type="checkbox" name="confirm" required className="mt-1 h-5 w-5" />
                    <span>Yes, disconnect and delete the watch data.</span>
                  </label>
                  <SubmitButton variant="danger" className="h-11!" pendingText="Deleting…">
                    Disconnect and delete watch data
                  </SubmitButton>
                </ActionForm>
              </details>
            ) : null}
            <p className="text-xs text-ink-3">Only an owner or admin can disconnect a family&apos;s watch from here. Heart rate and calories are on each watch entry, for staff who may see health information.</p>
          </CardBody>
        </Card>
      </div>
    </div>
  );
}
