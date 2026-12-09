import { eq } from "drizzle-orm";
import type { Tx } from "@/db";
import { organizations } from "@/db/schema";
import { audit } from "@/lib/audit";
import { assertCan, type Viewer } from "@/lib/authz/policy";
import { DomainError } from "@/lib/messaging/errors";
import { parseForwardTo } from "./numbers";

/**
 * Phone line settings, stored in `organizations.settings.phoneLine`.
 *
 * The greeting and the text are SAMPLE wording until an owner replaces them and says so
 * (`greetingIsSample` / `textBackIsSample`, read by the go-live page). Nothing here is a price or a
 * policy of the gym; every value is a starting point.
 */
export type PhoneLineSettings = {
  /** Ring the owner's own line first. Off: callers go straight to voicemail (or the closing message). */
  forwardEnabled: boolean;
  /** +1XXXXXXXXXX, or null when none is set. */
  forwardTo: string | null;
  ringSeconds: number;
  voicemailEnabled: boolean;
  greeting: string;
  greetingIsSample: boolean;
  /** Ask the phone provider for a written transcript of each voicemail (a paid extra at the provider). */
  transcribe: boolean;
  textBackEnabled: boolean;
  textBackMessage: string;
  textBackIsSample: boolean;
  /** One text per number per this many hours. */
  textBackWindowHours: number;
};

export const RING_SECONDS = { min: 5, max: 60, default: 20 };
export const WINDOW_HOURS = { min: 1, max: 168, default: 24 };
export const VOICEMAIL_MAX_SECONDS = 120;
export const GREETING_MAX = 600;
export const TEXT_BACK_MAX = 320;

export const SAMPLE_GREETING =
  "Thanks for calling {{org_name}}. We cannot get to the phone right now. Please leave your name and number after the tone and we will call you back.";
export const SAMPLE_TEXT_BACK = "Hi, this is {{org_name}}. Sorry we missed your call. How can we help? Reply here and we will get back to you. Reply STOP to opt out.";
/** Spoken when voicemail is off and nobody can take the call. Not editable (kept short and neutral). */
export const CLOSED_MESSAGE = "Thanks for calling {{org_name}}. We cannot take your call right now. Please try again later. Goodbye.";

export const DEFAULT_PHONE_LINE: PhoneLineSettings = {
  forwardEnabled: false,
  forwardTo: null,
  ringSeconds: RING_SECONDS.default,
  voicemailEnabled: true,
  greeting: SAMPLE_GREETING,
  greetingIsSample: true,
  transcribe: false,
  // Off until an owner has read the wording and turned it on.
  textBackEnabled: false,
  textBackMessage: SAMPLE_TEXT_BACK,
  textBackIsSample: true,
  textBackWindowHours: WINDOW_HOURS.default,
};

const int = (v: unknown, b: { min: number; max: number; default: number }) => (typeof v === "number" && Number.isInteger(v) && v >= b.min && v <= b.max ? v : b.default);

export function phoneLineFrom(settings: Record<string, unknown> | null | undefined): PhoneLineSettings {
  const raw = (settings?.phoneLine ?? {}) as Record<string, unknown>;
  const d = DEFAULT_PHONE_LINE;
  const text = (v: unknown, fallback: string, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : fallback);
  const greeting = text(raw.greeting, d.greeting, GREETING_MAX);
  const textBackMessage = text(raw.textBackMessage, d.textBackMessage, TEXT_BACK_MAX);
  const forwardTo = typeof raw.forwardTo === "string" ? parseForwardTo(raw.forwardTo) : null;
  return {
    forwardEnabled: raw.forwardEnabled === true && !!forwardTo,
    forwardTo,
    ringSeconds: int(raw.ringSeconds, RING_SECONDS),
    voicemailEnabled: typeof raw.voicemailEnabled === "boolean" ? raw.voicemailEnabled : d.voicemailEnabled,
    greeting,
    greetingIsSample: greeting === SAMPLE_GREETING || raw.greetingIsSample !== false,
    transcribe: raw.transcribe === true,
    textBackEnabled: raw.textBackEnabled === true,
    textBackMessage,
    textBackIsSample: textBackMessage === SAMPLE_TEXT_BACK || raw.textBackIsSample !== false,
    textBackWindowHours: int(raw.textBackWindowHours, WINDOW_HOURS),
  };
}

export async function phoneLineSettings(tx: Tx, orgId: string): Promise<PhoneLineSettings & { orgName: string; orgSlug: string }> {
  const [o] = await tx.select().from(organizations).where(eq(organizations.id, orgId));
  return { ...phoneLineFrom(o?.settings), orgName: o?.branding?.displayName ?? o?.name ?? "Teamwork", orgSlug: o?.slug ?? "" };
}

export const fillOrgName = (text: string, orgName: string) => text.replace(/\{\{\s*org_name\s*\}\}/g, orgName);

