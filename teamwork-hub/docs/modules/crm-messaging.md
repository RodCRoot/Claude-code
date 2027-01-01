# CRM, shared inbox, templates, automations & job worker

Owner module for leads, family messaging, message delivery, automations and the background job worker.

## Routes

| Route | Who | What |
|---|---|---|
| `/inquire` (+ `/inquire/thanks`) | public | Assessment inquiry form. Honeypot (`website`), per-IP rate limit (5/hour, hashed IP stored on the lead), server validation (zod), consent checkboxes. `?org=<slug>` selects the org; otherwise the first org (single-tenant deploy). |
| `/people/leads` | `crm.manage` | Board / List / Pipeline stages (CRUD, reorder). Filters: search, stage, owner, source, tag, age range. |
| `/people/leads/new` | `crm.manage` | Staff-entered lead (walk-in, phone…), same intake path as the public form. Source, Interest and Priority are lists (see "Lead lists"). |
| `/people/leads/[id]` | `crm.manage` | Inquiry + consent, notes, tasks, stage/lost reason, owner, log contact, schedule assessment, tags, conversations with the lead contact, audit history, duplicate review. |
| `/people/leads/[id]/convert` | `crm.manage` + `people.manage` | Review screen: athlete + guardian (link existing vs create new when duplicates exist — required), household, payer. |
| `/messages` | staff with `messages.inbox` / families | Staff: shared inbox (all / mine / unassigned, open/closed, kind, athlete, subject search, unread). Families: their own threads only. |
| `/messages/[threadId]` | per thread access | History, delivery status per recipient/channel (staff), internal notes (staff), assignment, close/reopen, reply. |
| `/messages/new` | staff / families | Staff: choose athlete → see routed recipients and exclusions → compose (separate per recipient by default, or group). Families: message staff about an athlete they hold `messages.send` for. |
| `/messages/templates`, `/messages/templates/[id\|new]` | `crm.manage` | Template CRUD with `{{variables}}`, SAMPLE flag, example render. |
| `/messages/automations`, `/messages/automations/[id\|new]` | `crm.manage` | Rule CRUD (created disabled), enable/disable, preview against sample records (who receives what on which channel — no writes), audit history, "Run scan now". |
| `/messages/outbox` | `settings.manage` | All jobs; dead/failed with Retry, pending with Cancel. |
| `/messages/preferences` | guardians, adult athletes | Own email/SMS consent (per channel) and personal quiet hours (or facility default), undeliverable-address notice, full change history. Minor athletes see a read-only notice (their guardians receive messages). |
| `/people/[id]` → Communication card | `crm.manage` | Current consent, quiet hours, undeliverable flags (clear), full consent history (source + timestamp + actor), "record a change the family told you about" (note required). |
| `/messages/segments`, `/messages/segments/[id\|new]` | `crm.manage` | Saved audiences with live counts. Builder: GET "Update count" shows matched athletes/leads, routed recipients and who was excluded; "Save" stores exactly the counted filters. |
| `/messages/campaigns`, `/messages/campaigns/[id\|new]` | `crm.manage` (approve: owner/admin) | Template + segment + channels + optional schedule. Live preview of the exact recipient list after routing, consent, undeliverable addresses and quiet hours (at the scheduled time). Draft → submit → approve/return → queued send; cancel; delivery report per channel/status with reasons; audit history. |
| `/messages/unmatched` | `crm.manage` | Staff-only queue of inbound email/SMS replies that couldn't be threaded; attach to a conversation or dismiss. "Handled" view lists auto-threaded and resolved items. |
| `POST /api/webhooks/messaging/[hook]` | provider (verified) | `postmark-events`, `postmark-inbound`, `sendgrid-events`, `sendgrid-inbound`, `twilio-sms`. See *Provider setup* below. |

## Domain code (`src/lib`)

