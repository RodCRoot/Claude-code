# Device API: what the phone app sends to the Hub

This is the contract between a phone app and Teamwork Hub for watch and tracker workouts. It is
written so the iPhone app can be built without reading the Hub's code. The Hub's side is built and
tested; **the iPhone app is written (`teamwork-hub-ios/`) but has never been built or installed**, so nothing here has been exercised by a real phone or
a real watch.

Code: `src/app/api/devices/*/route.ts`, `src/lib/anywhere/device-http.ts`, `devices.ts`,
`device-ingest.ts`. Tests: `tests/devices-pairing.test.ts`, `tests/devices-ingest.test.ts`,
`e2e/devices.spec.ts`.

## 1. Scope

One summary per workout. Nothing else is accepted, and nothing else is stored even if it is sent.

| Sent | Not sent, not stored |
|---|---|
| activity type, start, end, active duration, average heart rate, highest heart rate, active calories, distance, name of the watch or app | sleep, resting heart rate, heart rate variability, heart rate samples or charts, GPS routes or locations, body measurements, steps, anything about a day rather than a workout |

The app should read workouts only (on iOS: the HealthKit workout type and the statistics attached
to each workout) and should not ask the person for any other permission.

## 2. Basics

- Base address: the Hub's own address, called `hub` below (for example `https://hub.example`). The
  app learns it from the pairing link (section 3) or the person types it. There is no separate API
  host.
- All four routes are under `/api/devices/`. They carry **no session cookie**. They are outside the
  staging password gate, so the app never needs the staging user name and password.
- Requests with a body: `Content-Type: application/json`, UTF-8.
- Every answer is JSON and carries `no-store` in `Cache-Control`.
- Every error is `{ "error": "<code>" }` with the HTTP status in the table in section 9. The codes
  are stable; switch on the code, not on the status or on wording. There is no error text to show
  a person: the app supplies its own words.
- A method a route does not support (for example `GET /api/devices/pair`) answers `405` with an
  empty body.
- Times are ISO 8601 with a time and an offset: `2026-12-14T16:05:00-05:00` or
  `2026-12-14T21:05:00Z`. A time with no offset is refused. Fractions of a second are accepted
  and cut to milliseconds. Times in answers are always UTC with `Z`.
- A value the watch did not record is left out or sent as `null`. **Never send 0 for "not known"**:
  a 0 for heart rate, calories or distance is refused.
- Fields the Hub does not know are ignored and never stored.

## 3. Pairing

A person (the athlete, or a parent or guardian) signs in to the Hub in a browser, opens
**On Your Own > Watch** (`/anywhere/devices`), reads what connecting means, agrees, and gets a
pairing code. The Hub records who agreed, when, and which wording version.

**The code**: 8 characters shown as `XXXX-XXXX`, from the alphabet
`ABCDEFGHJKMNPQRSTVWXYZ23456789` (no I, L, O, U, 0 or 1). It works once, for 10 minutes. Making a
new code ends the previous unused one. The Hub compares codes after upper-casing and dropping
everything that is not a letter or digit, so `abcd efgh`, `ABCDEFGH` and `ABCD-EFGH` are the same
code. The app should accept it typed any of those ways.

**The link** the same page shows (as a link and as a QR picture):

```
teamworkhub://pair?code=<code>&hub=<origin>
```

- `code`: the code as shown, for example `ABCD-EFGH` (URL-encoded).
- `hub`: the Hub's origin, URL-encoded, for example `https%3A%2F%2Fhub.example`. Scheme, host and
  port only; no path.

The app must register the `teamworkhub` URL scheme, read both values, and **refuse a `hub` that is
not `https`** (a debug build may allow `http://localhost`). It should show the host to the person
before pairing ("Connect to hub.example?"), because the link decides where workouts go.

### POST /api/devices/pair

No token. The code is the only proof.

Request body (at most 4,096 bytes):

| Field | Type | Rules |
|---|---|---|
| `code` | string | 1 to 40 characters; see above |
| `deviceLabel` | string | 1 to 60 characters after trimming; control characters become spaces. What the family will see on the Watch page, for example `Ava's iPhone`. Do not send a serial number, advertising id or any other device identifier |

Answer `201`:

| Field | Type | Meaning |
|---|---|---|
| `token` | string | The device token: 43 characters, `A-Z a-z 0-9 _ -`. **Shown once.** Store it in the Keychain. The Hub keeps only its SHA-256 and cannot show it again |
| `connectionId` | string (UUID) | The connection, for support conversations. Not a secret |
| `athleteFirstName` | string | Whose workouts this phone will send, to show the person ("Connected for Ava") |
| `organizationName` | string | The gym's name |
| `provider` | string | `apple_health` |

