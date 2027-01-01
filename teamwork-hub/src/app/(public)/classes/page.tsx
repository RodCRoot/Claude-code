import { PublicScheduleList } from "@/components/public/schedule-list";
import { ButtonLink, EmptyState } from "@/components/ui";
import { db } from "@/db";
import { listLocations, parseLocationParam } from "@/lib/locations";
import { listPublicSessions } from "@/lib/public-schedule";
import { getPublicSite } from "@/lib/public-site";

export const metadata = { title: "Schedule" };
export const dynamic = "force-dynamic";

/** Public schedule: only sessions marked public. Shows no attendee information — just open spots. */
export default async function PublicClasses({ searchParams }: { searchParams: Promise<{ location?: string }> }) {
  const { orgId, timezone } = await getPublicSite();
  const sp = await searchParams;
  const locs = orgId ? await listLocations(db, orgId, { activeOnly: true }) : [];
  const locationId = locs.find((l) => l.id === parseLocationParam(sp.location))?.id ?? null;
  const rows = orgId ? await listPublicSessions(db, orgId, timezone, { locationId }) : [];
  return (
    <div className="mx-auto max-w-4xl px-4 py-12">
      <h1 className="text-3xl font-bold">Public schedule</h1>
      <p className="mt-2 text-ink-2">
        Open sessions for the next two weeks (times in Bloomington, Indiana time). New here? Pick a time and tell us about the athlete. Members book inside the Hub.
      </p>
      {locs.length > 1 ? (
        <nav aria-label="Choose location" className="mt-4 flex flex-wrap gap-2">
          {[{ id: "", name: "All locations" }, ...locs].map((l) => (
            <a
              key={l.id || "all"}
              href={l.id ? `/classes?location=${l.id}` : "/classes"}
              aria-current={(locationId ?? "") === l.id ? "true" : undefined}
              className={`inline-flex min-h-11 items-center rounded-full border px-4 text-sm font-medium ${(locationId ?? "") === l.id ? "border-ink bg-ink text-surface" : "border-edge bg-surface hover:bg-surface-2"}`}
            >
              {l.name}
            </a>
          ))}
        </nav>
      ) : null}
      <div className="mt-8">
        {rows.length === 0 ? (
          <EmptyState title="No public sessions posted right now" action={<ButtonLink href="/inquire">Request an assessment</ButtonLink>}>
            Our coaches post assessment times and open sessions here.
          </EmptyState>
        ) : (
          <PublicScheduleList sessions={rows} tz={timezone} />
        )}
      </div>
    </div>
  );
}
