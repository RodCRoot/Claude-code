/** TwiML (the XML a voice webhook answers with). Pure string builders; every value is escaped. */

export const xml = (v: string | number) =>
  String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

const doc = (inner: string) => `<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`;

export const twimlEmpty = () => doc("");
export const twimlHangup = () => doc("<Hangup/>");

/** Ring one number. When the ringing ends, the provider asks `actionUrl` what to do next. */
export function twimlDial(o: { to: string; timeoutSeconds: number; actionUrl: string; legStatusUrl: string }) {
  return doc(
    `<Dial timeout="${xml(o.timeoutSeconds)}" answerOnBridge="true" action="${xml(o.actionUrl)}" method="POST">` +
      `<Number statusCallback="${xml(o.legStatusUrl)}" statusCallbackEvent="answered" statusCallbackMethod="POST">${xml(o.to)}</Number>` +
      `</Dial>`,
  );
}

/** Speak the greeting, then record. `recordingUrl` is called when the recording is ready and answers with a hang-up. */
export function twimlVoicemail(o: { greeting: string; maxSeconds: number; recordingUrl: string; transcriptionUrl: string | null }) {
  const transcribe = o.transcriptionUrl ? ` transcribe="true" transcribeCallback="${xml(o.transcriptionUrl)}"` : "";
  return doc(
    `<Say>${xml(o.greeting)}</Say>` +
      `<Record maxLength="${xml(o.maxSeconds)}" playBeep="true" action="${xml(o.recordingUrl)}" method="POST" recordingStatusCallback="${xml(o.recordingUrl)}" recordingStatusCallbackMethod="POST"${transcribe}/>` +
      `<Hangup/>`,
  );
}

export function twimlSayAndHangup(text: string) {
  return doc(`<Say>${xml(text)}</Say><Hangup/>`);
}