Errors: `invalid_json`, `body_too_large`, `invalid_request` (a field missing or the wrong shape),
`invalid_code` (unknown, expired or already used; the answer never says which), `not_enabled` (the
gym has connecting turned off; the code stays unused and works once the gym turns it on, if it has
not expired), `too_many_devices` (3 phones are already connected for this athlete; one must be
disconnected first), `rate_limited`, `server_error`.

A token does not expire. It stops working when someone presses Disconnect on the Hub, when the app
calls unpair, or when the family uses "Disconnect and delete watch data".

## 4. Authentication for the other three routes

```
Authorization: Bearer <token>
```

A missing, malformed, unknown or revoked token all get the same answer: `401` with
`{ "error": "unauthorized" }` and a `WWW-Authenticate: Bearer` header. On `401` the app must stop
sending, delete the token from the Keychain, and tell the person the phone is no longer connected.
It gets a new token only by pairing again with a new code.

## 5. GET /api/devices/me

Who this phone is connected for and what the Hub last received. Call it when the app opens and
before each sync.

Answer `200`:

| Field | Type | Meaning |
|---|---|---|
| `athleteFirstName` | string | |
| `organizationName` | string | |
| `provider` | string | `apple_health` |
| `deviceLabel` | string | As given at pairing |
| `syncEnabled` | boolean | `false` while the gym has connecting turned off. Do not post workouts; show "paused by the gym" |
| `lastSyncAt` | string or null | When the Hub last accepted a batch from this phone |
| `newestWorkoutEndedAt` | string or null | End time of the newest workout the Hub holds for this athlete from this provider (from any of the athlete's phones) |
| `newestWorkoutReceivedAt` | string or null | When the Hub received that workout |
| `serverTime` | string | The Hub's clock now. If the phone's clock is more than 5 minutes ahead of this, workouts will be refused as `in_future` |

Errors: `unauthorized`, `rate_limited`, `server_error`.

## 6. POST /api/devices/workouts

A batch of workout summaries, and optionally the ids of workouts the person deleted on the phone.

Request body (at most 262,144 bytes):

| Field | Type | Rules |
|---|---|---|
| `workouts` | array | 0 to 100 items (below). May be left out if `deleted` is present |
| `deleted` | array of strings | 0 to 100 `externalId` values. May be left out if `workouts` is present |

At least one of the two must be present. An empty `workouts` array is allowed.

One workout:

| Field | Type | Required | Unit and rules |
|---|---|---|---|
| `externalId` | string | yes | The workout's stable id on the phone (on iOS the `HKWorkout` UUID). 1 to 128 characters of `A-Z a-z 0-9 . _ : -`. The same workout must always carry the same id |
| `activityType` | string | yes | 1 to 60 characters. One of the names in section 8, or the platform's own name; unknown names are kept as "other" with the text |
| `startedAt` | string | yes | ISO 8601 with offset |
| `endedAt` | string | yes | ISO 8601 with offset. After `startedAt`, and at most 24 hours after it |
| `durationSeconds` | number | yes | Active time in seconds (pauses left out). 1 to 86,400. Rounded to a whole number. May not be more than 60 seconds longer than `endedAt` minus `startedAt` |
| `avgHeartRate` | number or null | no | Beats per minute, 25 to 250. Rounded |
| `maxHeartRate` | number or null | no | Beats per minute, 25 to 250. Rounded. Not below `avgHeartRate` |
| `activeEnergyKcal` | number or null | no | Active (not total) energy in kilocalories, 1 to 20,000. Rounded |
| `distanceMeters` | number or null | no | Metres, 1 to 1,000,000. Rounded |
| `sourceName` | string or null | no | Up to 80 characters: the watch or app that recorded it, for example `Apple Watch`. A product name, never a serial number or a person's name for the device |

Also refused: a workout that starts or ends more than 5 minutes after the Hub's clock
(`in_future`), and one that started more than 90 days ago (`too_old`).

Answer `200`:

```json
{
  "results": [
    { "index": 0, "externalId": "B3F1…", "status": "created" },
    { "index": 1, "externalId": "77AC…", "status": "rejected", "error": "invalid_heart_rate" }
  ],
  "deleted": [
    { "index": 0, "externalId": "0D2E…", "status": "deleted" }
  ],
  "counts": { "created": 1, "updated": 0, "unchanged": 0, "rejected": 1, "deleted": 1 },
  "serverTime": "2026-12-15T02:05:11.000Z"
}
```

- `results` has one entry per item of `workouts`, in the same order; `index` is the position in
  the request. `externalId` is `null` when the item had no usable id.
- `status`: `created` (new), `updated` (the Hub had it with different values and now holds the
  new ones), `unchanged` (the Hub already had exactly this), `rejected` (not stored; `error` says
  why, see section 9).
- `deleted` has one entry per item of the request's `deleted`: `deleted`, `not_found` (the Hub
  never had it, or it was already removed), or `rejected` with `error: "invalid_external_id"`.

