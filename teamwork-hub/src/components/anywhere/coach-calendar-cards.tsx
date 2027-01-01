import Link from "next/link";
import { reviewAfterCheckAction, setWeeklyTargetAction } from "@/app/(app)/anywhere/calendar/actions";
import { db } from "@/db";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Badge, Card, CardBody, CardHeader, Field, Input } from "@/components/ui";
import { afterCheckHistory, afterCheckReviewQueue, type AfterCheckHistoryRow } from "@/lib/anywhere/after-check";
import { AFTER_CHECK, PARTICIPATED_LABEL, playedWord } from "@/lib/anywhere/after-check-questions";
import { athleteCalendar } from "@/lib/anywhere/calendar";
import { orgCalendarSettings } from "@/lib/anywhere/calendar-settings";
import { anywhereAccess, EVENT_KIND_LABEL } from "@/lib/anywhere/common";
import { AuthzError, can, type Viewer } from "@/lib/authz/policy";
import { addDaysYmd, fmtDate, localYmd } from "@/lib/time";
import { ReviewedLine } from "./activity-cards";
import { AgendaList, RecommendationsCard } from "./calendar-cards";

/**
 * Coach side of the calendar feature: the athlete's one calendar with recommended gym days, the
 * weekly target, recent after-activity checks, and the review queue. Each loader re-checks the
 * coach's scope; health answers only appear with health.read on that athlete.
 */

function notes(h: AfterCheckHistoryRow) {
  return [
    h.coachNote ? { k: "For the coach", v: h.coachNote } : null,
    h.wentWell ? { k: "Went well", v: h.wentWell } : null,
    h.improve ? { k: "To work on", v: h.improve } : null,
    h.playedRating != null ? { k: "Felt they played", v: `${h.playedRating} of 5, ${playedWord(h.playedRating)}` } : null,
  ].filter((x): x is { k: string; v: string } => !!x);
}

function Flags({ h }: { h: AfterCheckHistoryRow }) {
  if (!h.health) return null;
  return (
    <span className="flex flex-wrap gap-1">
      {h.health.hurt ? <Badge variant={h.health.sharp ? "red" : "yellow"}>{h.health.sharp ? "Sharp pain reported" : "Something hurt"}</Badge> : null}
      {h.health.soreness != null ? <Badge>Soreness {h.health.soreness}/10</Badge> : null}
      {h.health.fatigue != null ? <Badge>Tiredness {h.health.fatigue}/5</Badge> : null}
    </span>
  );
}