const on = (v: unknown) => v === true || v === "on" || v === "true" || v === "1";
const DASHES = /[—―]/;

/** Owner / admin saves the phone line settings. Audited with before and after. */
export async function savePhoneLineSettings(tx: Tx, v: Viewer, raw: Record<string, unknown>): Promise<PhoneLineSettings> {
  assertCan(v, "settings.manage");
  const [org] = await tx.select().from(organizations).where(eq(organizations.id, v.orgId)).for("update");
  const before = phoneLineFrom(org.settings);
  const errors: Record<string, string> = {};
  const str = (k: string) => (typeof raw[k] === "string" ? (raw[k] as string).trim() : "");
  const num = (k: string, b: { min: number; max: number }, label: string) => {
    const n = Number(str(k));
    if (str(k) === "" || !Number.isInteger(n) || n < b.min || n > b.max) {
      errors[k] = `${label} must be a whole number from ${b.min} to ${b.max}.`;
      return null;
    }
    return n;
  };

  const forwardEnabled = on(raw.forwardEnabled);
  const forwardRaw = str("forwardTo");
  const forwardTo = forwardRaw ? parseForwardTo(forwardRaw) : null;
  if (forwardRaw && !forwardTo) errors.forwardTo = "Enter a United States or Canada phone number with its area code, for example (812) 555-0100.";
  if (forwardEnabled && !forwardRaw) errors.forwardTo = "Enter the number to ring, or turn call forwarding off.";
  const ringSeconds = num("ringSeconds", RING_SECONDS, "Ring time");
  const textBackWindowHours = num("textBackWindowHours", WINDOW_HOURS, "Hours between texts");
  const greeting = str("greeting");
  const textBackMessage = str("textBackMessage");
  if (!greeting) errors.greeting = "Write a greeting.";
  else if (greeting.length > GREETING_MAX) errors.greeting = `Keep the greeting under ${GREETING_MAX} characters.`;
  else if (DASHES.test(greeting)) errors.greeting = "Please use commas or periods, not long dashes.";
  if (!textBackMessage) errors.textBackMessage = "Write the text message.";
  else if (textBackMessage.length > TEXT_BACK_MAX) errors.textBackMessage = `Keep the text under ${TEXT_BACK_MAX} characters.`;
  else if (DASHES.test(textBackMessage)) errors.textBackMessage = "Please use commas or periods, not long dashes.";
  if (Object.keys(errors).length || ringSeconds === null || textBackWindowHours === null) throw new DomainError("Please fix the highlighted fields.", errors);

  const after: PhoneLineSettings = {
    forwardEnabled,
    forwardTo,
    ringSeconds,
    voicemailEnabled: on(raw.voicemailEnabled),
    greeting,
    greetingIsSample: greeting === SAMPLE_GREETING || !on(raw.greetingApproved),
    transcribe: on(raw.transcribe),
    textBackEnabled: on(raw.textBackEnabled),
    textBackMessage,
    textBackIsSample: textBackMessage === SAMPLE_TEXT_BACK || !on(raw.textBackApproved),
    textBackWindowHours,
  };
  await tx
    .update(organizations)
    .set({ settings: { ...org.settings, phoneLine: after } })
    .where(eq(organizations.id, v.orgId));
  const changed = (Object.keys(after) as (keyof PhoneLineSettings)[]).filter((k) => before[k] !== after[k]);
  await audit(tx, { orgId: v.orgId, actorUserId: v.userId, actorRole: v.role }, "voice.settings_update", "organization", v.orgId, {
    summary: changed.length ? `Phone line settings saved (${changed.join(", ")})` : "Phone line settings saved (no changes)",
    before,
    after,
  });
  return after;
}

// ---------------------------------------------------------------------------
// Provider configuration (env names only; values never leave the server)
// ---------------------------------------------------------------------------

/** The phone line uses the same Twilio account as texting: SMS_ACCOUNT_SID and SMS_AUTH_TOKEN. */
export function voiceConfig(): { configured: boolean; missing: string[] } {
  const missing = ["SMS_ACCOUNT_SID", "SMS_AUTH_TOKEN"].filter((k) => !process.env[k]);
  return { configured: missing.length === 0, missing };
}

export const VOICE_HOOKS = ["incoming", "dial-result", "recording", "transcription", "status"] as const;
export type VoiceHook = (typeof VOICE_HOOKS)[number];

/** The public origin the provider calls. Signatures cover the full URL, so this must be exact. */
export function publicBase(): string {
  return (process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
}

export function voiceHookUrl(hook: VoiceHook, orgSlug: string | null | undefined, base = publicBase()): string {
  return `${base}/api/webhooks/voice/${hook}${orgSlug ? `?org=${encodeURIComponent(orgSlug)}` : ""}`;
}
