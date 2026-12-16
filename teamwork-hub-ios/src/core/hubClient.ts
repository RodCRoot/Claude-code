/**
 * The Hub's four device routes (docs/DEVICE-API.md in the Hub), and nothing else.
 *
 * This file never logs. A token, a pairing code and a request body pass through it and are
 * handed to `fetch`; they are not written anywhere, and no error it returns contains them.
 */

// ---------------------------------------------------------------------------
// What is sent and what comes back
// ---------------------------------------------------------------------------

/** One workout summary, exactly the fields in section 6 of the contract. */
export interface HubWorkout {
  externalId: string;
  activityType: string;
  /** ISO 8601, UTC, with `Z`. */
  startedAt: string;
  endedAt: string;
  /** Active time in whole seconds. */
  durationSeconds: number;
  /** A value the watch did not record is null. Never 0. */
  avgHeartRate: number | null;
  maxHeartRate: number | null;
  activeEnergyKcal: number | null;
  distanceMeters: number | null;
  sourceName: string | null;
}

export interface WorkoutsRequest {
  workouts?: HubWorkout[];
  deleted?: string[];
}

export interface PairAnswer {
  token: string;
  connectionId: string;
  athleteFirstName: string;
  organizationName: string;
  provider: string;
}

export interface MeAnswer {
  athleteFirstName: string;
  organizationName: string;
  provider: string;
  deviceLabel: string;
  syncEnabled: boolean;
  lastSyncAt: string | null;
  newestWorkoutEndedAt: string | null;
  newestWorkoutReceivedAt: string | null;
  serverTime: string;
}

export type ItemStatus = 'created' | 'updated' | 'unchanged' | 'rejected';
export type DeletedStatus = 'deleted' | 'not_found' | 'rejected';

export interface WorkoutsAnswer {
  results: { index: number; externalId: string | null; status: ItemStatus; error?: string }[];
  deleted: { index: number; externalId: string | null; status: DeletedStatus; error?: string }[];
  counts: { created: number; updated: number; unchanged: number; rejected: number; deleted: number };
  serverTime: string;
}

/** The whole-request error codes in section 9 of the contract. */
export const HUB_ERROR_CODES = [
  'invalid_json',
  'invalid_request',
  'invalid_code',
  'unauthorized',
  'not_enabled',
  'sync_paused',
  'too_many_devices',
  'body_too_large',
  'too_many_items',
  'rate_limited',
  'server_error',
] as const;
export type HubErrorCode = (typeof HUB_ERROR_CODES)[number];

export type HubFailure =
  /** No answer: no signal, a timeout, the Hub is down. Nothing is known about what the Hub did. */
  | { kind: 'network' }
  /** The Hub answered with one of its error codes. `retryAfterSeconds` is set when it sent `Retry-After`. */
  | { kind: 'refused'; code: HubErrorCode; status: number; retryAfterSeconds: number | null }
  /** An answer this app does not understand (not the Hub's JSON, or a success in the wrong shape). */
  | { kind: 'unexpected'; status: number; retryAfterSeconds: number | null };

export type HubResult<T> = { ok: true; value: T } | { ok: false; failure: HubFailure };

/** Where to send and what proves who is sending. Kept in the Keychain; see `credentials.ts`. */
export interface Connection {
  /** The Hub's origin, for example `https://hub.example`. */
  hub: string;
  token: string;
}

export interface HubClient {
  /** `POST /api/devices/pair`. No token: the code is the only proof. */
  pair(hub: string, body: { code: string; deviceLabel: string }): Promise<HubResult<PairAnswer>>;
  /** `GET /api/devices/me`. */
  me(connection: Connection): Promise<HubResult<MeAnswer>>;
  /** `POST /api/devices/workouts`. */
  postWorkouts(connection: Connection, body: WorkoutsRequest): Promise<HubResult<WorkoutsAnswer>>;
  /** `POST /api/devices/unpair`. No body. */
  unpair(connection: Connection): Promise<HubResult<{ ok: true }>>;
}

// ---------------------------------------------------------------------------
// The implementation over fetch
// ---------------------------------------------------------------------------

/** The parts of `fetch` this client uses, so a test or a script can supply its own. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>;

export interface HubClientOptions {
  fetch: FetchLike;
  /** Give up on a request after this long. A background wake has about 25 seconds in all. */
  timeoutMs?: number;
}

export const DEFAULT_TIMEOUT_MS = 10_000;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === 'string';
const isStringOrNull = (v: unknown): v is string | null => v === null || typeof v === 'string';
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

function parsePair(v: unknown): PairAnswer | null {
  if (!isObject(v)) return null;
  const { token, connectionId, athleteFirstName, organizationName, provider } = v;
  if (!isString(token) || token === '' || !isString(connectionId) || !isString(athleteFirstName) || !isString(organizationName) || !isString(provider)) return null;
  return { token, connectionId, athleteFirstName, organizationName, provider };
}

function parseMe(v: unknown): MeAnswer | null {
  if (!isObject(v)) return null;
  const { athleteFirstName, organizationName, provider, deviceLabel, syncEnabled, lastSyncAt, newestWorkoutEndedAt, newestWorkoutReceivedAt, serverTime } = v;
  if (!isString(athleteFirstName) || !isString(organizationName) || !isString(provider) || !isString(deviceLabel)) return null;
  if (typeof syncEnabled !== 'boolean' || !isString(serverTime) || Number.isNaN(Date.parse(serverTime))) return null;
  if (!isStringOrNull(lastSyncAt) || !isStringOrNull(newestWorkoutEndedAt) || !isStringOrNull(newestWorkoutReceivedAt)) return null;
  return { athleteFirstName, organizationName, provider, deviceLabel, syncEnabled, lastSyncAt, newestWorkoutEndedAt, newestWorkoutReceivedAt, serverTime };
}

