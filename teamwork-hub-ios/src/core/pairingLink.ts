/**
 * The pairing link, the Hub address and the pairing code (contract, section 3).
 *
 * Parsing is done by hand rather than with `URL`, so that it behaves the same on the phone and
 * in the tests, and so that anything unusual in an address (a user name, a path that looks like
 * a host) is refused rather than interpreted.
 */

import appJson from '../../app.json';

/** The URL scheme the Hub's link uses. Comes from `app.json`, the one place it is configured. */
export const URL_SCHEME: string = appJson.expo.scheme;

// ---------------------------------------------------------------------------
// Pairing code
// ---------------------------------------------------------------------------

/** The Hub's code alphabet: no I, L, O, U, 0 or 1. */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
export const CODE_LENGTH = 8;

export type CodeResult =
  | { ok: true; code: string; display: string }
  | { ok: false; reason: 'empty' | 'wrong_length' | 'wrong_characters' };

/**
 * The Hub compares codes after upper-casing and dropping everything that is not a letter or a
 * digit, so `abcd efgh`, `ABCDEFGH` and `ABCD-EFGH` are one code. This does the same, checks the
 * result against the code format, and returns it as the Hub shows it (`ABCD-EFGH`).
 */
export function normalizeCode(typed: string): CodeResult {
  const code = typed.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code === '') return { ok: false, reason: 'empty' };
  if (code.length !== CODE_LENGTH) return { ok: false, reason: 'wrong_length' };
  for (const ch of code) {
    if (!CODE_ALPHABET.includes(ch)) return { ok: false, reason: 'wrong_characters' };
  }
  return { ok: true, code, display: `${code.slice(0, 4)}-${code.slice(4)}` };
}

// ---------------------------------------------------------------------------
// Hub address
// ---------------------------------------------------------------------------

export interface HubAddress {
  /** Scheme, host and port only, for example `https://hub.example`. What requests are sent to. */
  origin: string;
  /** What the person is shown before pairing: the host, with the port when it is unusual. */
  host: string;
}

export type HubAddressResult =
  | { ok: true; hub: HubAddress }
  | { ok: false; reason: 'empty' | 'not_https' | 'invalid' };

export interface HubAddressOptions {
  /** A debug build may pair with a Hub on the same machine over plain http. Never set in a release build. */
  allowInsecureLocalhost: boolean;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const HOST_NAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const HOST_IPV6 = /^\[[0-9a-f:]{2,39}\]$/;

/**
 * Read a Hub address the person typed or the link carried.
 *
 * Accepts `hub.example`, `https://hub.example`, `https://hub.example:8443/` and an address with
 * a path pasted from a browser (the path is dropped: the Hub's API lives at the origin).
 * Refuses anything that is not https, except `http://localhost` when the option allows it, and
 * anything with a user name, a password or characters a host cannot have.
 */
export function parseHubAddress(input: string, options: HubAddressOptions): HubAddressResult {
  const text = input.trim();
  if (text === '') return { ok: false, reason: 'empty' };
  if (/[\s\\]/.test(text)) return { ok: false, reason: 'invalid' };

  let scheme = 'https';
  let rest = text;
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(text);
  if (schemeMatch) {
    scheme = schemeMatch[1]!.toLowerCase();
    rest = text.slice(schemeMatch[0].length);
  } else if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(text)) {
    // "mailto:x", "javascript:x": a scheme without "//" is never a Hub address. ("host:8443" is.)
    return { ok: false, reason: 'invalid' };
  }
  if (scheme !== 'https' && scheme !== 'http') return { ok: false, reason: 'not_https' };

