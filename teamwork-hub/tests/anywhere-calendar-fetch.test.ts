import { describe, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { TokenDecryptError } from "@/lib/calendar/crypto";
import { defaultCalendarFetcher, demoCalendarFetcher, demoCalendarText, isDemoCalendarUrl } from "@/lib/anywhere/calendar-demo-feed";
import {
  CALENDAR_MAX_BYTES,
  CALENDAR_MAX_REDIRECTS,
  CALENDAR_USER_AGENT,
  addressClass,
  checkCalendarUrl,
  fetchFailureMessage,
  makeCalendarFetcher,
  maskCalendarUrl,
  type FetchFailure,
  type RawResponse,
  type Requester,
  type ResolvedAddress,
  type Resolver,
} from "@/lib/anywhere/calendar-fetch";
import { calendarLinkKey, decryptLinkUrl, encryptLinkUrl, kindForContent, linkBackoffMinutes } from "@/lib/anywhere/calendar-links";
import { ICS_MAX_BYTES, parseIcs } from "@/lib/anywhere/ics";

/**
 * The outbound calendar fetcher, with a fake resolver and a fake requester. Nothing in this file
 * opens a socket: every address below is either refused before a request or answered by the fake.
 */
const PUBLIC = "93.184.216.34";
const ICS = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:one", "SUMMARY:Practice", "DTSTART:20260310T160000", "DTEND:20260310T173000", "END:VEVENT", "END:VCALENDAR"].join("\r\n");

type Reply = { status?: number; headers?: Record<string, string | undefined>; body?: string | Uint8Array[]; delayMs?: number };
type Seen = { url: string; address: string; family: number; headers: Record<string, string> };

function body(chunks: Uint8Array[]): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c;
    },
  };
}

/** A fake network: `dns` maps a host to addresses, `replies` are served in order. */
function fake(dns: Record<string, string[] | Error>, replies: (Reply | Error)[], opts: { timeoutMs?: number; maxBytes?: number; resolveDelayMs?: number } = {}) {
  const seen: Seen[] = [];
  const lookups: string[] = [];
  let closed = 0;
  const resolve: Resolver = async (host) => {
    lookups.push(host);
    if (opts.resolveDelayMs) await new Promise((r) => setTimeout(r, opts.resolveDelayMs));
    const a = dns[host];
    if (!a) return [];
    if (a instanceof Error) throw a;
    return a.map((address): ResolvedAddress => ({ address, family: address.includes(":") ? 6 : 4 }));
  };
  const request: Requester = async ({ url, address, family, headers }) => {
    seen.push({ url: url.href, address, family, headers });
    const r = replies.shift();
    if (!r) throw new Error("no reply left");
    if (r instanceof Error) throw r;
    if (r.delayMs) await new Promise((res) => setTimeout(res, r.delayMs));
    const chunks = typeof r.body === "string" || r.body === undefined ? [new TextEncoder().encode(r.body ?? ICS)] : r.body;
    const res: RawResponse = { status: r.status ?? 200, headers: { "content-type": "text/calendar; charset=utf-8", ...r.headers }, body: body(chunks), close: () => void closed++ };
    return res;
  };
  const fetcher = makeCalendarFetcher({ resolve, request, timeoutMs: opts.timeoutMs, maxBytes: opts.maxBytes });
  return { fetcher, seen, lookups, closedCount: () => closed };
}

const reason = (r: Awaited<ReturnType<ReturnType<typeof makeCalendarFetcher>>>): FetchFailure | "ok" => (r.ok ? "ok" : r.reason);

