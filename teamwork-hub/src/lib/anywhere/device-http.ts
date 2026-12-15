import "server-only";
import { createRateLimiter, type RateLimiter } from "@/lib/showcase/rate-limit";
import { reportError } from "@/lib/observability";
import { INGEST_MAX_BODY_BYTES } from "./device-common";

/**
 * Shared pieces of the phone app's API (/api/devices/*). These routes carry no session cookie:
 * the phone proves who it is with a pairing code (once) and then a bearer token.
 *
 * Every answer is JSON with `Cache-Control: no-store`. Every error is `{ "error": "<code>" }`
 * with a stable code the app can switch on. Nothing here writes a token, a pairing code or a
 * request body to a log: errors are reported with the route name only.
 */

const HEADERS = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" };

export const deviceJson = (body: unknown, status = 200, extra: Record<string, string> = {}) => Response.json(body, { status, headers: { ...HEADERS, ...extra } });

export type DeviceApiError =
  | "invalid_json"
  | "invalid_request"
  | "body_too_large"
  | "too_many_items"
  | "rate_limited"
  | "invalid_code"
  | "not_enabled"
  | "too_many_devices"
  | "unauthorized"
  | "sync_paused"
  | "server_error";

const STATUS: Record<DeviceApiError, number> = {
  invalid_json: 400,
  invalid_request: 400,
  body_too_large: 413,
  too_many_items: 413,
  rate_limited: 429,
  invalid_code: 400,
  not_enabled: 403,
  too_many_devices: 409,
  unauthorized: 401,
  sync_paused: 403,
  server_error: 500,
};

export function deviceError(error: DeviceApiError, retryAfterSeconds?: number): Response {
  const extra: Record<string, string> = {};
  if (retryAfterSeconds) extra["Retry-After"] = String(retryAfterSeconds);
  if (error === "unauthorized") extra["WWW-Authenticate"] = 'Bearer realm="Teamwork Hub devices"';
  return deviceJson({ error }, STATUS[error], extra);
}

/** Report an unexpected failure by route name only, and answer with the generic code. */
export function deviceServerError(e: unknown, route: string): Response {
  reportError(e, { where: `route:${route}` });
  return deviceError("server_error");
}

/** The token from `Authorization: Bearer <token>`, or null. */
export function bearerToken(req: Request): string | null {
  const m = /^Bearer\s+([A-Za-z0-9_-]{1,200})$/i.exec(req.headers.get("authorization") ?? "");
  return m ? m[1] : null;
}

/** Same client key the public Showcase limiter uses: the first X-Forwarded-For hop, or "direct". */
export const clientKey = (req: Request) => (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim().slice(0, 64) || "direct";

/**
 * Read a JSON body without ever holding more than the cap in memory. Returns the parsed value, or
 * the error code to answer with. An empty body is `invalid_json`.
 */
export async function readJsonBody(req: Request, maxBytes = INGEST_MAX_BODY_BYTES): Promise<{ ok: true; value: unknown } | { ok: false; error: "invalid_json" | "body_too_large" }> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, error: "body_too_large" };
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body?.getReader();
  if (!reader) return { ok: false, error: "invalid_json" };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, error: "body_too_large" };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) };
  } catch {
    return { ok: false, error: "invalid_json" };
  }
}

// ---------------------------------------------------------------------------
// Rate limits (per server process, in memory; see src/lib/showcase/rate-limit.ts)
// ---------------------------------------------------------------------------

export const DEVICE_RATE = {
  /** Pairing attempts from one client. */
  pairPerClient: { limit: 10, windowMs: 10 * 60_000 },
  /** Attempts on one code (by its hash). */
  pairPerCode: { limit: 5, windowMs: 10 * 60_000 },
  /** Wrong codes across all clients: when this many fail, pairing pauses for the rest of the window. */
  pairFailuresGlobal: { limit: 200, windowMs: 10 * 60_000 },
  /** Requests carrying a bearer token from one client, before the token is even looked at. */
  authedPerClient: { limit: 240, windowMs: 60_000 },
  /** Wrong or revoked tokens from one client. */
  badTokenPerClient: { limit: 20, windowMs: 10 * 60_000 },
  /** Requests for one connection. */
  perToken: { limit: 60, windowMs: 60_000 },
} as const;

type Limiters = Record<keyof typeof DEVICE_RATE, RateLimiter>;
const g = globalThis as unknown as { __twDeviceLimiters?: Limiters };

export function deviceLimiters(): Limiters {
  if (!g.__twDeviceLimiters) {
    g.__twDeviceLimiters = Object.fromEntries(Object.entries(DEVICE_RATE).map(([k, o]) => [k, createRateLimiter(o)])) as Limiters;
  }
  return g.__twDeviceLimiters;
}

/** For tests: start every window again. */
export function resetDeviceLimiters() {
  g.__twDeviceLimiters = undefined;
}

/** Seconds to put in Retry-After: the whole window, since the limiter does not track when its window began per key. */
export function retryAfter(windowMs: number) {
  return Math.ceil(windowMs / 1000);
}
