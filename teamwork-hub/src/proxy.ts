import { safeNext } from "@/lib/auth/next-path";
import { NextResponse, type NextRequest } from "next/server";
import { showcaseRateOk } from "@/lib/showcase/rate-limit";

/**
 * Security headers (incl. a per-request nonce-based Content-Security-Policy) + an optimistic
 * redirect for signed-out users on app routes. Real authorization happens server-side in every
 * page, action, and route handler.
 */
const APP_PREFIXES = ["/today", "/people", "/schedule", "/billing", "/training", "/science", "/performance", "/messages", "/documents", "/reports", "/settings", "/imports", "/kiosk", "/payroll", "/time", "/shop", "/refer", "/showcase", "/recap", "/leaderboards", "/wins", "/here", "/check-ins", "/follow-ups", "/events", "/scoreboard", "/goals", "/anywhere"];

/**
 * Hosted checkout pages a payment form may be redirected to (Stripe Checkout / PayPal approval).
 * Only allowed as form targets on the invoice page that renders the "Pay" form; the app loads no
 * third-party scripts (no PayPal JS SDK / Stripe.js), so script-src stays first-party.
 */
const CHECKOUT_FORM_TARGETS = ["https://checkout.stripe.com", "https://www.paypal.com", "https://www.sandbox.paypal.com"];
const PAYMENT_PAGE = /^\/billing\/invoices\/[^/]+$/;
/**
 * Pages with the "Add a card / bank account" form, which redirects to Stripe-hosted Checkout in setup
 * mode. Only Stripe's checkout host is added, only on these two pages; still no third-party script.
 */
const METHOD_SETUP_PAGE = /^\/billing\/(payment-methods|signup\/[^/]+)$/;
const SETUP_FORM_TARGETS = ["https://checkout.stripe.com"];

/** Athlete logger service worker (public/training-sw.js), registered with scope /training/today. */
export const TRAINING_SW_PATH = "/training-sw.js";
export const WORKER_CSP = "default-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

/**
 * The one page other websites may show in an iframe: the read-only public schedule. It has no forms
 * and nothing signed-in, so framing it gives a hostile page nothing to trick a click out of.
 */
export const EMBED_PAGE = /^\/embed\/classes$/;