describe("checkCalendarUrl: what may be fetched at all", () => {
  it("accepts https and reads webcal as https", () => {
    const a = checkCalendarUrl("  https://calendar.example/team/basic.ics?key=abc  ");
    expect(a.ok && a.url.href).toBe("https://calendar.example/team/basic.ics?key=abc");
    const b = checkCalendarUrl("webcal://Calendar.Example/team/basic.ics");
    expect(b.ok && b.url.href).toBe("https://calendar.example/team/basic.ics");
    const c = checkCalendarUrl("WEBCALS://calendar.example/x.ics#fragment");
    expect(c.ok && c.url.href).toBe("https://calendar.example/x.ics");
    expect(checkCalendarUrl("https://calendar.example:443/x.ics").ok).toBe(true);
    // A trailing dot is the same host.
    const d = checkCalendarUrl("https://calendar.example./x.ics");
    expect(d.ok && d.url.hostname).toBe("calendar.example");
  });

  it.each([
    ["nothing", ""],
    ["plain http", "http://calendar.example/x.ics"],
    ["a file path", "file:///etc/passwd"],
    ["ftp", "ftp://calendar.example/x.ics"],
    ["a script address", "javascript:alert(1)"],
    ["a data address", "data:text/calendar,BEGIN:VCALENDAR"],
    ["not an address", "my team calendar"],
    ["a user name and password", "https://user:secret@calendar.example/x.ics"],
    ["a user name only", "https://user@calendar.example/x.ics"],
    ["another port", "https://calendar.example:8443/x.ics"],
    ["an IPv4 address", "https://93.184.216.34/x.ics"],
    ["a private IPv4 address", "https://10.0.0.5/x.ics"],
    ["the metadata address", "https://169.254.169.254/latest/meta-data"],
    ["an IPv6 address", "https://[2606:2800:220:1::1]/x.ics"],
    ["IPv6 loopback", "https://[::1]/x.ics"],
    ["a decimal number address", "https://2130706433/x.ics"],
    ["a hex number address", "https://0x7f000001/x.ics"],
    ["a short number address", "https://127.1/x.ics"],
    ["localhost", "https://localhost/x.ics"],
    ["a single-label name", "https://intranet/x.ics"],
    ["a .localhost name", "https://calendar.localhost/x.ics"],
    ["a .local name", "https://printer.local/x.ics"],
    ["a .internal name", "https://metadata.google.internal/x.ics"],
    ["a .lan name", "https://nas.lan/x.ics"],
    ["a .home.arpa name", "https://router.home.arpa/x.ics"],
    ["a name ending in digits", "https://calendar.example.123/x.ics"],
    ["a space inside", "https://calendar.example/a b.ics"],
    ["a line break inside", "https://calendar.example/a\r\nHost: evil.example"],
    ["an underscore host", "https://bad_host.example/x.ics"],
  ])("refuses %s", (_name, url) => {
    const r = checkCalendarUrl(url);
    expect(r.ok).toBe(false);
    // The message is plain words and never repeats the address.
    if (!r.ok && url.length > 12) expect(r.message).not.toContain(url.slice(8));
  });

  it("refuses an address longer than 2,000 characters, and webcal as a redirect target", () => {
    expect(checkCalendarUrl(`https://calendar.example/${"a".repeat(2_000)}`).ok).toBe(false);
    expect(checkCalendarUrl("webcal://calendar.example/x.ics", { allowWebcal: false }).ok).toBe(false);
  });
});

