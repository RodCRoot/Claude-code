/** Where to go after signing in: only a path inside this app, never another site. */
export function safeNext(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 300 || !/^\/[A-Za-z0-9]/.test(raw) || /[\\\s]/.test(raw)) return null;
  if (/^\/(login|api|dev|reset|invite)(\/|\?|$)/.test(raw)) return null;
  return raw;
}

export const withNext = (path: string, next: string | null) => (next ? `${path}?next=${encodeURIComponent(next)}` : path);