export function buildCsp(opts: { nonce: string; pathname: string; isDev: boolean; https: boolean }): string {
  const { nonce, pathname, isDev, https } = opts;
  const formAction = ["'self'", ...(PAYMENT_PAGE.test(pathname) ? CHECKOUT_FORM_TARGETS : []), ...(METHOD_SETUP_PAGE.test(pathname) ? SETUP_FORM_TARGETS : [])];
  const directives = [
    `default-src 'self'`,
    // 'strict-dynamic': scripts loaded by nonce'd Next.js bundles are trusted; nothing else is.
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ""}`,
    `style-src 'self' ${isDev ? "'unsafe-inline'" : `'nonce-${nonce}'`}`,
    // React `style={…}` attributes (progress bars, charts) — attributes cannot carry a nonce and
    // cannot execute script; <style> elements still require the nonce.
    `style-src-attr 'unsafe-inline'`,
    `img-src 'self' blob: data:`,
    `font-src 'self'`,
    `connect-src 'self'${isDev ? " ws: wss:" : ""}`,
    `media-src 'self'`,
    // Only the same-origin training service worker (public/training-sw.js); no blob: workers.
    `worker-src 'self'`,
    `manifest-src 'self'`,
    `frame-src 'none'`,
    `object-src 'none'`,
    `base-uri 'self'`,
    `form-action ${EMBED_PAGE.test(pathname) ? "'none'" : formAction.join(" ")}`,
    `frame-ancestors ${EMBED_PAGE.test(pathname) ? "*" : "'none'"}`,
    ...(https ? ["upgrade-insecure-requests"] : []),
  ];
  return directives.join("; ");
}

/**
 * Optional site-wide HTTP Basic Auth for a PRIVATE staging deployment (STAGING_BASIC_AUTH_USER +
 * STAGING_BASIC_AUTH_PASSWORD). It sits in front of the app's own login, so nobody without the
 * shared staging credential can even see the sign-in page. Exempt: the health check (load
 * balancer), payment webhooks (providers can't send basic auth; they are signature-verified) and the
 * phone app's device API (it authenticates with its own pairing code and bearer token, and the
 * Authorization header it sends is that token, so it cannot also carry the staging credential).
 */
const BASIC_AUTH_EXEMPT = [/^\/api\/health$/, /^\/api\/webhooks\//, /^\/api\/devices\//];

function timingSafeEqualStr(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}

export function basicAuthOk(authorization: string | null, user: string, password: string): boolean {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(authorization ?? "");
  if (!m) return false;
  let decoded: string;
  try {
    decoded = new TextDecoder().decode(Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0)));
  } catch {
    return false;
  }
  const i = decoded.indexOf(":");
  if (i < 0) return false;
  // Evaluate both comparisons (no short-circuit) so timing doesn't reveal which part was wrong.
  const u = timingSafeEqualStr(decoded.slice(0, i), user);
  const p = timingSafeEqualStr(decoded.slice(i + 1), password);
  return u && p;
}

function makeNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const gateUser = process.env.STAGING_BASIC_AUTH_USER;
  const gatePass = process.env.STAGING_BASIC_AUTH_PASSWORD;
  if (gateUser && gatePass && !BASIC_AUTH_EXEMPT.some((r) => r.test(pathname)) && !basicAuthOk(request.headers.get("authorization"), gateUser, gatePass)) {
    return new NextResponse("Authentication required.", {
      status: 401,
      headers: { "WWW-Authenticate": 'Basic realm="Teamwork Hub staging", charset="UTF-8"', "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" },
    });
  }
  // Public Showcase links (/s/<token>): no sign-in, rate-limited per client, never indexed.
  const isShowcase = pathname.startsWith("/s/");
  if (isShowcase && !showcaseRateOk(request.headers.get("x-forwarded-for"))) {
    return new NextResponse("Too many requests. Please try again in a minute.", { status: 429, headers: { "Retry-After": "60", "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow" } });
  }
  if (APP_PREFIXES.some((p) => pathname === p || pathname.startsWith(p + "/")) && !request.cookies.has("tw_session")) {
    const url = request.nextUrl.clone();
    // Come back to the page they asked for once they have signed in.
    const next = request.method === "GET" ? safeNext(pathname + request.nextUrl.search) : null;
    url.pathname = "/login";
    url.search = next && next !== "/today" ? `?next=${encodeURIComponent(next)}` : "";
    return NextResponse.redirect(url);
  }
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-pathname", pathname);

  // API route handlers return JSON/files and set their own (stricter) CSP where they serve bytes.
  const isApi = pathname.startsWith("/api/");
  // The training service worker script gets its own policy: a worker's CSP comes from its script
  // response, and it needs no nonce (no inline code; only same-origin fetches).
  const isWorker = pathname === TRAINING_SW_PATH;
  let csp: string | null = null;
  if (isWorker) {
    csp = WORKER_CSP;
  } else if (!isApi) {
    const nonce = makeNonce();
    const https = request.nextUrl.protocol === "https:" || request.headers.get("x-forwarded-proto") === "https" || (process.env.APP_URL ?? "").startsWith("https://");
    csp = buildCsp({ nonce, pathname, isDev: process.env.NODE_ENV === "development", https });
    // Next.js reads the nonce from the request's CSP header and applies it to its own scripts/styles.
    requestHeaders.set("x-nonce", nonce);
    requestHeaders.set("Content-Security-Policy", csp);
  }

  const res = NextResponse.next({ request: { headers: requestHeaders } });
  if (csp) res.headers.set("Content-Security-Policy", csp);
  if (!EMBED_PAGE.test(pathname)) res.headers.set("X-Frame-Options", "DENY");
  res.headers.set("X-Content-Type-Options", "nosniff");
  res.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  res.headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(self)");
  if (process.env.NODE_ENV === "production") res.headers.set("Strict-Transport-Security", "max-age=63072000; includeSubDomains");
  // Demo and staging deployments must never show up in search results.
  if (process.env.APP_MODE !== "production" || isShowcase) res.headers.set("X-Robots-Tag", "noindex, nofollow");
  // Private data must never be cached by shared caches.
  if (!pathname.startsWith("/_next") && pathname !== "/" && !pathname.startsWith("/programs") && !pathname.startsWith("/classes")) {
    res.headers.set("Cache-Control", "private, no-store");
  }
  if (isWorker) res.headers.set("Cache-Control", "no-cache");
  return res;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