describe("addressClass: every address class that must never be connected to", () => {
  it.each([
    ["0.0.0.0", "unspecified"],
    ["0.1.2.3", "unspecified"],
    ["127.0.0.1", "loopback"],
    ["127.255.255.254", "loopback"],
    ["10.0.0.1", "private"],
    ["10.255.255.255", "private"],
    ["172.16.0.1", "private"],
    ["172.31.255.255", "private"],
    ["192.168.1.1", "private"],
    ["100.64.0.1", "cgnat"],
    ["100.127.255.255", "cgnat"],
    ["169.254.1.1", "link_local"],
    ["169.254.169.254", "metadata"],
    ["192.0.0.8", "reserved"],
    ["192.0.2.10", "documentation"],
    ["198.51.100.7", "documentation"],
    ["203.0.113.9", "documentation"],
    ["192.88.99.1", "reserved"],
    ["198.18.0.1", "benchmark"],
    ["198.19.255.255", "benchmark"],
    ["224.0.0.1", "multicast"],
    ["239.255.255.250", "multicast"],
    ["240.0.0.1", "reserved"],
    ["255.255.255.255", "broadcast"],
    ["::", "unspecified"],
    ["::1", "loopback"],
    ["fd00:ec2::254", "metadata"],
    ["fc00::1", "private"],
    ["fdab:cdef:1234::1", "private"],
    ["fe80::1", "link_local"],
    ["febf::1", "link_local"],
    ["fec0::1", "site_local"],
    ["ff02::1", "multicast"],
    ["ff0e::fb", "multicast"],
    ["2001:db8::1", "documentation"],
    ["3fff:0abc::1", "documentation"],
    ["100::1", "discard"],
    ["2001::1", "teredo"],
    ["2001:10::1", "reserved"],
    ["4000::1", "reserved"],
    // IPv4 inside IPv6: judged by the IPv4 address, and refused even when that one is public.
    ["::ffff:127.0.0.1", "loopback"],
    ["::ffff:10.0.0.1", "private"],
    ["::ffff:169.254.169.254", "metadata"],
    ["::ffff:7f00:1", "loopback"],
    ["::ffff:93.184.216.34", "ipv4_mapped"],
    ["::127.0.0.1", "loopback"],
    ["64:ff9b::7f00:1", "loopback"],
    ["64:ff9b::a00:1", "private"],
    ["64:ff9b::5db8:d822", "nat64"],
    ["64:ff9b:1::1", "nat64"],
    ["2002:7f00:1::1", "loopback"],
    ["2002:c0a8:101::1", "private"],
    ["2002:5db8:d822::1", "six_to_four"],
    // Not an address at all.
    ["fe80::1%eth0", "invalid"],
    ["999.1.1.1", "invalid"],
    ["calendar.example", "invalid"],
    ["", "invalid"],
    ["1:2:3:4:5:6:7:8:9", "invalid"],
    ["::1::2", "invalid"],
  ])("%s is %s", (ip, cls) => {
    expect(addressClass(ip)).toBe(cls);
  });

  it.each(["93.184.216.34", "8.8.8.8", "1.1.1.1", "172.15.0.1", "172.32.0.1", "100.63.255.255", "100.128.0.1", "169.253.0.1", "2606:2800:220:1:248:1893:25c8:1946", "2a00:1450:4001:81b::200e"])("%s is an ordinary public address", (ip) => {
    expect(addressClass(ip)).toBeNull();
  });
});

describe("fetcher: resolve, validate, connect to what was validated", () => {
  it("fetches a calendar, connecting to the address it checked, with plain headers and nothing else", async () => {
    const f = fake({ "calendar.example": [PUBLIC] }, [{}]);
    const r = await f.fetcher("webcal://calendar.example/team/basic.ics?key=abc");
    expect(r).toEqual({ ok: true, text: ICS, requests: 1 });
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0].url).toBe("https://calendar.example/team/basic.ics?key=abc");
    expect(f.seen[0].address).toBe(PUBLIC);
    expect(f.seen[0].headers).toEqual({ "user-agent": CALENDAR_USER_AGENT, accept: "text/calendar, text/plain;q=0.8", "accept-encoding": "identity" });
    // No cookie, no credentials, no referrer.
    expect(Object.keys(f.seen[0].headers).some((h) => /cookie|authorization|referer/i.test(h))).toBe(false);
    expect(CALENDAR_USER_AGENT).toMatch(/TeamworkHub/);
  });

  it("an address that fails the URL rules is never resolved or requested", async () => {
    for (const url of ["http://calendar.example/x.ics", "https://10.0.0.1/x.ics", "https://localhost/x.ics", "https://user:pw@calendar.example/x.ics"]) {
      const f = fake({ "calendar.example": [PUBLIC] }, [{}]);
      expect(reason(await f.fetcher(url))).toBe("bad_url");
      expect(f.lookups).toEqual([]);
      expect(f.seen).toEqual([]);
    }
  });

  it.each([
    ["loopback", "127.0.0.1"],
    ["private 10/8", "10.1.2.3"],
    ["private 172.16/12", "172.20.0.1"],
    ["private 192.168/16", "192.168.0.10"],
    ["link-local", "169.254.10.10"],
    ["cloud metadata", "169.254.169.254"],
    ["carrier-grade NAT", "100.64.1.1"],
    ["multicast", "224.0.0.251"],
    ["unspecified", "0.0.0.0"],
    ["broadcast", "255.255.255.255"],
    ["IPv6 loopback", "::1"],
    ["IPv6 unique local", "fd12:3456::1"],
    ["IPv6 link-local", "fe80::1"],
    ["IPv6 multicast", "ff02::1"],
    ["IPv6 metadata", "fd00:ec2::254"],
    ["IPv4-mapped loopback", "::ffff:127.0.0.1"],
    ["IPv4-mapped private", "::ffff:192.168.1.1"],
    ["NAT64 to a private address", "64:ff9b::a00:1"],
    ["6to4 to loopback", "2002:7f00:1::1"],
  ])("a public-looking name that resolves to %s is refused before any request", async (_name, address) => {
    const f = fake({ "calendar.example": [address] }, [{}]);
    expect(reason(await f.fetcher("https://calendar.example/x.ics"))).toBe("blocked_address");
    expect(f.seen).toEqual([]);
  });

  it("is refused when ANY of the name's addresses is not public, even if the first one is", async () => {
    const f = fake({ "calendar.example": [PUBLIC, "10.0.0.5"] }, [{}]);
    expect(reason(await f.fetcher("https://calendar.example/x.ics"))).toBe("blocked_address");
    expect(f.seen).toEqual([]);
    const g = fake({ "calendar.example": ["2606:2800:220:1::1", "::1"] }, [{}]);
    expect(reason(await g.fetcher("https://calendar.example/x.ics"))).toBe("blocked_address");
  });

  it("DNS rebinding: the request goes to the address that was checked, and the name is resolved once per hop", async () => {
    let call = 0;
    const seen: Seen[] = [];
    const resolve: Resolver = async () => (++call === 1 ? [{ address: PUBLIC, family: 4 }] : [{ address: "127.0.0.1", family: 4 }]);
    const request: Requester = async ({ url, address, family, headers }) => {
      seen.push({ url: url.href, address, family, headers });
      return { status: 200, headers: { "content-type": "text/calendar" }, body: body([new TextEncoder().encode(ICS)]), close: () => {} };
    };
    const r = await makeCalendarFetcher({ resolve, request })("https://calendar.example/x.ics");
    expect(r.ok).toBe(true);
    // Resolved exactly once, and the requester was handed that answer: it has no second lookup to be fooled by.
    expect(call).toBe(1);
    expect(seen.map((s) => s.address)).toEqual([PUBLIC]);
  });

  it("a name that does not resolve, or a resolver error, is a plain failure", async () => {
    expect(reason(await fake({}, [{}]).fetcher("https://calendar.example/x.ics"))).toBe("dns");
    expect(reason(await fake({ "calendar.example": new Error("ENOTFOUND") }, [{}]).fetcher("https://calendar.example/x.ics"))).toBe("dns");
    expect(reason(await fake({ "calendar.example": [PUBLIC] }, [new Error("ECONNREFUSED")]).fetcher("https://calendar.example/x.ics"))).toBe("unreachable");
  });
});