**One bad item never loses the rest.** The request as a whole fails only for the errors listed
below. A `200` with rejected items is a success for every other item.

**Sending again is safe.** A workout is identified by the athlete, the provider and `externalId`.
Sending the same workout twice changes nothing (`unchanged`). If the answer is lost (timeout,
no signal), send the same batch again. Two phones connected for the same athlete may both send the
same workout; it is stored once.

**A changed workout** (the person trimmed it on the phone): send it again with the same
`externalId`; the Hub updates it in place.

**A deleted workout**: put its `externalId` in `deleted`. The Hub removes its copy.

Whole-request errors: `unauthorized`, `sync_paused` (the gym has connecting turned off; nothing
was stored, try again later, the token is still good), `invalid_json`, `body_too_large`,
`invalid_request` (the body is not an object, `workouts` or `deleted` is not an array, or both are
missing), `too_many_items` (more than 100 in either list; split the batch), `rate_limited`,
`server_error`.

What the Hub does with a workout afterwards (matching it to a practice already on the calendar so
it is counted once) is the Hub's business and is not part of this contract; nothing about it comes
back to the phone. It is described in `docs/modules/anywhere.md`, section 13.

## 7. POST /api/devices/unpair

No body. The phone ends its own connection ("Disconnect" inside the app).

Answer `200`: `{ "ok": true }`. The token stops working at once; the next call with it gets `401`.
Workouts already on the Hub are kept. Deleting them is done by the family on the Hub's Watch page
("Disconnect and delete watch data"), not from the phone.

Errors: `unauthorized`, `rate_limited`, `server_error`.

## 8. Activity types

Send one of these names when it fits:

`running`, `walking`, `hiking`, `cycling`, `swimming`, `rowing`, `strength_training`,
`core_training`, `hiit`, `cross_training`, `flexibility`, `jump_rope`, `stair_climbing`,
`elliptical`, `basketball`, `soccer`, `football`, `baseball`, `softball`, `volleyball`, `tennis`,
`pickleball`, `lacrosse`, `hockey`, `track_and_field`, `wrestling`, `martial_arts`, `gymnastics`,
`golf`, `dance`, `other`.

Matching ignores case and anything that is not a letter or digit, so `strengthTraining`,
`Strength Training` and `strength_training` are the same. The Hub also knows a number of platform
names (for example `traditionalStrengthTraining`, `functionalStrengthTraining`,
`highIntensityIntervalTraining`, `yoga`, `pilates`, `americanFootball`, `mixedCardio`,
`stairs`, `cooldown`); the full list is `ACTIVITY_ALIASES` in
`src/lib/anywhere/device-common.ts`. Any other name is stored as `other` and the first 60
characters of what was sent are kept and shown, so sending the platform's own name is always safe.

## 9. Error codes

Whole-request errors:

| `error` | Status | Meaning | What the app does |
|---|---|---|---|
| `invalid_json` | 400 | The body is empty or is not valid UTF-8 JSON | A bug in the app |
| `invalid_request` | 400 | The JSON has the wrong shape | A bug in the app |
| `invalid_code` | 400 | The pairing code is unknown, expired or used | Ask for a new code |
| `unauthorized` | 401 | No token, or the token is not valid any more | Delete the token; show "not connected" |
| `not_enabled` | 403 | Pairing: the gym has connecting turned off | Say so; try again later with the same code if within its 10 minutes |
| `sync_paused` | 403 | Workouts: the gym has connecting turned off | Keep the token and the queue; try again later |
| `too_many_devices` | 409 | Pairing: 3 phones already connected for this athlete | Disconnect one on the Hub, then make a new code |
| `body_too_large` | 413 | Over 4,096 bytes (pair) or 262,144 bytes (workouts) | Send smaller batches |
| `too_many_items` | 413 | More than 100 workouts or 100 deletions | Send smaller batches |
| `rate_limited` | 429 | Too many requests; a `Retry-After` header gives seconds | Wait at least that long |
| `server_error` | 500 | Something failed on the Hub. Nothing was stored | Try the same request again later |

Per-item `error` values in `results` (status `rejected`):

