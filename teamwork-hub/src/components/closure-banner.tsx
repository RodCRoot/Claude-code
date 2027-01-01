import { Callout } from "@/components/ui";
import { db } from "@/db";
import { closureLabel, closuresBetween } from "@/lib/scheduling/closures";
import { DEFAULT_TZ } from "@/lib/time";

/** "Closed Thu Jan 1: New Year's Day". Shows closures that touch the span; nothing when there are none. */
export async function ClosureBanner({ orgId, tz = DEFAULT_TZ, from, to, className }: { orgId: string; tz?: string; /** Defaults to the next 7 days. */ from?: Date; to?: Date; className?: string }) {
  const start = from ?? new Date();
  const list = await closuresBetween(db, orgId, start, to ?? new Date(start.getTime() + 7 * 86_400_000));
  if (!list.length) return null;
  return (
    <Callout tone="warn" className={className}>
      <ul className="space-y-0.5">
        {list.map((c) => (
          <li key={c.id}>
            <strong>
              {c.location ? `${c.location} closed` : "Closed"} {closureLabel(c, tz)}
            </strong>
            : {c.reason}
          </li>
        ))}
      </ul>
    </Callout>
  );
}