describe("fetcher: redirects", () => {
  const dns = { "calendar.example": [PUBLIC], "cdn.example": ["93.184.216.40"], "inside.example": ["10.0.0.9"] };

  it("follows a redirect by hand, validating and resolving the new host again", async () => {
    const f = fake(dns, [{ status: 302, headers: { location: "https://cdn.example/feeds/a.ics" } }, {}]);
    const r = await f.fetcher("https://calendar.example/x.ics");
    expect(r).toEqual({ ok: true, text: ICS, requests: 2 });
    expect(f.lookups).toEqual(["calendar.example", "cdn.example"]);
    expect(f.seen.map((s) => [s.url, s.address])).toEqual([
      ["https://calendar.example/x.ics", PUBLIC],
      ["https://cdn.example/feeds/a.ics", "93.184.216.40"],
    ]);
    // The first response was closed without being read.
    expect(f.closedCount()).toBe(1);
  });

  it("resolves a relative redirect against the current address", async () => {
    const f = fake(dns, [{ status: 301, headers: { location: "/moved/b.ics" } }, {}]);
    expect((await f.fetcher("https://calendar.example/a/x.ics")).ok).toBe(true);
    expect(f.seen[1].url).toBe("https://calendar.example/moved/b.ics");
  });

  it.each([
    ["plain http", "http://cdn.example/a.ics"],
    ["a number address", "https://127.0.0.1/a.ics"],
    ["the metadata address", "https://169.254.169.254/latest"],
    ["localhost", "https://localhost/a.ics"],
    ["an internal name", "https://db.internal/a.ics"],
    ["credentials in the address", "https://u:p@cdn.example/a.ics"],
    ["another port", "https://cdn.example:8080/a.ics"],
    ["webcal", "webcal://cdn.example/a.ics"],
    ["a file address", "file:///etc/passwd"],
  ])("refuses a redirect to %s without making the next request", async (_name, location) => {
    const f = fake(dns, [{ status: 302, headers: { location } }, {}]);
    expect(reason(await f.fetcher("https://calendar.example/x.ics"))).toBe("bad_redirect");
    expect(f.seen).toHaveLength(1);
  });

  it("refuses a redirect to a public-looking name that resolves to a private address", async () => {
    const f = fake(dns, [{ status: 307, headers: { location: "https://inside.example/a.ics" } }, {}]);
    const r = await f.fetcher("https://calendar.example/x.ics");
    expect(reason(r)).toBe("blocked_address");
    expect(f.seen).toHaveLength(1);
    expect(f.lookups).toEqual(["calendar.example", "inside.example"]);
  });

  it("a redirect with no Location is refused", async () => {
    expect(reason(await fake(dns, [{ status: 302, headers: {} }]).fetcher("https://calendar.example/x.ics"))).toBe("bad_redirect");
  });

  it(`follows at most ${CALENDAR_MAX_REDIRECTS} redirects`, async () => {
    const hop = { status: 302, headers: { location: "https://cdn.example/next.ics" } };
    const three = fake(dns, [hop, hop, hop, {}]);
    expect(await three.fetcher("https://calendar.example/x.ics")).toEqual({ ok: true, text: ICS, requests: 4 });
    const four = fake(dns, [hop, hop, hop, hop, {}]);
    const r = await four.fetcher("https://calendar.example/x.ics");
    expect(reason(r)).toBe("too_many_redirects");
    expect(four.seen).toHaveLength(4);
    expect(r.requests).toBe(4);
  });
});