/** Training, On Your Own: new after-activity checks for the coach's own athletes. */
export async function AfterCheckReviewCard({ viewer }: { viewer: Viewer }) {
  const queue = await afterCheckReviewQueue(db, viewer, { limit: 30 });
  const { settings } = await orgCalendarSettings(db, viewer.orgId);
  const stale = queue.filter((c) => c.stale).length;
  return (
    <Card id="after-checks">
      <CardHeader
        title="After-activity checks to review"
        kicker={`Outside practices, games and workouts · ${queue.length} new${stale ? ` · ${stale} waiting more than ${settings.afterCheck.reviewStaleDays} day${settings.afterCheck.reviewStaleDays === 1 ? "" : "s"}` : ""}`}
        action={
          <Link href="/training/anywhere/workload" className="inline-flex min-h-11 items-center text-sm font-semibold text-brand underline">
            Workload board
          </Link>
        }
      />
      <CardBody>
        {queue.length === 0 ? (
          <p className="text-sm text-ink-3">Nothing waiting.</p>
        ) : (
          <ul className="divide-y divide-edge" aria-label="After-activity checks awaiting review">
            {queue.map((c) => (
              <li key={c.id} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 py-3 first:pt-0 last:pb-0">
                <div className="min-w-0 flex-1 basis-64 text-sm">
                  <p>
                    <Link href={`/training/athletes/${c.athleteId}`} className="font-semibold text-brand underline">
                      {c.athleteName}
                    </Link>
                    <span className="font-semibold">, {c.title}</span>
                  </p>
                  <p className="text-xs text-ink-2">
                    {EVENT_KIND_LABEL[c.kind]} · {fmtDate(c.date)} · {PARTICIPATED_LABEL[c.participated]}
                    {c.participated === "yes" ? ` · ${c.durationMinutes != null ? `${c.durationMinutes} min` : "minutes not given"} · ${c.rpe != null ? `effort ${c.rpe} of 10` : "effort not given"}` : ""}
                  </p>
                  <div className="mt-1 flex flex-wrap items-center gap-1">
                    {c.loggedAs === "guardian" ? (
                      <Badge variant="blue">
                        {AFTER_CHECK.loggedByParent}
                        {c.loggedByName ? `: ${c.loggedByName}` : ""}
                      </Badge>
                    ) : c.loggedAs === "staff" ? (
                      <Badge>Entered by staff</Badge>
                    ) : null}
                    {c.stale ? (
                      <Badge variant="yellow">
                        <span aria-hidden>! </span>Waiting since {fmtDate(c.answeredAt)}
                        {settings.saved ? "" : " (sample limit)"}
                      </Badge>
                    ) : null}
                    <Flags h={c} />
                  </div>
                  {notes(c).map((n) => (
                    <p key={n.k} className="mt-1 text-xs">
                      <span className="font-semibold">{n.k}:</span> {n.v}
                    </p>
                  ))}
                </div>
                <ActionForm action={reviewAfterCheckAction} className="flex flex-wrap items-end gap-2">
                  <input type="hidden" name="checkId" value={c.id} />
                  <label className="sr-only" htmlFor={`rq-note-${c.id}`}>
                    Note to {c.athleteName} about {c.title}, {fmtDate(c.date)} (optional)
                  </label>
                  <Input id={`rq-note-${c.id}`} name="note" maxLength={300} placeholder="Note to the athlete (optional)" className="h-11 w-56 text-base" />
                  <SubmitButton variant="secondary" size="sm" className="h-11!" pendingText="...">
                    Mark reviewed<span className="sr-only">: {c.athleteName}, {c.title}, {fmtDate(c.date)}</span>
                  </SubmitButton>
                </ActionForm>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-2 text-xs text-ink-3">
          A check is marked reviewed only when you press the button; your first name and the date are then shown to the athlete and family, with the note if you write one. Minutes and effort that were not given stay unknown, never zero. Body answers show only for athletes whose health information you may see. A sharp pain report also opens the usual review task. These are the athlete&apos;s own words; they are not a diagnosis.
        </p>
      </CardBody>
    </Card>
  );
}

/** Athlete training page: calendar (last week through the next two), recommended gym days, weekly target and recent checks. */
export async function AthleteCalendarCards({ viewer, athleteId }: { viewer: Viewer; athleteId: string }) {
  const access = await anywhereAccess(db, viewer, athleteId);
  if (!access?.canSeeSeason) return null;
  const { tz } = await orgCalendarSettings(db, viewer.orgId);
  const today = localYmd(new Date(), tz);
  let cal;
  try {
    cal = await athleteCalendar(db, viewer, athleteId, { from: addDaysYmd(today, -7), to: addDaysYmd(today, 14) });
  } catch (e) {
    if (e instanceof AuthzError) return null;
    throw e;
  }
  const history = access.canSeeTraining ? await afterCheckHistory(db, viewer, athleteId, { days: 30, limit: 8 }) : [];
  const canTarget = can(viewer, "training.manage") && access.caps.has("training.write");
  const recs = cal.recommendations;
  return (
    <div className="mb-6 grid gap-6 lg:grid-cols-3">
      <Card className="lg:col-span-2">
        <CardHeader title="Calendar" kicker="Outside events, Teamwork sessions and recommended gym days · last week to two weeks ahead" />
        <CardBody>
          {cal.days.every((d) => d.entries.length === 0) ? (
            <p className="text-sm text-ink-3">Nothing on the calendar in this window. The family adds a season or links a calendar under On Your Own, Calendar.</p>
          ) : (
            <AgendaList cal={cal} days={cal.days} athleteParam={null} editable={false} staff hideEmpty />
          )}
          <p className="mt-3 text-xs text-ink-3">Opponent and location are shown as the family typed them or as the linked calendar has them. A day with no check is unknown load, never zero.</p>
        </CardBody>
      </Card>

      <div className="space-y-6">
        <RecommendationsCard recs={recs} tz={tz} firstName={cal.firstName} isAthlete={false} staff />

        <Card>
          <CardHeader title="Weekly gym target" kicker={recs.target.source === "coach" ? "Set for this athlete" : "Organization default"} />
          <CardBody>
            <p className="text-sm text-ink-2">
              {cal.firstName} is planned for <span className="font-semibold text-ink">{recs.target.sessions}</span> Teamwork session{recs.target.sessions === 1 ? "" : "s"} a week. The recommended days above fill up to this number.
            </p>
            {canTarget ? (
              <ActionForm action={setWeeklyTargetAction} className="mt-3 flex flex-wrap items-end gap-2">
                <input type="hidden" name="athleteId" value={athleteId} />
                <Field label="Sessions a week for this athlete" htmlFor="wt-n" hint="Leave empty to use the organization default.">
                  <Input id="wt-n" name="weeklySessions" type="number" inputMode="numeric" min={0} max={14} defaultValue={recs.target.source === "coach" ? recs.target.sessions : undefined} className="h-11 w-28 text-base" />
                </Field>
                <SubmitButton variant="secondary" className="h-11!">
                  Save target
                </SubmitButton>
              </ActionForm>
            ) : null}
          </CardBody>
        </Card>

        {access.canSeeTraining ? (
          <Card>
            <CardHeader
              title="Recent after-activity checks"
              kicker="Last 30 days"
              action={
                <Link href={`/training/anywhere/workload/${athleteId}`} className="inline-flex min-h-11 items-center text-sm font-semibold text-brand underline">
                  All activity
                </Link>
              }
            />
            <CardBody>
              {history.length === 0 ? (
                <p className="text-sm text-ink-3">No checks sent in the last 30 days.</p>
              ) : (
                <ul className="divide-y divide-edge text-sm">
                  {history.map((h) => (
                    <li key={h.id} className="py-2 first:pt-0 last:pb-0">
                      <p className="flex flex-wrap items-baseline justify-between gap-x-3">
                        <span className="font-semibold">
                          {h.eventId ? (
                            <Link href={`/anywhere/check/${h.eventId}/${h.date}`} className="hover:underline">
                              {h.title}
                            </Link>
                          ) : (
                            h.title
                          )}
                        </span>
                        <span className="tabular text-ink-2">{fmtDate(h.date)}</span>
                      </p>
                      <p className="text-ink-2 tabular">
                        {EVENT_KIND_LABEL[h.kind]} ·{" "}
                        {h.participated === "yes" ? `${h.durationMinutes ?? "?"} min · sRPE ${h.rpe ?? "?"}${h.load != null ? ` · ${h.load} AU` : ""}` : PARTICIPATED_LABEL[h.participated]}
                        {h.loggedAs === "guardian" ? ` · ${AFTER_CHECK.loggedByParent}` : ""}
                      </p>
                      <Flags h={h} />
                      {notes(h).map((n) => (
                        <p key={n.k} className="text-xs text-ink-2">
                          <span className="font-semibold">{n.k}:</span> {n.v}
                        </p>
                      ))}
                      <ReviewedLine review={h.review} tz={tz} />
                    </li>
                  ))}
                </ul>
              )}
            </CardBody>
          </Card>
        ) : null}
      </div>
    </div>
  );
}
