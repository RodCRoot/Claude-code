import { lookup as dnsLookup } from "node:dns/promises";
import https from "node:https";
import net from "node:net";
import { ICS_MAX_BYTES } from "./ics";

/**
 * Outbound fetch of a linked calendar (My Season > Calendar links).
 *
 * This is the only place in the Anywhere module that opens a connection to an address a family
 * typed in, so it is written as a server-side request forgery guard first and a fetcher second:
 *
 * - https only. `webcal://` is read as https. No user name or password in the address, port 443
 *   only, and a host that is a name (never a number address, never a single-label or internal name).
 * - The host is resolved here. EVERY address it resolves to must be a public one: loopback,
 *   private, link-local, carrier-grade NAT, multicast, reserved, documentation, cloud metadata and
 *   the IPv6 forms of all of those (mapped, NAT64, 6to4, Teredo, unique local) are refused.
 * - The connection is made to the address that was just checked (the request's own DNS lookup is
 *   replaced by it), so a name that answers "public" to the check and "private" a moment later
 *   (DNS rebinding) still connects to the checked address. TLS still verifies the certificate
 *   against the host name.
 * - At most 3 redirects, followed by hand, each one validated and resolved again from scratch.
 * - No cookies, no credentials, no referrer; one honest User-Agent.
 * - 10 seconds for the whole chain. Reading stops at 256 KB (the same limit as an uploaded file).
 * - Only `text/calendar` or `text/plain` bodies are accepted.
 * - Nothing inside the calendar is ever followed: the text goes to the bounded scanner in ics.ts.
 *
 * The address is a secret (it carries a private token). Nothing here logs it or puts it in an
 * error: failures are reported as a reason code and turned into plain words by
 * `fetchFailureMessage`.
 *
 * `makeCalendarFetcher` takes the resolver and the requester as arguments so tests exercise every
 * rule with fakes and never touch the network.
 */
export const CALENDAR_FETCH_TIMEOUT_MS = 10_000;
export const CALENDAR_MAX_REDIRECTS = 3;
export const CALENDAR_MAX_BYTES = ICS_MAX_BYTES;
export const CALENDAR_MAX_URL_LENGTH = 2_000;
export const CALENDAR_USER_AGENT = "TeamworkHub-CalendarLink/1.0 (calendar subscription reader)";

export type FetchFailure = "bad_url" | "blocked_address" | "dns" | "unreachable" | "timeout" | "too_many_redirects" | "bad_redirect" | "http_status" | "not_calendar" | "too_large" | "not_text";
export type CalendarFetchResult = { ok: true; text: string; requests: number } | { ok: false; reason: FetchFailure; requests: number; status?: number };
/** The injectable interface. Everything that needs a calendar's text takes one of these. */
export type CalendarFetcher = (url: string) => Promise<CalendarFetchResult>;

// ---------------------------------------------------------------------------
// Address classes
// ---------------------------------------------------------------------------

export type AddressClass =
  | "unspecified"
  | "loopback"
  | "private"
  | "cgnat"
  | "link_local"
  | "site_local"
  | "metadata"
  | "multicast"
  | "broadcast"
  | "documentation"
  | "benchmark"
  | "reserved"
  | "ipv4_mapped"
  | "nat64"
  | "six_to_four"
  | "teredo"
  | "discard"
  | "invalid";

function parseV4(ip: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.every((x) => x <= 255) ? o : null;
}

function v4Class(o: number[]): AddressClass | null {
  const [a, b, c, d] = o;
  if (a === 0) return "unspecified";
  if (a === 10) return "private";
  if (a === 100 && b >= 64 && b <= 127) return "cgnat";
  if (a === 127) return "loopback";
  if (a === 169 && b === 254) return c === 169 && d === 254 ? "metadata" : "link_local";
  if (a === 172 && b >= 16 && b <= 31) return "private";
  if (a === 192 && b === 0 && c === 0) return "reserved";
  if (a === 192 && b === 0 && c === 2) return "documentation";
  if (a === 192 && b === 88 && c === 99) return "reserved";
  if (a === 192 && b === 168) return "private";
  if (a === 198 && (b === 18 || b === 19)) return "benchmark";
  if (a === 198 && b === 51 && c === 100) return "documentation";
  if (a === 203 && b === 0 && c === 113) return "documentation";
  if (a >= 224 && a <= 239) return "multicast";
  if (a === 255 && b === 255 && c === 255 && d === 255) return "broadcast";
  if (a >= 240) return "reserved";
  return null;
}

