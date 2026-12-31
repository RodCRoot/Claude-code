export type PageOf<T> = { rows: T[]; page: number; pages: number; total: number; first: number; last: number };

/** One page of a list already in memory. An out-of-range or garbled page number falls back to the nearest real one. */
export function pageOf<T>(all: readonly T[], page: string | number | undefined, size = 50): PageOf<T> {
  const w = pageWindow(all.length, page, size);
  return { ...w, rows: all.slice(w.offset, w.offset + size) };
}

/** The same arithmetic for lists the database cuts. */
export function pageWindow(total: number, page: string | number | undefined, size = 50) {
  const pages = Math.max(1, Math.ceil(total / size));
  const n = Math.min(pages, Math.max(1, Math.trunc(Number(page)) || 1));
  const offset = (n - 1) * size;
  return { page: n, pages, total, offset, first: total ? offset + 1 : 0, last: Math.min(total, offset + size) };
}
