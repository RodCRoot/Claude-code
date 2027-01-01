/**
 * Caller ID checks for the phone line. Pure functions, no I/O.
 *
 * The hub only texts back North American numbers (+1 and ten digits). It cannot tell a mobile from
 * a landline without a paid lookup, so "plausible" here means: a real-looking +1 number that is not
 * toll-free, not premium-rate, and not one of the placeholders carriers send for a hidden caller ID.
 */

/** Placeholder caller IDs sent when the caller hid their number (letters spelled on a keypad). */
const HIDDEN_PLACEHOLDERS = new Set([
  "266696687", // ANONYMOUS
  "7378742833", // RESTRICTED
  "2562533", // BLOCKED
  "8656696", // UNKNOWN
  "86282452253", // UNAVAILABLE
]);

const NO_TEXT_AREA_CODES = new Set(["800", "833", "844", "855", "866", "877", "888", "900", "976"]);

export type CallerId = { ok: true; e164: string } | { ok: false; reason: string };

/** Turns what the provider sent as `From` into a textable +1XXXXXXXXXX number, or says why not. */
export function parseCallerId(raw: string | null | undefined): CallerId {
  const v = (raw ?? "").trim();
  if (!v) return { ok: false, reason: "The caller's number was not sent" };
  const digits = v.replace(/\D/g, "");
  if (/[a-z]/i.test(v) || HIDDEN_PLACEHOLDERS.has(digits)) return { ok: false, reason: "The caller hid their number" };
  if (!/^\+?[\d\s().-]+$/.test(v)) return { ok: false, reason: "The caller's number is not a phone number" };
  const national = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits.length === 10 && !v.startsWith("+") ? digits : null;
  if (!national) return { ok: false, reason: "Not a United States or Canada number, so it is not texted" };
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(national)) return { ok: false, reason: "The caller's number is not a valid phone number" };
  if (NO_TEXT_AREA_CODES.has(national.slice(0, 3))) return { ok: false, reason: "Toll-free and premium numbers are not texted" };
  return { ok: true, e164: `+1${national}` };
}

/** A number an owner typed for "forward calls to". Returns +1XXXXXXXXXX or null. */
export function parseForwardTo(raw: string | null | undefined): string | null {
  const r = parseCallerId(raw);
  return r.ok ? r.e164 : null;
}

/** "+18125550101" as "(812) 555-0101"; anything else is returned as given. */
export function prettyNumber(v: string | null | undefined): string {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(v ?? "");
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : (v ?? "").trim() || "Hidden number";
}