| `error` | Meaning |
|---|---|
| `invalid_item` | Not an object, or a problem not covered below |
| `invalid_external_id` | Missing, not a string, or outside the allowed characters and length |
| `invalid_activity_type` | Missing, not a string, empty or longer than 60 characters |
| `invalid_time` | `startedAt` or `endedAt` missing or not ISO 8601 with an offset |
| `end_before_start` | `endedAt` is not after `startedAt` |
| `too_long` | More than 24 hours from start to end |
| `invalid_duration` | Missing, not a number, under 1 second, over 24 hours, or more than 60 seconds longer than the time from start to end |
| `invalid_heart_rate` | Outside 25 to 250 (0 included), not a number, or average above highest |
| `invalid_active_energy` | Outside 1 to 20,000 (0 included) or not a number |
| `invalid_distance` | Outside 1 to 1,000,000 (0 included) or not a number |
| `invalid_source_name` | Not a string or longer than 80 characters |
| `in_future` | Starts or ends more than 5 minutes after the Hub's clock |
| `too_old` | Started more than 90 days ago |

A rejected item will be rejected again if sent unchanged. Do not retry it in a loop: drop it, or
send it once more only after fixing the value (for a 0, send `null`).

## 10. Limits

Counted per Hub server process, in memory. A limit that is hit answers `429 rate_limited` with
`Retry-After` (the whole window, in seconds).

| What | Limit |
|---|---|
| Pairing attempts from one network address | 10 in 10 minutes |
| Attempts on one pairing code | 5 in 10 minutes |
| Wrong pairing codes from everyone together | 200 in 10 minutes, then pairing pauses for the rest of the window |
| Requests with a token from one network address | 240 a minute |
| Wrong or revoked tokens from one network address | 20 in 10 minutes |
| Requests for one connection (one token) | 60 a minute |
| Pairing codes a family can make for one athlete | 6 an hour (on the Hub's page, not this API) |
| Phones connected for one athlete | 3 |
| Workouts in one request / deletions in one request | 100 / 100 |
| Body size: pair / workouts | 4,096 bytes / 262,144 bytes |
| Age of a workout | started at most 90 days ago |
| Clock tolerance | at most 5 minutes ahead of the Hub |

## 11. The sync loop the Hub expects

1. **Pair once.** Open from the link or let the person type the code and the Hub's address. `POST
   /api/devices/pair`. Store the token and the Hub's address in the Keychain. Never log the token
   or the code.
2. **First sync.** Read workouts that started in the last 30 days (the Hub accepts up to 90). Send
   them oldest first in batches of at most 100.
3. **Afterwards**, whenever the app is opened or woken by the system for new workouts (on iOS, an
   observer query with background delivery for the workout type, and an anchored query to get what
   changed):
   1. `GET /api/devices/me`. On `401`, stop and drop the token. If `syncEnabled` is `false`, stop
      and keep everything queued.
   2. Collect workouts added or changed since the app's own saved anchor, and the ids of workouts
      deleted since then.
   3. `POST /api/devices/workouts` in batches of at most 100.
   4. On `200`: every item with status `created`, `updated`, `unchanged` or `rejected` is done;
      advance the saved anchor. Rejected items are not sent again unchanged.
   5. On a network failure, `429` or `500`: keep the anchor where it was and try the same batch
      later, with a growing wait (for example 1, 5, 15, 60 minutes) and never sooner than
      `Retry-After`. Sending a batch twice is harmless.
   6. On `sync_paused`: keep the anchor; try again the next time the app runs.
4. **The anchor is the app's own.** Use `newestWorkoutEndedAt` from `/me` only as a starting point
   on a fresh install (send what ended after it, plus a day of overlap); do not use it as the only
   record of what was sent, because another phone may have sent newer workouts.
5. **Disconnect in the app**: `POST /api/devices/unpair`, then delete the token.
6. Send only workouts. Do not send a workout that is still being recorded: wait until it has an
   end.

## 12. What the Hub never does with this API

- It never logs a token, a pairing code or a request body. Errors are reported with the route
  name only. The audit trail records that a sync happened and how many workouts were new, changed,
  removed or refused; it never records a workout or a heart rate.
- It stores the token only as a SHA-256 hash, and erases the hash when the connection ends.
- It sends nothing to any third party and makes no outbound request because of anything in this
  API.
- It gives no medical opinion about what it receives. Heart rate and calories are shown only to
  people who may see health information for that athlete.

## 13. Not verified, and not part of this contract yet

- No iPhone app has called these routes. Field names follow HealthKit's vocabulary loosely; the
  first real build may show that a field is awkward to produce, and the contract can still change
  until an app ships.
- Fitbit, Garmin, Google Health and Samsung Health are names in the provider list only. No code
  path creates a connection for them, and their server-to-server flows would not use pairing codes.
- Rate limits are per server process. With more than one Hub process the effective limits are
  multiplied by the number of processes.
- The network address used for the per-address limits is the first `X-Forwarded-For` value, the
  same as the Hub's other public limiters. It is only trustworthy behind the Hub's own proxy (see
  the "trusted proxy" line in go-live readiness). The per-code, per-token and everyone-together
  limits do not depend on it.
- There is no push from the Hub to the phone and no way for the Hub to ask for a re-sync.