describe("fetcher: status, type, size and time limits", () => {
  const dns = { "calendar.example": [PUBLIC] };
  const get = (reply: Reply | Error, opts?: Parameters<typeof fake>[2]) => fake(dns, [reply], opts).fetcher("https://calendar.example/x.ics");

  it("anything but 200 is a failure that carries the status", async () => {
    for (const status of [204, 304, 401, 403, 404, 410, 429, 500, 503]) {
      const r = await get({ status });
      expect(r).toEqual({ ok: false, reason: "http_status", requests: 1, status });
    }
  });

  it("accepts only calendar or plain text", async () => {
    expect((await get({ headers: { "content-type": "text/calendar" } })).ok).toBe(true);
    expect((await get({ headers: { "content-type": "TEXT/PLAIN; charset=UTF-8" } })).ok).toBe(true);
    for (const type of ["text/html", "application/json", "application/octet-stream", "application/ics", "image/png", "text/calendarx", undefined]) {
      expect(reason(await get({ headers: { "content-type": type } }))).toBe("not_calendar");
    }
  });

  it("stops at 256 KB: by the declared length, and by counting when the length lies or is missing", async () => {
    expect(CALENDAR_MAX_BYTES).toBe(ICS_MAX_BYTES);
    expect(CALENDAR_MAX_BYTES).toBe(256 * 1024);
    expect(reason(await get({ headers: { "content-length": String(CALENDAR_MAX_BYTES + 1) } }))).toBe("too_large");
    // Exactly at the limit is fine.
    const atLimit = `${ICS}\r\n${" ".repeat(CALENDAR_MAX_BYTES - ICS.length - 2)}`;
    expect(Buffer.byteLength(atLimit)).toBe(CALENDAR_MAX_BYTES);
    expect((await get({ body: atLimit })).ok).toBe(true);
    // No length header, endless body: reading stops as soon as the limit is passed.
    let served = 0;
    const endless: Uint8Array[] = [];
    for (let i = 0; i < 40; i++) endless.push(new Uint8Array(16 * 1024));
    const f = fake(dns, [{ body: endless }]);
    const counting: Requester = async () => ({
      status: 200,
      headers: { "content-type": "text/calendar", "content-length": "10" },
      body: {
        async *[Symbol.asyncIterator]() {
          for (const c of endless) {
            served++;
            yield c;
          }
        },
      },
      close: () => {},
    });
    const r = await makeCalendarFetcher({ resolve: async () => [{ address: PUBLIC, family: 4 }], request: counting })("https://calendar.example/x.ics");
    expect(reason(r)).toBe("too_large");
    // 16 chunks are 256 KB; the 17th crosses the limit and nothing after it is read.
    expect(served).toBe(17);
    expect(reason(await f.fetcher("https://calendar.example/x.ics"))).toBe("too_large");
  });

  it("a body that is not UTF-8 text is refused", async () => {
    expect(reason(await get({ body: [new Uint8Array([0xff, 0xfe, 0xfd, 0x00, 0xc3, 0x28])] }))).toBe("not_text");
  });

  it("times out: a slow server, a slow resolver and a slow body all end as a timeout", async () => {
    expect(reason(await get({ delayMs: 200 }, { timeoutMs: 30 }))).toBe("timeout");
    expect(reason(await fake(dns, [{}], { timeoutMs: 30, resolveDelayMs: 200 }).fetcher("https://calendar.example/x.ics"))).toBe("timeout");
    const slowBody: Requester = async () => ({
      status: 200,
      headers: { "content-type": "text/calendar" },
      body: {
        async *[Symbol.asyncIterator]() {
          yield new TextEncoder().encode("BEGIN:VCALENDAR\r\n");
          await new Promise((r) => setTimeout(r, 200));
          yield new TextEncoder().encode("END:VCALENDAR\r\n");
        },
      },
      close: () => {},
    });
    const r = await makeCalendarFetcher({ resolve: async () => [{ address: PUBLIC, family: 4 }], request: slowBody, timeoutMs: 30 })("https://calendar.example/x.ics");
    expect(reason(r)).toBe("timeout");
  });

  it("every failure has plain words that never contain an address", () => {
    const reasons: FetchFailure[] = ["bad_url", "blocked_address", "dns", "unreachable", "timeout", "too_many_redirects", "bad_redirect", "http_status", "not_calendar", "too_large", "not_text"];
    for (const r of reasons) {
      for (const status of [undefined, 401, 404, 429, 503, 418]) {
        const m = fetchFailureMessage({ reason: r, status });
        expect(m.length).toBeGreaterThan(10);
        expect(m).not.toMatch(/:\/\/|\.example|\.ics/);
        expect(m).not.toContain("—");
      }
    }
  });
});

