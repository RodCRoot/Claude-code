import Link from "next/link";
import type { PageOf } from "@/lib/paging";

const step = "flex min-h-9 items-center rounded-md border border-edge px-3 text-sm font-semibold hover:bg-surface-2";

/** "1 to 50 of 312" with previous and next. Renders nothing when everything fits on one page. */
export function Pager({ p, href, noun = "rows", param = "page" }: { p: Omit<PageOf<unknown>, "rows">; /** Current address without the page number. */ href: string; noun?: string; param?: string }) {
  if (p.pages <= 1) return null;
  const to = (n: number) => `${href}${href.includes("?") ? "&" : "?"}${param}=${n}`;
  return (
    <nav aria-label={`Pages of ${noun}`} className="flex flex-wrap items-center justify-between gap-2 border-t border-edge px-4 py-2.5 text-sm">
      <span className="text-ink-2 tabular">
        {p.first.toLocaleString("en-US")} to {p.last.toLocaleString("en-US")} of {p.total.toLocaleString("en-US")} {noun}
      </span>
      <span className="flex items-center gap-2">
        {p.page > 1 ? (
          <Link rel="prev" className={step} href={to(p.page - 1)}>
            Previous
          </Link>
        ) : null}
        {p.page < p.pages ? (
          <Link rel="next" className={step} href={to(p.page + 1)}>
            Next
          </Link>
        ) : null}
      </span>
    </nav>
  );
}
