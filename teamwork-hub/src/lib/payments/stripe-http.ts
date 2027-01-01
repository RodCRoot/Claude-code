/**
 * The one place the hub talks HTTP to Stripe. Every call:
 * - sends `Stripe-Version` from one constant, so request and response shapes do not move under the code
 *   when Stripe releases a version or the account default changes;
 * - has a timeout, so a hung connection cannot hold a worker;
 * - sorts a failure into "Stripe said no" (definite: nothing was done) or "outcome not known"
 *   (timeout, network error, 429, 5xx, idempotency conflict), because only the first kind may be
 *   reported as "nothing was charged".
 */
import { assertNotLiveOutsideProduction, ProviderNotConfiguredError } from "./provider";

/**
 * API version the request shapes and the webhook parser were checked against in the Stripe sandbox
 * (2026-12-01). It is the newest version at that date and the test account's default. Two things in it
 * that older code got wrong: `payment_method_types` is rejected on create calls (use
 * `allowed_payment_method_types`), and an invoice carries no `payment_intent` (see invoice payments).
 * The dashboard webhook endpoint MUST be created with this same API version, or event payloads will
 * have a different shape than the parser expects.
 */
export const STRIPE_API_VERSION = "2026-11-18.endive";

/** Stripe's own SDK default is 80s; a charge that takes longer than this is treated as "outcome not known". */
export const STRIPE_TIMEOUT_MS = 30_000;

const BASE = "https://api.stripe.com";
const ENV = ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"];

type Obj = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" && v ? v : null);

export type StripeKeyInfo = { mode: "test" | "live" | "unknown"; restricted: boolean };

/**
 * What kind of key is configured, from its documented prefix only (the key itself is never logged or shown).
 * Standard secret keys are `sk_test_…` / `sk_live_…`; restricted keys are `rk_test_…` / `rk_live_…`.
 */
export function stripeKeyInfo(key: string | undefined | null = process.env.STRIPE_SECRET_KEY): StripeKeyInfo | null {
  if (!key) return null;
  const m = /^(sk|rk)_(test|live)_/.exec(key);
  if (!m) return { mode: "unknown", restricted: false };
  return { mode: m[2] as "test" | "live", restricted: m[1] === "rk" };
}

/** The configured key, or an honest error. Live keys are refused outside APP_MODE=production. */
export function stripeSecretKey(): string {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key || !process.env.STRIPE_WEBHOOK_SECRET) throw new ProviderNotConfiguredError("stripe", ENV.filter((n) => !process.env[n]));
  assertNotLiveOutsideProduction("stripe", stripeKeyInfo(key)?.mode === "live");
  return key;
}

/**
 * Whether this hub expects LIVE Stripe events. Live only when it runs as production AND the configured
 * key is not a test key. Everything else (demo, staging, production still on test keys) expects test events.
 */
export function stripeExpectsLivemode(): boolean {
  return process.env.APP_MODE === "production" && stripeKeyInfo()?.mode !== "test";
}

export class StripeError extends Error {
  /** HTTP status, or null when no answer arrived (timeout, network error). */
  readonly status: number | null;
  /** true = Stripe answered and refused: the request did nothing. false = the outcome is not known. */
  readonly definite: boolean;
  readonly type: string | null;
  readonly code: string | null;
  readonly declineCode: string | null;
  /** The `error` object from Stripe's answer, when there was one. */
  readonly body: Obj | null;
  constructor(message: string, info: { status: number | null; definite: boolean; body?: Obj | null }) {
    super(message);
    this.name = "StripeError";
    this.status = info.status;
    this.definite = info.definite;
    this.body = info.body ?? null;
    this.type = str(this.body?.type);
    this.code = str(this.body?.code);
    this.declineCode = str(this.body?.decline_code);
  }
}

/**
 * True when an error from a provider call does NOT prove that nothing happened. Anything that is not a
 * definite refusal counts: a charge or refund may exist, so the caller must retry with the SAME
 * idempotency key (or look the object up) and must not tell anyone that nothing was charged.
 */
export function outcomeUnknown(e: unknown): boolean {
  if (e instanceof StripeError) return !e.definite;
  if (e instanceof ProviderNotConfiguredError) return false;
  if (e instanceof Error && e.name === "ProviderUnsupportedError") return false;
  return true;
}

export type StripeParams = Record<string, string | number | undefined | null> | URLSearchParams;

function encode(params: StripeParams): string {
  if (params instanceof URLSearchParams) return params.toString();
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v != null && v !== "") u.append(k, String(v));
  return u.toString();
}

/** One Stripe API call. Throws StripeError on any failure; returns the parsed JSON on 2xx. */
export async function stripeRequest(method: "GET" | "POST", path: string, params: StripeParams = {}, opts: { idempotencyKey?: string; timeoutMs?: number } = {}): Promise<Obj> {
  const key = stripeSecretKey();
  const body = encode(params);
  const url = method === "GET" ? `${BASE}${path}${body ? `?${body}` : ""}` : `${BASE}${path}`;
  const headers: Record<string, string> = { Authorization: `Bearer ${key}`, "Stripe-Version": STRIPE_API_VERSION };
  if (method === "POST") {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    if (opts.idempotencyKey) headers["Idempotency-Key"] = opts.idempotencyKey;
  }
  const label = `Stripe ${method} ${path.split("?")[0]}`;
  let res: Response;
  try {
    res = await fetch(url, { method, headers, body: method === "POST" ? body : undefined, signal: AbortSignal.timeout(opts.timeoutMs ?? STRIPE_TIMEOUT_MS) });
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    throw new StripeError(`${label} got no answer (${timedOut ? "timed out" : "network error"})`, { status: null, definite: false });
  }
  let json: Obj;
  try {
    json = (await res.json()) as Obj;
  } catch {
    // A 2xx whose body cannot be read is still "not known": the request may have been carried out.
    if (res.ok) throw new StripeError(`${label} answered ${res.status} with an unreadable body`, { status: res.status, definite: false });
    json = {};
  }
  if (res.ok) return json;
  const err = (json.error && typeof json.error === "object" ? json.error : {}) as Obj;
  // 4xx = Stripe refused. Not definite: 409 / idempotency_error (the same key is in use or was used for
  // another request, so an earlier call may have gone through) and 429 (asked to retry).
  const definite = res.status >= 400 && res.status < 500 && res.status !== 409 && res.status !== 429 && str(err.type) !== "idempotency_error";
  throw new StripeError(`${label} failed (${res.status}): ${str(err.message) ?? "unknown error"}`, { status: res.status, definite, body: err });
}