const ITEM_STATUSES: readonly string[] = ['created', 'updated', 'unchanged', 'rejected'];
const DELETED_STATUSES: readonly string[] = ['deleted', 'not_found', 'rejected'];

function parseWorkouts(v: unknown): WorkoutsAnswer | null {
  if (!isObject(v)) return null;
  const { results, deleted, counts, serverTime } = v;
  if (!Array.isArray(results) || !Array.isArray(deleted) || !isObject(counts) || !isString(serverTime)) return null;
  const outResults: WorkoutsAnswer['results'] = [];
  for (const r of results) {
    if (!isObject(r) || !isCount(r.index) || !isStringOrNull(r.externalId) || !isString(r.status) || !ITEM_STATUSES.includes(r.status)) return null;
    outResults.push({ index: r.index, externalId: r.externalId, status: r.status as ItemStatus, ...(isString(r.error) ? { error: r.error } : {}) });
  }
  const outDeleted: WorkoutsAnswer['deleted'] = [];
  for (const d of deleted) {
    if (!isObject(d) || !isCount(d.index) || !isStringOrNull(d.externalId) || !isString(d.status) || !DELETED_STATUSES.includes(d.status)) return null;
    outDeleted.push({ index: d.index, externalId: d.externalId, status: d.status as DeletedStatus, ...(isString(d.error) ? { error: d.error } : {}) });
  }
  const { created, updated, unchanged, rejected, deleted: removed } = counts;
  if (!isCount(created) || !isCount(updated) || !isCount(unchanged) || !isCount(rejected) || !isCount(removed)) return null;
  return { results: outResults, deleted: outDeleted, counts: { created, updated, unchanged, rejected, deleted: removed }, serverTime };
}

function parseUnpair(v: unknown): { ok: true } | null {
  return isObject(v) && v.ok === true ? { ok: true } : null;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const HTTP_DATE = /^[A-Za-z]{3}, (\d{2}) ([A-Za-z]{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;

/**
 * `Retry-After` in seconds. The Hub sends whole seconds; the other form HTTP allows, a date
 * like `Tue, 15 Dec 2026 02:01:30 GMT`, is read too (by hand, so every JavaScript engine agrees).
 */
export function parseRetryAfter(value: string | null, now: Date): number | null {
  if (value === null) return null;
  const text = value.trim();
  if (/^\d{1,9}$/.test(text)) return Number(text);
  const date = HTTP_DATE.exec(text);
  if (!date) return null;
  const month = MONTHS.indexOf(date[2]!.toLowerCase());
  if (month === -1) return null;
  const at = Date.UTC(Number(date[3]), month, Number(date[1]), Number(date[4]), Number(date[5]), Number(date[6]));
  return Math.max(0, Math.ceil((at - now.getTime()) / 1000));
}

export function createHubClient(options: HubClientOptions): HubClient {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function call<T>(
    method: 'GET' | 'POST',
    hub: string,
    path: string,
    token: string | null,
    body: unknown | undefined,
    okStatus: number,
    parse: (v: unknown) => T | null,
  ): Promise<HubResult<T>> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (token !== null) headers.Authorization = `Bearer ${token}`;
    let payload: string | undefined;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let status: number;
    let text: string;
    let retryAfterHeader: string | null;
    try {
      const response = await options.fetch(`${hub}${path}`, { method, headers, body: payload, signal: controller.signal });
      status = response.status;
      retryAfterHeader = response.headers.get('Retry-After');
      text = await response.text();
    } catch {
      // Deliberately no detail: an error from the network layer can quote the request.
      return { ok: false, failure: { kind: 'network' } };
    } finally {
      clearTimeout(timer);
    }

    const retryAfterSeconds = parseRetryAfter(retryAfterHeader, new Date());
    let json: unknown;
    try {
      json = text === '' ? undefined : JSON.parse(text);
    } catch {
      json = undefined;
    }

    if (status === okStatus) {
      const value = parse(json);
      return value === null ? { ok: false, failure: { kind: 'unexpected', status, retryAfterSeconds } } : { ok: true, value };
    }
    // The contract: switch on the code, not on the status or on wording.
    const code = isObject(json) && isString(json.error) ? json.error : null;
    if (code !== null && (HUB_ERROR_CODES as readonly string[]).includes(code)) {
      return { ok: false, failure: { kind: 'refused', code: code as HubErrorCode, status, retryAfterSeconds } };
    }
    return { ok: false, failure: { kind: 'unexpected', status, retryAfterSeconds } };
  }

  return {
    pair: (hub, body) => call('POST', hub, '/api/devices/pair', null, body, 201, parsePair),
    me: (c) => call('GET', c.hub, '/api/devices/me', c.token, undefined, 200, parseMe),
    postWorkouts: (c, body) => call('POST', c.hub, '/api/devices/workouts', c.token, body, 200, parseWorkouts),
    unpair: (c) => call('POST', c.hub, '/api/devices/unpair', c.token, undefined, 200, parseUnpair),
  };
}
