import Link from "next/link";
import { notFound } from "next/navigation";
import { db } from "@/db";
import { ReviewedLine } from "@/components/anywhere/activity-cards";
import { AfterCheckForm } from "@/components/anywhere/after-check-form";
import { longDay } from "@/components/anywhere/calendar-cards";
import { Badge, Callout, Card, CardBody, CardHeader } from "@/components/ui";
import { afterCheckTarget, openAfterChecks, type AfterCheckAnswers, type AfterCheckTarget } from "@/lib/anywhere/after-check";
import { AFTER_CHECK, PARTICIPATED_LABEL, playedWord } from "@/lib/anywhere/after-check-questions";
import { orgCalendarSettings } from "@/lib/anywhere/calendar-settings";
import { EVENT_KIND_LABEL } from "@/lib/anywhere/common";
import { requireViewer } from "@/lib/auth/viewer";
import { AuthzError, isStaff } from "@/lib/authz/policy";
import { sorenessWord } from "@/lib/checkins/questions";
import { addDaysYmd, fmtTime, localYmd } from "@/lib/time";
import { ModuleHero } from "../../../../training/_components/tb";

export const metadata = { title: "After-activity check" };

function Answers({ a, kind }: { a: AfterCheckAnswers; kind: AfterCheckTarget["kind"] }) {
  const row = (label: string, value: React.ReactNode) => (
    <div className="flex flex-wrap justify-between gap-x-4 gap-y-0.5 py-2">
      <dt className="text-sm text-ink-2">{label}</dt>
      <dd className="text-sm font-semibold">{value}</dd>
    </div>
  );
  const none = <span className="font-normal text-ink-3">Not answered</span>;
  return (
    <dl className="divide-y divide-edge">
      {row("Took part", PARTICIPATED_LABEL[a.participated])}
      {a.participated === "yes" ? (
        <>
          {row("Minutes", a.durationMinutes ?? none)}
          {row("Effort (0 to 10)", a.rpe ?? none)}
          {row(AFTER_CHECK.wentWell.question, a.wentWell ?? none)}
          {row(AFTER_CHECK.improve.question, a.improve ?? none)}
          {kind === "game" || kind === "tournament" ? row(AFTER_CHECK.played.question, a.playedRating != null ? `${a.playedRating} of 5, ${playedWord(a.playedRating)}` : none) : null}
          {a.health ? (
            <>
              {row(AFTER_CHECK.hurt.question, a.health.hurt === null ? none : a.health.hurt ? (a.health.spot ? `Yes: ${a.health.spot.region.replace(/_/g, " ")} (${a.health.spot.type === "sharp" ? "sharp" : "ache"})` : "Yes") : "No")}
              {row("Soreness (0 to 10)", a.health.soreness != null ? `${a.health.soreness}, ${sorenessWord(a.health.soreness)}` : none)}
              {row("Tiredness (1 to 5)", a.health.fatigue ?? none)}
            </>
          ) : null}
        </>
      ) : null}
      {row("Note for the coach", a.coachNote ?? none)}
    </dl>
  );
}