describe("nothing inside the file is followed", () => {
  it("addresses inside a calendar are only text: one request is made and the parser returns plain events", async () => {
    const text = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "X-WR-CALNAME;VALUE=URI:https://169.254.169.254/latest/meta-data",
      "BEGIN:VEVENT",
      "UID:evil",
      "SUMMARY:Practice",
      "URL:http://127.0.0.1:8080/admin",
      "ATTACH:https://10.0.0.1/file",
      "LOCATION:https://inside.example/secret",
      "DESCRIPTION:see webcal://localhost/next.ics",
      "DTSTART:20260310T160000",
      "DTEND:20260310T173000",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const f = fake({ "calendar.example": [PUBLIC] }, [{ body: text }]);
    const r = await f.fetcher("https://calendar.example/x.ics");
    expect(r.ok).toBe(true);
    expect(f.seen).toHaveLength(1);
    expect(f.lookups).toEqual(["calendar.example"]);
    const parsed = parseIcs(text, { tz: "America/Indiana/Indianapolis", seasonStart: "2026-03-01", seasonEnd: "2026-03-31" });
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0]).toMatchObject({ uid: "evil", title: "Practice", startsOn: "2026-03-10" });
    expect(f.seen).toHaveLength(1);
  });
});

describe("the address is a secret: masking and encryption at rest", () => {
  const url = "https://calendar.example/team/sample-7b/basic.ics?key=tok-SECRET-9f3a";

  it("shows only the host and the last four characters", () => {
    expect(maskCalendarUrl(url)).toEqual({ host: "calendar.example", tail: "9f3a" });
    expect(maskCalendarUrl("https://calendar.example/")).toEqual({ host: "calendar.example", tail: "" });
    // Punctuation is not part of the tail, so a trailing "=" or "/" never shows.
    expect(maskCalendarUrl("https://calendar.example/a/b-c/d_e.ics?x=1&y==")).toEqual({ host: "calendar.example", tail: "sx1y" });
    const shown = JSON.stringify(maskCalendarUrl(url));
    expect(shown).not.toContain("SECRET");
    expect(shown).not.toContain("sample-7b");
  });

  it("round-trips through AES-GCM, bound to the link it belongs to", () => {
    const raw = randomBytes(32).toString("base64");
    const key = calendarLinkKey(raw)!;
    expect(key).toHaveLength(32);
    const id = randomUUID();
    const enc = encryptLinkUrl(url, key, id);
    expect(enc.startsWith("v1.")).toBe(true);
    expect(enc).not.toContain("SECRET");
    expect(enc).not.toContain("calendar.example");
    expect(decryptLinkUrl(enc, key, id)).toBe(url);
    // A fresh nonce every time.
    expect(encryptLinkUrl(url, key, id)).not.toBe(enc);
    // Copied to another link, changed by one character, or read with another key: all fail.
    expect(() => decryptLinkUrl(enc, key, randomUUID())).toThrow(TokenDecryptError);
    const parts = enc.split(".");
    parts[2] = parts[2].slice(0, -2) + (parts[2].endsWith("AA") ? "BB" : "AA");
    expect(() => decryptLinkUrl(parts.join("."), key, id)).toThrow(TokenDecryptError);
    expect(() => decryptLinkUrl(enc, calendarLinkKey(randomBytes(32).toString("base64"))!, id)).toThrow(TokenDecryptError);
  });

  it("uses its own derived key, and reports 'not configured' for a missing or malformed secret", async () => {
    const raw = randomBytes(32).toString("base64");
    const { deriveTokenKey } = await import("@/lib/calendar/crypto");
    // Same secret, different purpose label: a Google Calendar token key cannot read a link address.
    expect(calendarLinkKey(raw)!.equals(deriveTokenKey(raw))).toBe(false);
    expect(calendarLinkKey(null)).toBeNull();
    expect(calendarLinkKey("")).toBeNull();
    expect(calendarLinkKey("not base64 !!")).toBeNull();
    expect(calendarLinkKey(randomBytes(16).toString("base64"))).toBeNull();
  });
});

