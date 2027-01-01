import type { MarkedDayKind } from "@/db/schema";

/**
 * Import preview: events whose title looks like a travel or rest day. Travel and rest days exist
 * only when a person marks them (owner decision 2026-12-14), so every box starts unticked and an
 * unticked event comes in as "Other", which blocks nothing. Renders inside the confirm form.
 */
export function DaySuggestions({ items }: { items: { uid: string; title: string; when: string; suggest: MarkedDayKind }[] }) {
  if (!items.length) return null;
  return (
    <fieldset className="mb-3 rounded-md border border-edge bg-surface p-3">
      <legend className="px-1 text-sm font-semibold">Travel or rest days?</legend>
      <p className="text-xs text-ink-2">Nothing is marked as a travel day or a rest day unless you tick it. Unticked ones come in as &quot;Other&quot; and do not change the recommended training days.</p>
      <ul className="mt-1 space-y-1">
        {items.map((i) => (
          <li key={i.uid}>
            <label className="flex min-h-11 items-start gap-2 text-sm">
              <input type="checkbox" name="mark" value={i.uid} className="mt-1" />
              <span>
                <span className="font-semibold">{i.title}</span> <span className="text-ink-3">({i.when})</span>
                <span className="block">{i.suggest === "travel" ? "Looks like travel. Mark as a travel day?" : "Looks like a rest day. Mark as a rest day?"}</span>
              </span>
            </label>
          </li>
        ))}
      </ul>
    </fieldset>
  );
}