export default async function AfterCheckPage({ params, searchParams }: { params: Promise<{ eventId: string; date: string }>; searchParams: Promise<{ athlete?: string }> }) {
  const { eventId, date } = await params;
  const sp = await searchParams;
  const v = await requireViewer();
  let t: AfterCheckTarget;
  try {
    t = await afterCheckTarget(db, v, eventId, date);
  } catch (e) {
    if (e instanceof AuthzError) notFound();
    throw e;
  }
  const { tz } = await orgCalendarSettings(db, v.orgId);
  const staff = isStaff(v);
  const q = sp.athlete === t.athleteId ? `?athlete=${t.athleteId}` : "";
  const back = staff ? { href: `/training/athletes/${t.athleteId}`, label: `Back to ${t.firstName}'s training page` } : { href: `/anywhere/calendar${q}`, label: "Back to the calendar" };
  const about = t.sections.as === "athlete" ? null : t.firstName;
  const a = t.answers;
  // Not answered yet and a watch recorded it: the minutes box starts from the watch, and says so.
  const watchPrefill = !a && t.watchMinutes != null ? Math.min(600, t.watchMinutes) : null;
  // Only the last week is offered here; older days stay reachable from the calendar.
  const recentFrom = addDaysYmd(localYmd(new Date(), tz), -7);
  const others =
    t.state === "open"
      ? ((await openAfterChecks(db, v, t.athleteId))?.items.filter((o) => o.date >= recentFrom && !(o.eventId === t.eventId && o.date === t.date)) ?? [])
      : [];

  return (
    <div className="mx-auto max-w-2xl">
      <ModuleHero kicker={`${AFTER_CHECK.title} · ${EVENT_KIND_LABEL[t.kind]}`} title={t.title} description={`${longDay(t.date, tz)}${t.startsAt ? `, ${fmtTime(t.startsAt, tz)}` : ""}${t.source ? ` · ${t.source}` : ""}`} />
      <p className="mb-4">
        <Link href={back.href} className="inline-flex min-h-11 items-center text-sm font-semibold text-brand underline">
          {back.label}
        </Link>
      </p>

      {t.state === "not_yet" ? <Callout tone="info">This has not happened yet. The check opens once it is over.</Callout> : null}
      {t.state === "too_old" ? <Callout tone="info">This was more than 30 days ago, so it can no longer be answered or changed.</Callout> : null}
      {t.state === "not_allowed" ? (
        <Callout tone="info">{a === undefined ? "This check is not shared with this account." : `${t.firstName} answers this from their own login. You can read what was sent below.`}</Callout>
      ) : null}

      {a?.review ? (
        <Callout tone="info" className="mb-4">
          <ReviewedLine review={a.review} tz={tz} className="text-sm!" />
        </Callout>
      ) : null}

      {t.state === "open" ? (
        <Card>
          <CardHeader title={a ? "Change the answers" : about ? `How did it go for ${about}?` : "How did it go?"} kicker={AFTER_CHECK.intro} />
          <CardBody>
            {about && t.sections.as === "guardian" ? (
              <Callout tone="info" className="mb-4">
                You are answering for {about}. It is saved and shown to the coach as logged by a parent.
              </Callout>
            ) : null}
            {about && t.sections.as === "staff" ? (
              <Callout tone="info" className="mb-4">
                You are entering this for {about}. It is saved as entered by staff.
              </Callout>
            ) : null}
            <AfterCheckForm
              eventId={t.eventId}
              date={t.date}
              competition={t.kind === "game" || t.kind === "tournament"}
              showBody={t.sections.body}
              about={about}
              editing={!!a}
              watchMinutes={watchPrefill}
              defaults={{
                participated: a?.participated ?? null,
                minutes: a?.durationMinutes ?? watchPrefill ?? t.defaultMinutes,
                rpe: a?.rpe ?? null,
                wentWell: a?.wentWell ?? null,
                improve: a?.improve ?? null,
                played: a?.playedRating ?? null,
                coachNote: a?.coachNote ?? null,
                hurt: a?.health?.hurt ?? null,
                spot: a?.health?.spot ?? undefined,
                soreness: a?.health?.soreness ?? null,
                fatigue: a?.health?.fatigue ?? null,
              }}
            />
          </CardBody>
        </Card>
      ) : null}

      {a && t.watchMinutes != null ? (
        <p className="mt-3 text-sm text-ink-2" data-testid="watch-beside">
          Watch: {t.watchMinutes} min recorded for this one. The minutes and effort a person typed are what count.
        </p>
      ) : null}

      {a && t.state !== "open" ? (
        <Card className="mt-4">
          <CardHeader title="What was sent" action={a.loggedAs === "guardian" ? <Badge variant="blue">{AFTER_CHECK.loggedByParent}</Badge> : a.loggedAs === "staff" ? <Badge>Entered by staff</Badge> : null} />
          <CardBody>
            <Answers a={a} kind={t.kind} />
          </CardBody>
        </Card>
      ) : null}
      {a === null && t.state !== "open" && t.state !== "not_yet" ? <p className="mt-4 text-sm text-ink-3">No check was sent for this one. It stays unknown; it is never counted as zero.</p> : null}

      {others.length ? (
        <Card className="mt-4">
          <CardHeader title="Other checks still open" kicker={`${others.length} more from the last 7 days`} />
          <CardBody>
            <ul className="divide-y divide-edge">
              {others.slice(0, 6).map((o) => (
                <li key={`${o.eventId}-${o.date}`} className="py-1.5 first:pt-0 last:pb-0">
                  <Link href={`/anywhere/check/${o.eventId}/${o.date}${q}`} className="inline-flex min-h-11 items-center text-sm font-semibold text-brand underline">
                    {o.title}, {longDay(o.date, tz)}
                  </Link>
                </li>
              ))}
            </ul>
          </CardBody>
        </Card>
      ) : null}
    </div>
  );
}