describe("small pure rules", () => {
  it("backoff doubles from 6 hours and is capped at 7 days", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map(linkBackoffMinutes)).toEqual([360, 720, 1440, 2880, 5760, 10080, 10080, 10080]);
    expect(linkBackoffMinutes(0)).toBe(360);
  });

  it("what a calendar holds decides the kind of its events", () => {
    expect(kindForContent("private_training")("Game vs Sample Opponent")).toBe("private_training");
    expect(kindForContent("school_workout")(null)).toBe("school_workout");
    const team = kindForContent("team");
    expect(team("Team practice")).toBe("practice");
    expect(team("Game vs Sample Opponent")).toBe("game");
    expect(team("Sample Invitational Tournament")).toBe("tournament");
    // A team schedule never produces the two new kinds from a title.
    expect(team("Weight room")).toBe("practice");
    expect(team("Private lesson")).toBe("practice");
    const mixed = kindForContent("mixed");
    expect(mixed("Private lesson with a skills coach")).toBe("private_training");
    expect(mixed("Before-school weights")).toBe("school_workout");
    expect(mixed("Game vs Sample Opponent")).toBe("game");
    expect(mixed("Team practice")).toBe("practice");
  });
});

describe("sample calendars and the default fetcher", () => {
  it("under vitest the default fetcher refuses to run, so a test can never reach the network by accident", async () => {
    await expect(defaultCalendarFetcher()("https://calendar.example/team/x.ics")).rejects.toThrow(/inject a calendar fetcher/);
  });

  it("the sample generator answers only .example hosts and is stable for a given day", async () => {
    expect(isDemoCalendarUrl("https://calendar.example/team/x.ics")).toBe(true);
    expect(isDemoCalendarUrl("https://calendar.example.com/team/x.ics")).toBe(false);
    const demo = demoCalendarFetcher({ today: "2026-03-04" });
    const a = await demo("https://calendar.example/team/x.ics");
    const b = await demo("https://calendar.example/team/x.ics");
    expect(a).toEqual(b);
    expect(a.ok && a.text).toBe(demoCalendarText("/team/x.ics", "2026-03-04"));
    expect(reason(await demo("https://real-calendar.test/team/x.ics"))).toBe("dns");
    expect(await demo("https://calendar.example/team/missing.ics")).toEqual({ ok: false, reason: "http_status", status: 404, requests: 1 });
    for (const path of ["/team/x.ics", "/school/conditioning.ics", "/private/lessons.ics"]) {
      const parsed = parseIcs(demoCalendarText(path, "2026-03-04"), { tz: "America/Indiana/Indianapolis", seasonStart: "2026-02-02", seasonEnd: "2026-08-31" });
      expect(parsed.events.length).toBeGreaterThan(0);
    }
  });
});