  // Authority ends at the first "/", "?" or "#". What follows is dropped.
  const authority = rest.split(/[/?#]/, 1)[0] ?? '';
  if (authority === '' || authority.includes('@')) return { ok: false, reason: 'invalid' };

  let hostname = authority.toLowerCase();
  let port: string | null = null;
  const portMatch = /^(.*):(\d{1,5})$/.exec(hostname);
  if (portMatch && !/^\[[^\]]*$/.test(portMatch[1]!)) {
    hostname = portMatch[1]!;
    port = portMatch[2]!;
  }
  if (!HOST_NAME.test(hostname) && !HOST_IPV6.test(hostname)) return { ok: false, reason: 'invalid' };
  if (port !== null && (Number(port) < 1 || Number(port) > 65535)) return { ok: false, reason: 'invalid' };

  if (scheme === 'http' && !(options.allowInsecureLocalhost && LOCAL_HOSTS.has(hostname))) {
    return { ok: false, reason: 'not_https' };
  }
  const defaultPort = scheme === 'https' ? '443' : '80';
  const shownPort = port !== null && String(Number(port)) !== defaultPort ? `:${Number(port)}` : '';
  const host = `${hostname}${shownPort}`;
  return { ok: true, hub: { origin: `${scheme}://${host}`, host } };
}

// ---------------------------------------------------------------------------
// The link
// ---------------------------------------------------------------------------

export type PairingLinkResult =
  | { ok: true; code: string; codeDisplay: string; hub: HubAddress }
  | { ok: false; reason: 'not_a_pairing_link' | 'missing_code' | 'missing_hub' | 'code_invalid' | 'hub_not_https' | 'hub_invalid' };

function decode(value: string): string | null {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return null;
  }
}

/**
 * Read `teamworkhub://pair?code=<code>&hub=<origin>`.
 *
 * Any other link (another scheme, another action) is "not a pairing link" and is ignored by the
 * app. A pairing link whose `hub` is not https is refused: the link decides where workouts go.
 */
export function parsePairingLink(link: string, options: HubAddressOptions): PairingLinkResult {
  const prefix = `${URL_SCHEME}://`;
  if (link.slice(0, prefix.length).toLowerCase() !== prefix) return { ok: false, reason: 'not_a_pairing_link' };
  const afterScheme = link.slice(prefix.length);
  const hashAt = afterScheme.indexOf('#');
  const withoutHash = hashAt === -1 ? afterScheme : afterScheme.slice(0, hashAt);
  const queryAt = withoutHash.indexOf('?');
  const action = (queryAt === -1 ? withoutHash : withoutHash.slice(0, queryAt)).replace(/\/+$/, '');
  if (action.toLowerCase() !== 'pair') return { ok: false, reason: 'not_a_pairing_link' };

  const params = new Map<string, string>();
  if (queryAt !== -1) {
    for (const part of withoutHash.slice(queryAt + 1).split('&')) {
      if (part === '') continue;
      const eq = part.indexOf('=');
      const key = decode(eq === -1 ? part : part.slice(0, eq));
      const value = decode(eq === -1 ? '' : part.slice(eq + 1));
      // The first value wins: a link that says two things is not trusted to mean the second.
      if (key !== null && value !== null && !params.has(key)) params.set(key, value);
    }
  }

  const rawCode = params.get('code');
  if (rawCode === undefined || rawCode.trim() === '') return { ok: false, reason: 'missing_code' };
  const rawHub = params.get('hub');
  if (rawHub === undefined || rawHub.trim() === '') return { ok: false, reason: 'missing_hub' };

  const hub = parseHubAddress(rawHub, options);
  if (!hub.ok) return { ok: false, reason: hub.reason === 'not_https' ? 'hub_not_https' : 'hub_invalid' };
  // In a link the address must name a scheme: "hub=hub.example" is not what the Hub writes.
  if (!/^https?:\/\//i.test(rawHub.trim())) return { ok: false, reason: 'hub_invalid' };

  const code = normalizeCode(rawCode);
  if (!code.ok) return { ok: false, reason: 'code_invalid' };
  return { ok: true, code: code.code, codeDisplay: code.display, hub: hub.hub };
}
