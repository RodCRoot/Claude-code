import { ButtonLink } from "@/components/ui";
import { requestLabel, type PublicSession } from "@/lib/public-schedule";
import { fmt } from "@/lib/time";

/** The public schedule by day. `newTab` is for the version shown inside another website. */
export function PublicScheduleList({ sessions, tz, newTab }: { sessions: PublicSession[]; tz: string; newTab?: boolean }) {
  const byDay = new Map<string, PublicSession[]>();
  for (const s of sessions) {
    const k = fmt(s.startsAt, "EEEE, MMM d", tz);
    byDay.set(k, [...(byDay.get(k) ?? []), s]);
  }
  return (
    <div className="space-y-6">
      {[...byDay.entries()].map(([day, list]) => (
        <section key={day}>
          <h2 className="kicker mb-2">{day}</h2>
          <ul className="divide-y divide-edge rounded-xl border border-edge bg-surface">
            {list.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <div className="font-medium">{s.title}</div>
                  <div className="text-sm text-ink-3">
                    {fmt(s.startsAt, "h:mm a", tz)} to {fmt(s.endsAt, "h:mm a", tz)}
                    {s.locationName ? ` · ${s.locationName}` : ""}
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <span className={`text-sm ${s.open ? "text-ok" : "text-ink-3"}`}>{s.open ? `${s.open} spot${s.open === 1 ? "" : "s"} open` : "Full"}</span>
                  {s.open ? (
                    <ButtonLink
                      href={`/inquire?session=${s.id}`}
                      size="sm"
                      variant={s.kind === "assessment" ? "primary" : "outline"}
                      aria-label={`${requestLabel(s.kind)}: ${s.title}, ${day}, ${fmt(s.startsAt, "h:mm a", tz)}`}
                      {...(newTab ? { target: "_blank", rel: "noopener" } : {})}
                    >
                      {requestLabel(s.kind)}
                    </ButtonLink>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