/** IPv6 text into eight 16-bit groups. Null when it is not a plain IPv6 address (zone ids are refused). */
function parseV6(ip: string): number[] | null {
  if (ip.includes("%") || !/^[0-9a-fA-F:.]+$/.test(ip)) return null;
  let text = ip;
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseV4(tail);
    if (!v4) return null;
    text = `${text.slice(0, lastColon + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const groups = (part: string) => (part === "" ? [] : part.split(":"));
  const head = groups(halves[0]);
  const rest = halves.length === 2 ? groups(halves[1]) : [];
  if ([...head, ...rest].some((g) => !/^[0-9a-fA-F]{1,4}$/.test(g))) return null;
  if (halves.length === 1 ? head.length !== 8 : head.length + rest.length > 7) return null;
  const fill = halves.length === 2 ? new Array(8 - head.length - rest.length).fill("0") : [];
  return [...head, ...fill, ...rest].map((g) => parseInt(g, 16));
}

function v6Class(g: number[]): AddressClass | null {
  const embedded = (hi: number, lo: number) => v4Class([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]);
  if (g.every((x) => x === 0)) return "unspecified";
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return "loopback";
  // fd00:ec2::254 is the IPv6 address of a cloud metadata service.
  if (g[0] === 0xfd00 && g[1] === 0x0ec2 && g.slice(2, 7).every((x) => x === 0) && g[7] === 0x254) return "metadata";
  // ::ffff:a.b.c.d (IPv4-mapped) and the old ::a.b.c.d form: judged by the IPv4 address inside, and refused either way.
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return embedded(g[6], g[7]) ?? "ipv4_mapped";
  // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64): reach IPv4 addresses through a translator.
  if (g[0] === 0x64 && g[1] === 0xff9b) return (g.slice(2, 6).every((x) => x === 0) ? embedded(g[6], g[7]) : null) ?? "nat64";
  if (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return "discard";
  if (g[0] === 0x2001 && g[1] === 0x0db8) return "documentation";
  if (g[0] === 0x3fff && g[1] <= 0x0fff) return "documentation";
  if (g[0] === 0x2001 && g[1] === 0) return "teredo";
  if (g[0] === 0x2001 && g[1] < 0x0200) return "reserved";
  if (g[0] === 0x2002) return embedded(g[1], g[2]) ?? "six_to_four";
  if ((g[0] & 0xfe00) === 0xfc00) return "private";
  if ((g[0] & 0xffc0) === 0xfe80) return "link_local";
  if ((g[0] & 0xffc0) === 0xfec0) return "site_local";
  if ((g[0] & 0xff00) === 0xff00) return "multicast";
  // Everything outside global unicast (2000::/3) is unassigned or special.
  if ((g[0] & 0xe000) !== 0x2000) return "reserved";
  return null;
}

/**
 * Why an address must not be connected to, or null when it is an ordinary public address.
 * Pure. Anything that cannot be read as an address is "invalid" (refused).
 */
export function addressClass(ip: string): AddressClass | null {
  const v4 = parseV4(ip);
  if (v4) return v4Class(v4);
  const v6 = parseV6(ip);
  if (v6) return v6Class(v6);
  return "invalid";
}

// ---------------------------------------------------------------------------
// URL rules
// ---------------------------------------------------------------------------

const INTERNAL_SUFFIXES = [".localhost", ".local", ".localdomain", ".internal", ".intranet", ".lan", ".home", ".corp", ".private", ".home.arpa", ".in-addr.arpa", ".ip6.arpa"];

export type CheckedUrl = { ok: true; url: URL } | { ok: false; message: string };

/**
 * Is this an address we are willing to fetch? Pure: no DNS here (see `makeCalendarFetcher`).
 * `allowWebcal` is true for what a person pasted and false for a redirect target.
 */
export function checkCalendarUrl(raw: string, opts: { allowWebcal?: boolean } = {}): CheckedUrl {
  const bad = (message: string): CheckedUrl => ({ ok: false, message });
  let text = (raw ?? "").trim();
  if (!text) return bad("Paste the calendar's link.");
  if (text.length > CALENDAR_MAX_URL_LENGTH) return bad("That link is too long to be a calendar address.");
  if (/[\u0000- \u007f]/.test(text)) return bad("That link has a space or a hidden character in it. Copy it again.");
  if (opts.allowWebcal !== false) text = text.replace(/^webcals?:\/\//i, "https://");
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return bad("That does not look like a link. It should start with https:// or webcal://.");
  }
  if (url.protocol !== "https:") return bad("Only secure links can be used. The link should start with https:// or webcal://.");
  if (url.username || url.password) return bad("Links with a user name or password in them cannot be used.");
  if (url.port && url.port !== "443") return bad("Links to an unusual port cannot be used.");
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || host.length > 253) return bad("That link has no usable host name.");
  if (host.startsWith("[") || net.isIP(host) !== 0) return bad("Use the calendar's web address, not a number address.");
  if (!host.includes(".") || host === "localhost" || INTERNAL_SUFFIXES.some((s) => host.endsWith(s))) return bad("That address is not on the public internet.");
  if (!host.split(".").every((label) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return bad("That link has a host name that cannot be used.");
  // A host whose last label is all digits is a number address in disguise.
  if (/^\d+$/.test(host.split(".").pop()!)) return bad("Use the calendar's web address, not a number address.");
  url.hostname = host;
  url.hash = "";
  return { ok: true, url };
}

/** What may be shown after saving: the host, and the last four characters. Never more. */
export function maskCalendarUrl(url: URL | string): { host: string; tail: string } {
  const u = typeof url === "string" ? new URL(url) : url;
  const rest = `${u.pathname}${u.search}`.replace(/[^A-Za-z0-9]/g, "");
  return { host: u.hostname.slice(0, 255), tail: rest.slice(-4) };
}

// ---------------------------------------------------------------------------
// The fetcher
// ---------------------------------------------------------------------------

export type ResolvedAddress = { address: string; family: 4 | 6 };
export type Resolver = (host: string) => Promise<ResolvedAddress[]>;
export type RawResponse = { status: number; headers: Record<string, string | undefined>; body: AsyncIterable<Uint8Array>; close: () => void };
export type Requester = (req: { url: URL; address: string; family: 4 | 6; headers: Record<string, string>; signal: AbortSignal }) => Promise<RawResponse>;

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

class Aborted extends Error {}

function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Aborted());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Aborted());
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export function makeCalendarFetcher(deps: { resolve: Resolver; request: Requester; timeoutMs?: number; maxBytes?: number }): CalendarFetcher {
  const maxBytes = deps.maxBytes ?? CALENDAR_MAX_BYTES;
  return async (rawUrl) => {
    let requests = 0;
    const fail = (reason: FetchFailure, status?: number): CalendarFetchResult => ({ ok: false, reason, requests, ...(status ? { status } : {}) });
    const first = checkCalendarUrl(rawUrl);
    if (!first.ok) return fail("bad_url");
    let url = first.url;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), deps.timeoutMs ?? CALENDAR_FETCH_TIMEOUT_MS);
    try {
      for (let hop = 0; ; hop++) {
        let addrs: ResolvedAddress[];
        try {
          addrs = await abortable(deps.resolve(url.hostname), ctl.signal);
        } catch (e) {
          return fail(e instanceof Aborted ? "timeout" : "dns");
        }
        if (!addrs.length) return fail("dns");
        // Every address the name resolves to must be public, not just the one we would use.
        if (addrs.some((a) => addressClass(a.address) !== null)) return fail("blocked_address");
        const target = addrs[0];
        requests++;
        let res: RawResponse;
        try {
          res = await abortable(
            deps.request({
              url,
              address: target.address,
              family: target.family,
              headers: { "user-agent": CALENDAR_USER_AGENT, accept: "text/calendar, text/plain;q=0.8", "accept-encoding": "identity" },
              signal: ctl.signal,
            }),
            ctl.signal,
          );
        } catch (e) {
          return fail(e instanceof Aborted || ctl.signal.aborted ? "timeout" : "unreachable");
        }
        if (REDIRECTS.has(res.status)) {
          res.close();
          if (hop >= CALENDAR_MAX_REDIRECTS) return fail("too_many_redirects");
          const location = res.headers.location;
          if (!location) return fail("bad_redirect");
          let next: URL;
          try {
            next = new URL(location, url);
          } catch {
            return fail("bad_redirect");
          }
          // The same rules as a pasted link, minus webcal (a redirect must already be https).
          const checked = checkCalendarUrl(next.href, { allowWebcal: false });
          if (!checked.ok) return fail("bad_redirect");
          url = checked.url;
          continue;
        }
        if (res.status !== 200) {
          res.close();
          return fail("http_status", res.status);
        }
        const type = (res.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
        if (type !== "text/calendar" && type !== "text/plain") {
          res.close();
          return fail("not_calendar");
        }
        const declared = Number(res.headers["content-length"]);
        if (Number.isFinite(declared) && declared > maxBytes) {
          res.close();
          return fail("too_large");
        }
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          for await (const chunk of res.body) {
            if (ctl.signal.aborted) throw new Aborted();
            size += chunk.byteLength;
            if (size > maxBytes) {
              res.close();
              return fail("too_large");
            }
            chunks.push(chunk);
          }
        } catch (e) {
          res.close();
          return fail(e instanceof Aborted || ctl.signal.aborted ? "timeout" : "unreachable");
        }
        if (ctl.signal.aborted) return fail("timeout");
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
        } catch {
          return fail("not_text");
        }
        return { ok: true, text, requests };
      }
    } finally {
      clearTimeout(timer);
      ctl.abort();
    }
  };
}

/** Plain words for the family and the audit log. Never contains the address. */
export function fetchFailureMessage(r: { reason: FetchFailure; status?: number }): string {
  switch (r.reason) {
    case "bad_url":
      return "That address cannot be used. Paste the calendar's https or webcal link.";
    case "blocked_address":
      return "That address points to a private or internal network, so it was not opened.";
    case "dns":
      return "The calendar's address could not be found. Check the link.";
    case "unreachable":
      return "The calendar could not be reached.";
    case "timeout":
      return "The calendar took longer than 10 seconds to answer.";
    case "too_many_redirects":
      return "The calendar sent us through too many redirects.";
    case "bad_redirect":
      return "The calendar redirected to an address that cannot be used.";
    case "http_status":
      if (r.status === 401 || r.status === 403) return "The calendar refused access. The link may have been reset. Copy it again from the calendar's sharing settings.";
      if (r.status === 404 || r.status === 410) return "No calendar was found at that address. The link may have been removed or reset.";
      if (r.status === 429) return "The calendar asked us to slow down. It will be tried again later.";
      if (r.status && r.status >= 500) return "The calendar's server had a problem. It will be tried again later.";
      return "The calendar answered with an error.";
    case "not_calendar":
      return "That address did not return a calendar. Use the link named iCal, ICS or Subscribe.";
    case "too_large":
      return "That calendar is larger than 256 KB. Share a calendar with fewer events.";
    case "not_text":
      return "That calendar could not be read as text.";
  }
}

// ---------------------------------------------------------------------------
// Real network (never used in tests or seeds)
// ---------------------------------------------------------------------------

const systemResolve: Resolver = async (host) => {
  const all = await dnsLookup(host, { all: true, verbatim: true });
  return all.filter((a) => a.family === 4 || a.family === 6).map((a) => ({ address: a.address, family: a.family as 4 | 6 }));
};

/**
 * One https GET to an address that was already checked. `lookup` is replaced so the socket goes
 * to that exact address whatever DNS says now; `servername` and the Host header stay the host
 * name, so the certificate is still verified against it. No agent: no pooled sockets, no cookies.
 */
const httpsRequest: Requester = ({ url, address, family, headers, signal }) =>
  new Promise<RawResponse>((resolve, reject) => {
    const req = https.request(
      {
        protocol: "https:",
        hostname: url.hostname,
        servername: url.hostname,
        port: 443,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers,
        agent: false,
        signal,
        lookup: (_host, options, cb) => {
          const done = cb as (err: Error | null, address: string | { address: string; family: number }[], family?: number) => void;
          if (typeof options === "object" && options?.all) done(null, [{ address, family }]);
          else done(null, address, family);
        },
      },
      (res) => {
        const flat: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(res.headers)) flat[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
        resolve({ status: res.statusCode ?? 0, headers: flat, body: res, close: () => res.destroy() });
      },
    );
    req.on("error", reject);
    req.end();
  });

export const networkCalendarFetcher: CalendarFetcher = makeCalendarFetcher({ resolve: systemResolve, request: httpsRequest });
