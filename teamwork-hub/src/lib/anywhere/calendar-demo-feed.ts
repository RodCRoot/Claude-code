import { addDaysYmd, DEFAULT_TZ, startOfWeekYmd, todayLocal } from "@/lib/time";
import { checkCalendarUrl, networkCalendarFetcher, type CalendarFetcher } from "./calendar-fetch";

/**
 * Sample calendars for the demo organization and for seeds. No network is involved: an address
 * whose host ends in `.example` (a name reserved for documentation that can never exist on the
 * internet) is answered from the generator below, and only when APP_MODE is "demo".
 *
 * The feed is worked out from today's date with fixed weekdays and stable UIDs, so refreshing a
 * demo link twice changes nothing, and a refresh a week later moves the window forward the way a
 * real team calendar does. Everything in it is synthetic.
 */
export const isDemoCalendarUrl = (raw: string): boolean => {
  const checked = checkCalendarUrl(raw);
  return checked.ok && checked.url.hostname.endsWith(".example");
};

const compact = (ymd: string) => ymd.replaceAll("-", "");

function vevent(lines: string[]): string {
  return ["BEGIN:VEVENT", ...lines, "END:VEVENT"].join("\r\n");
}

/** Calendar text for a demo address. The path decides which sample it is. */
export function demoCalendarText(pathname: string, today: string): string {
  const monday = startOfWeekYmd(today);
  const events: string[] = [];
  const p = pathname.toLowerCase();
  if (p.includes("school") || p.includes("weights") || p.includes("conditioning")) {
    // Before-school conditioning, Monday and Wednesday mornings (the practice days). Tuesday,
    // Friday and Sunday stay free in the samples. With one free weekday, a Friday before a Saturday
    // game can be recommended as a primer lift without breaking the days-in-a-row rule (sample
    // value 6), even in a week where the athlete also has a Teamwork session booked on Sunday.
    events.push(
      vevent([
        "UID:demo-school-conditioning",
        "SUMMARY:Before-school conditioning",
        "LOCATION:Sample school weight room",
        `DTSTART:${compact(addDaysYmd(monday, -28))}T064500`,
        `DTEND:${compact(addDaysYmd(monday, -28))}T073000`,
        `RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=${compact(addDaysYmd(monday, 118))}T235900`,
      ]),
    );
  } else if (p.includes("private") || p.includes("lesson")) {
    // One private session a week, Thursday after school, each its own event (as booking tools export
    // them).
    for (let w = -4; w <= 8; w++) {
      const day = addDaysYmd(monday, w * 7 + 3);
      events.push(vevent([`UID:demo-private-${day}`, "SUMMARY:Skills lesson", "LOCATION:Sample training studio", `DTSTART:${compact(day)}T163000`, `DTEND:${compact(day)}T171500`]));
    }
  } else {
    // A team schedule: practice Monday and Wednesday, a game most Saturdays, one tournament.
    events.push(
      vevent([
        "UID:demo-team-practice",
        "SUMMARY:Team practice",
        "LOCATION:Sample school gym",
        `DTSTART:${compact(addDaysYmd(monday, -28))}T154500`,
        `DTEND:${compact(addDaysYmd(monday, -28))}T173000`,
        `RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=${compact(addDaysYmd(monday, 118))}T235900`,
      ]),
    );
    for (let w = -4; w <= 8; w++) {
      const sat = addDaysYmd(monday, w * 7 + 5);
      if (w === 3) events.push(vevent([`UID:demo-team-tournament-${sat}`, "SUMMARY:Sample Invitational Tournament", "LOCATION:Sample Sports Complex", `DTSTART;VALUE=DATE:${compact(sat)}`]));
      else if (w % 4 !== 2) events.push(vevent([`UID:demo-team-game-${sat}`, `SUMMARY:Game vs Sample Opponent ${((w + 40) % 6) + 1}`, "LOCATION:Sample Field", `DTSTART:${compact(sat)}T100000`, `DTEND:${compact(sat)}T113000`]));
    }
  }
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Teamwork Hub//Synthetic demo calendar//EN", ...events, "END:VCALENDAR"].join("\r\n");
}

/** Answers `.example` addresses from the generator. Used by seeds, and by the app in demo mode. */
export function demoCalendarFetcher(opts: { today?: string; tz?: string } = {}): CalendarFetcher {
  return async (raw) => {
    const checked = checkCalendarUrl(raw);
    if (!checked.ok) return { ok: false, reason: "bad_url", requests: 0 };
    if (!checked.url.hostname.endsWith(".example")) return { ok: false, reason: "dns", requests: 0 };
    if (checked.url.pathname.toLowerCase().includes("missing")) return { ok: false, reason: "http_status", status: 404, requests: 1 };
    const today = opts.today ?? todayLocal(opts.tz ?? DEFAULT_TZ);
    return { ok: true, text: demoCalendarText(checked.url.pathname, today), requests: 1 };
  };
}

/**
 * The fetcher the app and the worker use when none is injected. Tests must inject their own: under
 * vitest this refuses to do anything, so a test can never reach the network by accident.
 */
export function defaultCalendarFetcher(): CalendarFetcher {
  if (process.env.VITEST) {
    return async () => {
      throw new Error("Tests must inject a calendar fetcher. The network is never used in tests.");
    };
  }
  if ((process.env.APP_MODE ?? "demo") !== "demo") return networkCalendarFetcher;
  const demo = demoCalendarFetcher();
  return (url) => (isDemoCalendarUrl(url) ? demo(url) : networkCalendarFetcher(url));
}
