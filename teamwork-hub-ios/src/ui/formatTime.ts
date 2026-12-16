/**
 * A saved time in words for the person: "today at 4:05 PM", or "Tue, Dec 15 at 4:05 PM" for
 * another day. Uses the phone's own time zone and 12 or 24 hour setting.
 */
export function formatTime(isoTime: string, now: Date = new Date(), locale?: string): string {
  const date = new Date(isoTime);
  if (Number.isNaN(date.getTime())) return isoTime;
  let time: string;
  let day: string;
  try {
    time = date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
    day = date.toLocaleDateString(locale, { weekday: 'short', month: 'short', day: 'numeric' });
  } catch {
    time = date.toTimeString().slice(0, 5);
    day = date.toDateString();
  }
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  return sameDay ? `today at ${time}` : `${day} at ${time}`;
}
