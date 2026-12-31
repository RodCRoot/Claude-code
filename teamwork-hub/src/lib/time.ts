import { formatInTimeZone, fromZonedTime, toZonedTime } from "date-fns-tz";

export const DEFAULT_TZ = "America/Indiana/Indianapolis";

/**
 * Local wall-clock time of an instant, as a Date whose UTC fields are the local ones. Pages convert
 * tens of thousands of session times, and the library call costs about 10 µs each, so the zone's
 * offset is remembered per quarter hour (zone changes only ever happen on a quarter hour).
 */
const QUARTER_MS = 900_000;
const offsets = new Map<string, Map<number, number>>();
function wallClock(d: Date, tz: string): Date {
  const ms = d.getTime();
  const quarter = Math.floor(ms / QUARTER_MS);
  let zone = offsets.get(tz);
  if (!zone) offsets.set(tz, (zone = new Map()));
  let offset = zone.get(quarter);
  if (offset === undefined) {
    if (zone.size >= 50_000) zone.clear();
    const at = new Date(quarter * QUARTER_MS);
    offset = Date.parse(formatInTimeZone(at, tz, "yyyy-MM-dd'T'HH:mm:ss'Z'")) - at.getTime();
    zone.set(quarter, offset);
  }
  return new Date(ms + offset);
}

/** "2026-03-08" + "06:00" in a timezone → UTC instant. DST-correct. */
export function localToUtc(dateYmd: string, timeHm: string, tz = DEFAULT_TZ): Date {
  return fromZonedTime(`${dateYmd}T${timeHm.length === 5 ? timeHm + ":00" : timeHm}`, tz);
}

export function fmt(d: Date | string | null | undefined, pattern = "MMM d, yyyy h:mm a", tz = DEFAULT_TZ): string {
  if (!d) return "—";
  const at = typeof d === "string" ? new Date(d) : d;
  if (pattern === "yyyy-MM-dd") return localYmd(at, tz);
  if (pattern === "HH:mm") return wallClock(at, tz).toISOString().slice(11, 16);
  return formatInTimeZone(at, tz, pattern);
}

export function fmtDate(d: Date | string | null | undefined, tz = DEFAULT_TZ) {
  if (!d) return "—";
  if (typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)) {
    const [y, m, day] = d.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, day, 12)).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  }
  return fmt(d, "MMM d, yyyy", tz);
}

export function fmtTime(d: Date | string, tz = DEFAULT_TZ) {
  return fmt(d, "h:mm a", tz);
}

/** Today's local calendar date (YYYY-MM-DD) in the facility timezone. */
export function todayLocal(tz = DEFAULT_TZ, now = new Date()): string {
  return localYmd(now, tz);
}

export function addDaysYmd(ymd: string, n: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n, 12)).toISOString().slice(0, 10);
}

/** ISO weekday (1=Mon..7=Sun) of a YYYY-MM-DD date. */
export function isoWeekday(ymd: string): number {
  const [y, m, d] = ymd.split("-").map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay();
  return wd === 0 ? 7 : wd;
}

/** UTC bounds of a local day. */
export function localDayBounds(ymd: string, tz = DEFAULT_TZ): { start: Date; end: Date } {
  return { start: localToUtc(ymd, "00:00", tz), end: localToUtc(addDaysYmd(ymd, 1), "00:00", tz) };
}

export function localYmd(d: Date, tz = DEFAULT_TZ) {
  return wallClock(d, tz).toISOString().slice(0, 10);
}

export function zoned(d: Date, tz = DEFAULT_TZ) {
  return toZonedTime(d, tz);
}

/** Remembers answers for date strings: streaks ask for the same few hundred dates tens of thousands of times. */
function remembered(f: (ymd: string) => string): (ymd: string) => string {
  const known = new Map<string, string>();
  return (ymd) => {
    let out = known.get(ymd);
    if (out === undefined) {
      out = f(ymd);
      if (known.size >= 20_000) known.clear();
      known.set(ymd, out);
    }
    return out;
  };
}

/** Monday of the week. */
export const startOfWeekYmd = remembered((ymd) => addDaysYmd(ymd, -(isoWeekday(ymd) - 1)));

/** The same weekday one week later. */
export const nextWeekYmd = remembered((ymd) => addDaysYmd(ymd, 7));

export function daysBetween(a: string, b: string): number {
  const pa = Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10));
  const pb = Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10));
  return Math.round((pb - pa) / 86_400_000);
}