- `crm/intake.ts` — `createLeadFromInquiry(tx, orgId, input, meta)`: people (status `lead`), lead (stage `new`), consent rows (source + timestamp; unchecked = `unknown`), follow-up task for the owner (`settings.crm.defaultLeadOwnerUserId` → first operations user → owner), possible-duplicate flag (email or phone match — never merged), `automation.evaluate` (lead_created).
- `crm/leads.ts`, `crm/stages.ts` — pipeline, filters, stage changes (Lost requires reason; Won only via conversion), notes, tasks, contact log, assessment scheduling (reads `schedule_sessions` whose service type kind is `assessment`), tags, duplicate review.
- `crm/convert.ts` — `conversionPreview` / `convertLead`. Duplicate candidates (email/phone/name) require `link:<personId>` or `new`. Linking archives the intake-created record with `linkedToPersonId` (kept, not merged) and copies consent only where the existing person has none. Creates/reuses athlete, active guardianship, household, payer account + authorization + beneficiary; sets `converted_at`; enqueues `crm.lead_converted`.
- `messaging/threads.ts` — access rules, lists with unread counts (`thread_participants.last_read_at`), start/post/assign/close, internal notes, client mutation ids (namespaced by user), `systemSend` for automations.
- `messaging/routing.ts` — minors → each active guardian with `canMessageStaff` (independently); the minor only if `settings.messaging.minorAthletesMayMessage`; adults → themselves. Missing DOB + guardians = treated as minor.
- `messaging/delivery.ts` — one `message_deliveries` row per recipient per channel. In-app always `delivered`. Email: suppressed if opted out / no address. SMS: requires `opted_in`. Quiet hours (per-person on the channel's `comm_preferences` row, else org `settings.quietHours`) defer the `messaging.deliver` job to the end of the window in facility time (DST-safe). Consent is re-checked at send time.
- `messaging/family-style.ts` — `lintFamilyMessage(text)`, shared by template save, campaign submit/approve, and staff → family messages (`startStaffThread`, `postMessage` replies that aren't internal notes, `startLeadThread`). **Blocks**: em dashes (also U+2015 and a spaced `--`), Luhn-valid card numbers, SSNs, card security codes. **Warns**: staff jargon (comp, entitlement, credit bucket, ZP/Zen Planner, GHL, no-show, roster…), bank routing/account numbers, missing sign-off. `replaceEmDashes(text, "comma" | "period")` is the offered fix: composers show a live "Family message check" (`_components/family-style-hint.tsx`) with "Replace dashes with commas/periods" buttons; the template form also has a "replace on save" choice (`fixDashes`). Family-written messages and internal notes are never blocked. `CARD_UPDATE_SNIPPET` is the SAMPLE app-first card-update text (seeded as the "Card update instructions, app first (SAMPLE)" template).
- `messaging/channels/{email,sms}.ts` — adapters. `not_configured` unless provider vars are set **and** `DELIVERY_ENABLED=true`. Email: Postmark or SendGrid HTTP APIs; SMS: Twilio. With `DELIVERY_TEST_RECIPIENTS` every send goes to the first email / phone in that list and the row is `test_redirected` (original address kept on the row).
- `messaging/outbox.ts` — Outbox listing, retry (resets attempts, re-queues failed delivery), cancel.
- `automation/templates.ts`, `automation/rules.ts`, `automation/engine.ts` — render, CRUD, trigger evaluation, dispatch, preview, session notices.
- `messaging/preferences.ts` — `recordConsent` / `recordQuietHours` (the only writers of `comm_preferences` besides intake/convert, which log via `logConsentEvent`): upsert + append-only `comm_consent_events` row (source, detail, actor, timestamp) + audit. `canManageOwnPreferences` (guardians; athletes 18+ or with no active guardian), `myPreferences` / `updateMyPreferences` (own person only; SMS/email opt-in requires an address on file), `staffConsentView`, `staffRecordConsent` (note required), `clearUndeliverable`.
- `messaging/addresses.ts` — email/phone normalization (phones match on the last 10 digits) and the `undeliverable_addresses` lookup used by `planChannel`, `createDeliveries` and `deliverOne`.
- `messaging/segments.ts` — filter schema (audience athletes|leads; recipient role, group, sport, membership status incl. "no current membership", product, active/inactive, attended / not attended in last N days, missing form, lead stage, tag), `resolveSegment` (athletes → `routeForAthlete` → role filter → one entry per person, with athlete names for `{{athlete_first_name}}`; leads → lead contact), CRUD, `healthReason` / `assertFiltersAllowed`.
- `messaging/campaigns.ts` — create/update (edits return to draft), submit, approve/return (owner/admin), cancel (cancels the queued job), `previewCampaign`, `sendCampaign` (job body), `campaignReport`.
- `messaging/inbound.ts` — `webhookOrg`, `peopleByAddress`, `receiveInbound` (threading rules below), staff queue (`listInbound`, `attachInbound`, `dismissInbound`, `suggestedThreads`).
- `messaging/reply-token.ts` — `reply+<thread id + HMAC(SESSION_SECRET)>@EMAIL_INBOUND_DOMAIN` Reply-To on outbound email (only when the domain is set).
- `messaging/webhooks/{verify,adapters,ingest}.ts` — signature/credential checks, provider payload → normalized events, idempotent ingestion (`messaging_provider_events` unique on provider + event id).

### Consent rules (summary)

| Situation | In-app | Email | SMS |
|---|---|---|---|
| 1:1 staff message / automation | always | unless opted out | opted in only |
| Broadcast campaign | always | **opted in only** | opted in only |
| Address flagged undeliverable (hard bounce / complaint) | always | suppressed | suppressed |
| Quiet hours (personal window, else facility) | immediate | deferred to window end | deferred to window end |

Everything is re-checked when the delivery job runs (consent, campaign opt-in, undeliverable flag). A provider bounce for a message it had accepted turns that delivery from `sent` to `failed`.

### Campaign rules

- Only `crm.manage` staff create campaigns; only owner/admin approve. A SAMPLE template cannot be submitted or approved.
- Segments that filter on a **medical** form are health data: staff without health access (operations) can't preview, save, edit or campaign on them, and their list counts are hidden. "Any outstanding form" never includes medical forms.
- The send job re-resolves the segment at send time. Per-recipient dedupe: `campaign_recipients (campaign, person)` is unique and the message client id is `campaign:<id>:<person>`; a retried job never messages anyone twice. A guardian of several matching athletes gets one message ("Maya and Eli").
- Each recipient gets their own conversation (replies go to the shared inbox, never to other families).

### Inbound threading rules

1. Every webhook is scoped to one org: `?org=<slug>` on the URL, else the first org (single-tenant). Matching never crosses orgs.
2. Email with a valid reply token → that conversation, if the sender's address belongs to a non-staff participant who is still routed for the athlete. A valid token from anyone else → unmatched (never falls back).
3. Otherwise (SMS, or email without a token) → the most recent conversation in which we had a provider-accepted delivery (`sent`/`test_redirected`/`delivered`) to that person on that channel, with the same eligibility check.
4. Anything else → `inbound_messages` with status `unmatched` and a reason; staff attach (credited to the sender only if they are an eligible participant; otherwise prefixed with the raw address) or dismiss.
5. SMS keywords (STOP/STOPALL/UNSUBSCRIBE/CANCEL/END/QUIT, START/YES/UNSTOP, HELP/INFO, or Twilio's `OptOutType`) update SMS consent for every person in the org with that number (`source = sms_keyword`) and are never threaded. HELP changes nothing.
6. Threaded replies create in-app copies for staff participants only. Nothing in the inbound path sends anything externally.

## Jobs (`src/lib/jobs-registry.ts`)

Run the worker: `pnpm jobs:work` (loop) or `pnpm jobs:work --once` (cron; exit 2 if any job died). Each pass re-queues jobs stuck in `running` > 15 min and enqueues an hourly `automation.evaluate` scan per org.

| Type | Payload | Enqueued by |
|---|---|---|
| `notify.session_cancelled` | `{ sessionId, version? }` | Schedule, when a session is cancelled. dedupeKey suggestion: `notify.session_cancelled:${sessionId}` |
| `notify.session_changed` | `{ sessionId, version }` | Schedule, when time/coach/location changes. dedupeKey: `notify.session_changed:${sessionId}:${version}` |
| `automation.evaluate` | `{ orgId, trigger?, sessionId?, leadId?, athleteId?, formRequestId?, paymentAttemptId?, membershipId? }` | Anyone (Forms after a request is created, Billing after a failed attempt, …), the worker's hourly scan, "Run scan now". |
| `automation.dispatch` | internal | `automation.evaluate` (dedupeKey `auto:<rule>:<entityType>:<entityId>:<recipient>:<period>`) |
| `messaging.deliver` | `{ deliveryId }` | messaging (one per external delivery) |
| `crm.lead_converted` | `{ orgId, leadId, athleteId, guardianPersonId, payerAccountId, convertedBy }` | lead conversion → creates an onboarding task |
| `campaign.send` | `{ orgId, campaignId }` | campaign approval (dedupeKey `campaign.send:<id>`, runAt = schedule or now; cancelled with the campaign) |

Example from another module (inside the business transaction):

```ts
import { enqueue } from "@/lib/jobs";
await enqueue(tx, { type: "notify.session_cancelled", orgId, payload: { sessionId }, dedupeKey: `notify.session_cancelled:${sessionId}` });
```

When no `session_cancelled`/`session_changed` rule is enabled, the notify handlers still send a plain **in-app** notice (never email/SMS) to each routed recipient of each booked athlete, deduped per session/version/recipient.

### Triggers

`session_changed`, `session_cancelled`, `assessment_completed` (event: session id), `lead_created` (event: lead id), and scans: `form_missing` (form_requests pending ≥ N days), `payment_failed` (payment_attempts failed in last N days, invoice not paid/void → people authorized on the payer account), `renewal_upcoming` (active membership end/next bill within N days → payer-authorized people), `attendance_lapsed` (last attended ≥ N days ago, within 120 days, no upcoming booking). Conditions: days, sport, service kind. Optional task creation (deduped per rule/entity/period). Delayed rules re-check that the situation still applies at dispatch time.

## Settings (organizations.settings)

- `quietHours: { start: "21:00", end: "07:30" }` — facility quiet hours (local time).
- `messaging.minorAthletesMayMessage: boolean` — default false.
- `crm.defaultLeadOwnerUserId: uuid` — default lead owner (seeded to Erin).

## Provider configuration

Email: `EMAIL_PROVIDER=postmark|sendgrid`, `EMAIL_API_KEY`, `EMAIL_FROM`. SMS: `SMS_PROVIDER=twilio`, `SMS_ACCOUNT_SID`, `SMS_AUTH_TOKEN`, `SMS_FROM`; or `SMS_PROVIDER=gohighlevel` with `GHL_API_KEY`, `GHL_LOCATION_ID` (optional `GHL_FROM_NUMBER`), see *GoHighLevel* below. Plus `DELIVERY_ENABLED=true`. Use `DELIVERY_TEST_RECIPIENTS=qa@example.com,+15555550123` for staging. `EMAIL_PROVIDER=smtp` is accepted by env validation but has no transport, so it reports not configured. `sent` means the provider accepted the message (a later hard bounce turns it into `failed`). Delivery receipts (`delivered`) are not consumed yet.

### Provider setup (webhooks)

All endpoints are `POST {APP_URL}/api/webhooks/messaging/<hook>`; append `?org=<org slug>` if more than one organization exists. They are exempt from `STAGING_BASIC_AUTH_*` (they carry their own verification). Without the listed secret an endpoint answers 503 and records a `rejected` row in `messaging_provider_events` — nothing is applied. Bad signatures/credentials → 401, also recorded.

| Provider | Hook | What to configure at the provider | Verification env |
|---|---|---|---|
| Postmark | `postmark-events` | Server → Webhooks → add `https://hub:<EMAIL_WEBHOOK_SECRET>@<host>/api/webhooks/messaging/postmark-events`, events **Bounce** and **Spam Complaint** (others are acknowledged and ignored). | `EMAIL_WEBHOOK_SECRET` (HTTP Basic password, ≥16 chars; any username) |
| Postmark | `postmark-inbound` | Inbound stream → Webhook URL `https://hub:<secret>@<host>/api/webhooks/messaging/postmark-inbound`; point your inbound domain's MX at Postmark (or use the `…@inbound.postmarkapp.com` address with `+` hashes) and set `EMAIL_INBOUND_DOMAIN` to that domain so outbound mail carries `Reply-To: reply+<token>@domain`. | `EMAIL_WEBHOOK_SECRET` |
| SendGrid | `sendgrid-events` | Mail Settings → Event Webhook → URL `…/sendgrid-events`, events **Bounced** and **Spam Reports**; enable **Signed Event Webhook** and copy the verification key. (`bounce` type `blocked` is treated as temporary.) | `SENDGRID_WEBHOOK_PUBLIC_KEY` (base64 DER or PEM) |
| SendGrid | `sendgrid-inbound` | Settings → Inbound Parse → host = `EMAIL_INBOUND_DOMAIN` (MX → `mx.sendgrid.net`), URL `https://hub:<secret>@<host>/api/webhooks/messaging/sendgrid-inbound`, *not* "POST the raw, full MIME message". | `EMAIL_WEBHOOK_SECRET` |
| Twilio | `twilio-sms` | Phone number (or Messaging Service) → "A message comes in" → Webhook, HTTP POST, `{APP_URL}/api/webhooks/messaging/twilio-sms[?org=slug]`. Keep **Advanced Opt-Out** on so Twilio itself answers STOP/START/HELP (we return empty TwiML and only record consent). | `SMS_AUTH_TOKEN` (X-Twilio-Signature). `APP_URL` must be the exact public origin Twilio calls — the signature covers the full URL incl. query string. |

Hard bounces / complaints flag the address in `undeliverable_addresses` (one active flag per org + channel + address); a complaint also opts that person out of email (`source = email_complaint`). Soft bounces are recorded and ignored. Staff clear a flag from the person's Communication card once the family fixes the address.

## Phone line (Twilio voice)

What the owner chose: a call to the gym's number rings his own phone first; if nobody answers, the caller reaches voicemail; and a caller who was missed gets one automatic text whose reply lands in the hub's conversations.

**Status: verified locally with signed fixtures only. It has never run against a real Twilio account or a real phone call.** See "Not verified" below.

### Routes

| Route | Who | What |
|---|---|---|
| `/settings/phone` | `settings.manage` (owner, admin) | On/off, number to ring, ring seconds, voicemail and greeting, missed-call text and its wording, repeat window, and the exact addresses to paste into Twilio |
| `/messages/calls` | `crm.manage` (owner, admin, operations) | Missed calls and voicemails, newest first, with views To do, Handled and All calls; mark handled |
| `GET /api/calls/<id>/recording` | `crm.manage`, same organization | Fetches the voicemail audio from Twilio on the server and streams it. The Twilio address and credentials never reach the browser |
| `POST /api/webhooks/voice/<hook>` | Twilio (signed) | `incoming`, `dial-result`, `recording`, `transcription`, `status` |

Coaches, guardians, athletes and the kiosk see none of this. Call conversations carry no athlete, so a coach's athlete scope never includes them.

### What happens on a call

1. **A call comes in** (`incoming`). The call is logged (`phone_calls`, one row per organization and CallSid). If forwarding is on and a number is set, Twilio is told to ring it for the configured seconds (5 to 60, default 20). If forwarding is off or no number is set, the caller goes straight to voicemail. If voicemail is also off, the caller hears a short closing message and the call ends. A call *from* the forward-to number is never forwarded back to it.
2. **The ring ends** (`dial-result`). `DialCallStatus=completed` means someone picked up: the call is logged as answered and nothing else happens. Anything else (no answer, busy, failed, cancelled) logs a missed call, raises a staff task for the default lead owner, queues the text (if it is on and allowed) and plays the greeting followed by a recording of up to 2 minutes.
3. **A voicemail is left** (`recording`). The recording id and length are attached and the call becomes a voicemail. A written transcript (`transcription`) is attached if the owner turned that on.
4. **Safety net** (`status`). If Twilio reports the call ended and the hub never heard the ring result (for example the caller hung up while it was ringing), the call is logged as missed. The text for such a call waits 60 seconds and is cancelled if an "answered" notice arrives in that time.

Every hook checks Twilio's signature with `SMS_AUTH_TOKEN` against `APP_URL` plus the path and query, exactly like the text message hook. Unsigned or wrongly signed requests are refused (401) and listed in `messaging_provider_events`; without the token the hook answers 503. Every hook is safe to receive twice: a repeat changes nothing and creates no second task or text.

Who called: the number is matched with the same helper the text hook uses (last 10 digits). A person or lead is attached **only when exactly one** matches. Two or more matches, or none, leave the call unmatched with a note saying why. Nobody is ever matched by name.

### The missed-call text

- Sent through the normal text channel and outbox (`message_deliveries`, job `messaging.deliver`). It honours `DELIVERY_ENABLED` and `DELIVERY_TEST_RECIPIENTS`, and when texts are not configured the delivery is recorded as `not_configured`. It is never shown as sent when it was not.
- Its own category: the delivery row carries `basis = "missed_call_reply"` and the audit log gets `voice.text_back_queued`. It is not marketing and does not use the marketing consent path. No other send can use this basis, and consent rules for every other message are unchanged.
- **Never sent** when: the feature is off; the caller hid their number; the number is not a normal United States or Canada number (toll-free, premium, short or foreign numbers are skipped); the number replied STOP at any time, including a number that is not on file; any person in the organization with that number has opted out of texts; the number is flagged undeliverable; the number belongs to a minor athlete (minors are not texted directly); the call came from the gym's own number or the forward-to number.
- **At most one per number per window** (1 to 168 hours, default 24). This is enforced in the database by an exclusion constraint on `phone_calls`, not only in code, so two calls arriving at the same moment still produce one text.
- **Sent regardless of quiet hours.** The person called a moment ago, so an immediate reply is expected. This is a deliberate choice recorded in `DECISIONS.md`.
- **Off by default**, and the built-in wording is labelled sample text until the owner ticks "This text is our own approved wording". Go-live readiness blocks on it while the text is on and still sample.
- The reason a text was not sent is shown on the call in the Calls list.

Replies: the text is a normal provider-accepted delivery, so the existing inbound rules thread a reply from a known person or lead into that conversation. A reply (or any text) from a number that is not on file goes to the existing Unmatched replies queue, where the call is shown next to it ("This number called on ...") with links to the call and to the existing add-a-lead form. No new lead form was built.

### Twilio setup (owner, once the number has ported)

1. In the Twilio console, note the Account SID and Auth Token. On the server set `SMS_PROVIDER=twilio`, `SMS_ACCOUNT_SID`, `SMS_AUTH_TOKEN`, `SMS_FROM` (the gym's number in the form `+1...`) and make sure `APP_URL` is the hub's public https address. No new variables are needed for voice.
2. Open `/settings/phone`. Enter the number to ring, the ring seconds (shorter than your own phone's voicemail, or your phone's voicemail picks up and the call counts as answered), the greeting and, if wanted, the missed-call text. Save.
3. In Twilio: Phone Numbers, Manage, Active numbers, open the gym's number.
   - Voice configuration, "A call comes in": Webhook, HTTP POST, the first address shown on `/settings/phone` (`{APP_URL}/api/webhooks/voice/incoming?org=<slug>`).
   - Voice configuration, "Call status changes": HTTP POST, the second address (`.../voice/status?org=<slug>`).
   - Messaging configuration, "A message comes in": Webhook, HTTP POST, the third address (`.../messaging/twilio-sms?org=<slug>`). Keep Advanced Opt-Out on.
4. Texting from a local number in the United States needs an approved A2P 10DLC brand and campaign in Twilio before carriers deliver texts. Describe the missed-call reply in the campaign. This is done in Twilio, not in the hub.
5. Set `DELIVERY_ENABLED=true` only when ready to send real texts. Until then use `DELIVERY_TEST_RECIPIENTS` so every text goes to your own phone.
6. Test with a real phone: call and answer; call and let it ring out, then leave a voicemail; reply to the text. Check `/messages/calls`, play the recording, and check the reply arrived under Messages.

Costs: Twilio charges for the number, for each inbound call minute, for the forwarded leg to your phone, for recording storage, for transcription if it is on, and for each text. See Twilio pricing; the hub shows no prices.

### Known limits

- Answered calls are logged as answered, with no audio. Only voicemails are recorded.
- No AI answering, no menu ("press 1"), no business hours schedule, no ringing several phones.
- Voicemail audio stays in Twilio. The hub stores only the recording id and plays it through its own checked route. Deleting a recording is done in Twilio.
- Picture messages are still dropped; only the text of a reply arrives.
- The transcript comes from Twilio, in English only, and can contain mistakes.
- A text that could not be sent because texts were not configured still uses up that number's window.
- Text back is limited to United States and Canada numbers.
- The greeting is read by Twilio's text-to-speech voice; a recorded greeting in the owner's own voice is not supported yet.

### Not verified (needs a real Twilio account and call)

- That Twilio still calls the ring-result address when the caller hangs up during ringing (the `status` safety net covers it if not).
- The exact timing and fields of the forwarded leg's "answered" notice, and `answerOnBridge` behaviour.
- The recording download address and whether Twilio answers it with a redirect.
- That your phone's own voicemail does not pick up before the ring time ends.
- Real delivery of the text, and A2P registration.

## Known gaps vs PushPress Grow / Zen Planner

- No delivery-receipt webhooks (`delivered` for email/SMS) and no Twilio failure callbacks (e.g. error 21610 for numbers that blocked us outside a STOP reply).
- Inbound attachments/HTML are dropped (plain text only); quoted-history stripping is heuristic.
- No drip sequences with multiple steps per rule; no A/B tests or link tracking for campaigns; campaign recipients are re-resolved at send time (the preview is a snapshot, not a frozen list).
- Phone matching uses the last 10 digits (North American numbers); international numbers sharing those digits would collide.
- No landing-page builder, and the inquiry form cannot be embedded (the schedule can: `/embed/classes`); no lead scoring, no attachments in messages.
- Assessment scheduling links a lead to a session; it is not a booking (leads are not athletes until conversion). It does hold the spot: `heldByLeads` in `scheduling/common.ts` is part of every open-spot count, and booking refuses the seat. Converted and lost leads stop holding it, so the lead page asks staff to book a converted athlete.
- Public sessions (`src/lib/public-schedule.ts`): `?session=<id>` on `/inquire` carries the chosen session; it is checked again on submit and stored as `inquiry.requestedSession`. Asking holds nothing. An id a stranger may not see (members only, private, cancelled, started, another org) is ignored and the inquiry is still taken.
- `/embed/classes` is the only page other sites may frame (`EMBED_PAGE` in `src/proxy.ts`). Keep it free of forms and signed-in content. It is 404 until `settings.publicSchedule.embed` is on.

## Lead lists: Source, Interest, Priority and tracking

Code: `src/lib/crm/lead-vocab.ts` (pure), `updateLeadMarketing` in `crm/leads.ts`, form fields in
`src/app/(public)/inquire/_components/lead-list-fields.tsx`, report `src/lib/crm/lead-report.ts`.
Tests: `tests/crm-lead-lists.test.ts`, `e2e/lead-lists.spec.ts`.

- **The lists** are the gym's Zen Planner lists in `src/lib/zenplanner/vocab.ts` (Source, Interest,
  Priority) plus values an owner adds under Imports → Zen Planner → Lists.
- **Forms.** The public form asks "How did you hear about us?" (Source) and "What are you most
  interested in?" (Interest). Staff add-lead adds Priority. Choosing "Other" shows a free-text box.
  The lead page has "Edit source, interest and priority" (audited as `crm.lead_marketing_update`).
  A value that is not on the list is never stored as typed: the server checks every choice.
- **Where it is stored.** `leads.source` and `leads.interest` hold the list's own spelling when one
  was chosen. The intake channel (web form, staff) moved to `inquiry.channel`; the "Other" text is
  `inquiry.sourceOther` / `inquiry.interestOther`; priority is `inquiry.priority`; the athlete's sport
  stays in `inquiry.sport`.
- **Older values stay valid.** Before the lists, `source` held the channel (`web_inquiry`, `walk_in`,
  `referral`, `staff`, or a staff-form key such as `instagram`) and `interest` held the sport. Those
  rows are not rewritten. They are read through the normaliser: `web_inquiry` is Website, `walk_in` is
  Walk-in, `referral` is Referral, `staff` is "No source", anything else is shown as stored (tidied).
  The edit form offers an older value as "(as recorded)" so saving never loses it, and an older sport
  in `interest` is moved to `inquiry.sport` before an Interest replaces it. A lead created without a
  list choice still stores the channel, exactly as before.
- **Grouping.** The leads list filter, the scoreboard marketing page (definition `mk_leads` v2) and
  the report "Leads by source and interest" (`/reports/leads-by-source`, `crm.manage`) all group by
  the normalised value, so `web_inquiry`, `Website` and `website` are one row. A marketing spend
  channel is matched the same way.
- **Tracking (UTM).** `/inquire?utm_source=…&utm_campaign=…&utm_medium=…&utm_term=…` carries the four
  values through hidden fields into `inquiry.utm` (`{source, campaign, medium, term}`, the same shape
  the Zen Planner import already writes for Tracking Source / Name / Medium / Keywords). The lead page
  shows them as "Tracking". Each value is cut to 200 characters; nothing else from the address is kept.
  The referral-link form (`/r/<code>?utm_source=…`) does the same through the same shared fields
  component and the same intake, so a referred lead shows "Tracking" the same way. The values are
  stored only in `inquiry.utm`: they are never read as a referral code and do not change who is
  credited, the lead's Source, or what the page looks like for real, revoked and made-up codes
  (tested in `growth-referrals.test.ts` and `e2e/lead-lists.spec.ts`).
- **Sport is not interest.** Conversion, automation rules with a sport condition and message
  segments read the sport (`inquiry.sport`, falling back to an older `interest`), never an Interest
  list value.

Not done: there is
no bulk tool to move older leads onto list values; a referred lead's source is still set by the
referral attribution after intake.

## GoHighLevel (GHL / LeadConnector)

Teamwork's current CRM/SMS tool. Code: `src/lib/integrations/gohighlevel/client.ts` (client + SMS transport), `src/lib/imports/schemas/gohighlevel.ts` (import schema), `tests/gohighlevel.test.ts` (mocked `fetch` only; nothing reaches GHL).

- **Not configured** without `GHL_API_KEY` and `GHL_LOCATION_ID` (`ghlConfig()`, Settings → Integrations row `gohighlevel`, migration `0013_crm_ghl_integration_row` adds the row to existing orgs). External sending still needs `DELIVERY_ENABLED=true`; `DELIVERY_TEST_RECIPIENTS` redirection applies as for Twilio.
- **SMS** (`SMS_PROVIDER=gohighlevel`): `findGhlContact({ phone })` then `sendGhlSms({ contactId, message, toNumber })`. Teamwork never creates or merges GHL contacts: a number with no GHL contact fails as **final** (`retryable: false`, delivery row `failed`, job not retried). 401/403/400 are final; 429, 5xx and network errors are retried by the job queue. A 200 without `messageId` is not treated as sent. Provider message id is stored as `ghl:<messageId>`.
- **Contact lookup**: `findGhlContact({ phone } | { email })` (GHL's duplicate-search rules).
- **Import Center → "GoHighLevel: Contacts"** (`gohighlevel.contacts`). GHL contacts are filed under the athlete's name and carry the parent's phone/email; one contact often names siblings ("Riley, Sam, Alex Exampleton", "Quinn & Rowan Samplefield"). Each named athlete becomes its own import row (`ImportSchemaDef.split`), identified by name only (never by the parent's email/phone). Name-only matches are always "ambiguous" → identity review; nothing is merged automatically. The phone/email become the guardian contact: an existing person with that exact email/phone is proposed in review ("Parent phone/email matches …"); several matches → no guardian linked, flagged; no match → one placeholder guardian per contact ("Parent/guardian <Surname>", holding the phone/email) linked to every sibling with conservative guardianship defaults (no health access, not emergency contact) in one household. Re-imports are idempotent via `external_ids` (`contact_athlete`, `contact_guardian`). Evidence level for column names: unverified (configurable mapping).

### Research (fetched 2026-10-12)

Official docs portal https://highlevel.stoplight.io/docs/integrations (JS-rendered; content read from the OpenAPI specs it is built from: https://raw.githubusercontent.com/GoHighLevel/highlevel-api-docs/main/apps/conversations.json and …/apps/contacts.json).

| Item | Evidence | Source |
|---|---|---|
| Base URL `https://services.leadconnectorhq.com` | vendor spec (`servers`) | conversations.json |
| `Authorization: Bearer` with a Sub-Account access token **or Private Integration Token** | vendor spec (`securitySchemes.bearer`) | conversations.json |
| `POST /conversations/messages`, header `Version: 2021-04-15`, body `{ type: "SMS", contactId, message, fromNumber?, toNumber? }`, scope `conversations/message.write`; 200 → `{ conversationId, messageId, status }` (all required) | vendor spec (`SendMessageBodyDto`, `SendMessageResponseDto`) | conversations.json |
| `GET /contacts/search/duplicate?locationId=&number=&email=` (URL-encode `+`/`@`), header `Version: 2021-07-28`, scope `contacts.readonly` | vendor spec | contacts.json |
| Duplicate-search **response body** (`{ contact }`) | **unverified**: the spec documents 200 with an empty description; parsed defensively, anything else = "no match" | contacts.json |
| Contact CSV export column names (Contact Id, First Name, Last Name, Phone, Email, Tags) | **unverified**: aliases + editable mapping | none (no public export spec) |
| Rate limits, inbound SMS/STOP webhooks | not implemented; inbound replies and opt-outs stay in GHL | none |
