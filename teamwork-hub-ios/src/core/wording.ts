import type { PairingLinkResult, CodeResult, HubAddressResult } from './pairingLink';
import type { PairRefusal } from './session';
import { CLOCK_TOLERANCE_MS, FIRST_SYNC_DAYS } from './syncEngine';
import type { SyncState } from './syncState';

/**
 * Every sentence the app shows, in one place, written for a parent or a 13-year-old.
 * Nothing here gives a medical opinion: the app moves workout summaries and says so.
 */

export const APP_NAME = 'Teamwork Sync';

export const TITLES = {
  notConnected: 'Connect this phone',
  connected: 'Teamwork Sync',
};

export const STARTING = 'Opening…';
export const STORAGE_NOT_READY = 'This app could not read its saved settings. Unlock the phone, close the app and open it again.';

export const INTRO = {
  what: 'This app sends a short summary of each workout in Apple Health on this phone to your gym\'s Teamwork Hub. Workouts from an Apple Watch are included, because the watch saves them to this phone.',
  reads:
    'It reads workouts only: the type of workout, when it started and ended, how long it lasted, average and highest heart rate, active calories and distance. It does not read sleep, steps, weight, location or anything else, and it never changes anything in Apple Health.',
  how: 'To connect, sign in to the Hub in a web browser, open On Your Own, then Watch, and make a pairing code. Point the iPhone Camera at the square picture on that page, or type the code here.',
};

export const FIELDS = {
  code: { label: 'Pairing code', hint: 'Eight letters and numbers, like ABCD-EFGH. It works once, for 10 minutes.' },
  hub: { label: 'Hub address', hint: 'The web address of your gym\'s Hub, like hub.example. It must be a secure (https) address.' },
  phoneName: { label: 'Name for this phone', hint: 'Shown on the Hub\'s Watch page so your family can tell phones apart. For example: iPhone.' },
};

export const BUTTONS = {
  connect: 'Connect',
  connecting: 'Connecting…',
  cancel: 'Cancel',
  continue: 'Continue',
  syncNow: 'Sync now',
  syncing: 'Syncing…',
  disconnect: 'Disconnect',
  ok: 'OK',
  useAnotherCode: 'Type a different code or address',
};

/** Shown instead of the address field when a scanned link supplied the address. */
export function fromLink(host: string): string {
  return `The code and the Hub address came from the picture you scanned. Hub address: ${host}.`;
}

export const WHAT_IS_SENT_TITLE = 'What this app reads and sends';
export const HOW_TO_CONNECT_TITLE = 'How to connect';

export function confirmConnect(host: string): { title: string; message: string } {
  return {
    title: `Connect to ${host}?`,
    message: `Workout summaries from this phone will be sent to ${host}. Only continue if this is your gym's Hub address.`,
  };
}

export function codeProblem(result: Extract<CodeResult, { ok: false }>): string {
  switch (result.reason) {
    case 'empty':
      return 'Type the pairing code from the Hub\'s Watch page.';
    case 'wrong_length':
      return 'A pairing code has 8 letters and numbers, like ABCD-EFGH.';
    case 'wrong_characters':
      return 'Pairing codes never use the letters I, L, O or U, or the numbers 0 or 1. Check the code against the Hub\'s page.';
  }
}

export function hubProblem(result: Extract<HubAddressResult, { ok: false }>): string {
  switch (result.reason) {
    case 'empty':
      return 'Type the web address of your gym\'s Hub.';
    case 'not_https':
      return 'The Hub address must start with https://. This app does not send workouts to an address that is not secure.';
    case 'invalid':
      return 'That does not look like a Hub address. It should look like hub.example.';
  }
}

/** A pairing link the app was opened with but cannot use. Null for a link that is not a pairing link at all. */
export function linkProblem(result: Extract<PairingLinkResult, { ok: false }>): string | null {
  switch (result.reason) {
    case 'not_a_pairing_link':
      return null;
    case 'hub_not_https':
      return 'That link points to an address that is not secure (not https), so this app will not use it. Make a new code on your gym\'s Hub.';
    case 'missing_code':
    case 'missing_hub':
    case 'code_invalid':
    case 'hub_invalid':
      return 'That link is not a complete pairing link. Make a new code on the Hub\'s Watch page and scan it again, or type the code and the Hub address here.';
  }
}

const minutes = (seconds: number) => Math.max(1, Math.ceil(seconds / 60));
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

export function pairProblem(reason: PairRefusal, host: string, retryAfterSeconds: number | null): string {
  switch (reason) {
    case 'invalid_code':
      return 'The Hub did not accept that code. A code works once, for 10 minutes. Make a new code on the Hub\'s Watch page and try again.';
    case 'not_enabled':
      return 'Your gym has not turned on watch connections yet. Ask the gym, then try again. The same code still works if it is less than 10 minutes old.';
    case 'too_many_devices':
      return 'Three phones are already connected for this athlete. Disconnect one on the Hub\'s Watch page, then make a new code.';
    case 'rate_limited': {
      const wait = retryAfterSeconds === null ? 'a few minutes' : `${minutes(retryAfterSeconds)} ${plural(minutes(retryAfterSeconds), 'minute', 'minutes')}`;
      return `Too many tries. Wait ${wait}, then try again.`;
    }
    case 'unreachable':
      return `Could not reach ${host}. Check the address and your internet connection, then try again. If it keeps failing, make a new code.`;
    case 'server_error':
    case 'unexpected':
      return `${host} could not connect this phone just now. Try again in a minute. If it keeps happening, make a new code or tell your gym.`;
  }
}

export const ALREADY_CONNECTED = 'This phone is already connected. To connect it again or for someone else, disconnect first.';

export const ENDED_BY_HUB =
  'This phone is no longer connected. It was disconnected on the Hub, so it has stopped sending workouts. To connect again, make a new code on the Hub\'s Watch page.';

export const DISCONNECTED_HUB_NOT_TOLD =
  'This phone has stopped sending workouts. The Hub could not be reached, so its Watch page may still list this phone. You can remove it there.';

export const DISCONNECT_CONFIRM = {
  title: 'Disconnect this phone?',
  message:
    'New workouts will stop being sent. Workouts already on the Hub stay there. To delete them, use "Disconnect and delete watch data" on the Hub\'s Watch page.',
};

export function connectedFor(profile: SyncState['profile']): string {
  if (!profile) return 'Connected';
  return `Connected for ${profile.athleteFirstName} at ${profile.organizationName}`;
}

export const HEALTH_INTRO = {
  title: 'Allow reading workouts',
  body: [
    'Next, your iPhone will ask what this app may read from Apple Health.',
    'Turn on all six items: Workouts, Heart Rate, Active Energy, Walking + Running Distance, Cycling Distance and Swimming Distance. Then tap Allow.',
    'The app uses them for one thing: the summary of each workout it sends to the Hub. It never adds or changes anything in Apple Health.',
  ],
};

export const HEALTH_ASK_FAILED = 'The question about Apple Health could not be shown. Tap Continue to try again.';

export const HEALTH_NOT_AVAILABLE = 'Apple Health is not available on this device, so there are no workouts to send.';

export const WHERE_TO_CHECK_PERMISSION =
  'To check what this app may read: open the Health app, tap your picture or initials at the top, tap Apps, then Teamwork Sync, and turn on every item.';

export type Tone = 'plain' | 'attention';
export interface StatusLine {
  id: 'last_sync' | 'sent' | 'not_accepted' | 'paused' | 'problem' | 'clock' | 'held' | 'no_workouts' | 'needs_permission';
  tone: Tone;
  text: string;
}

/** Turns a saved time into words for the person ("today at 4:05 PM"). Supplied by the screen. */
export type TimeFormatter = (isoTime: string) => string;

/**
 * What the connected screen says. Pure: the same state always gives the same lines.
 */
export function statusLines(state: SyncState, formatTime: TimeFormatter): StatusLine[] {
  const lines: StatusLine[] = [];

  if (!state.syncEnabled) {
    lines.push({
      id: 'paused',
      tone: 'attention',
      text: 'Paused by the gym. Your gym has turned off watch connections for now, so nothing is being sent. This phone stays connected, and sending starts again when the gym turns it back on.',
    });
  }

  if (!state.healthAsked) {
    lines.push({ id: 'needs_permission', tone: 'attention', text: 'This app has not asked to read workouts yet. Tap Continue below.' });
  }

  lines.push({
    id: 'last_sync',
    tone: 'plain',
    text: state.lastSuccessAt === null ? 'Last sync: none yet.' : `Last sync: ${formatTime(state.lastSuccessAt)}.`,
  });

  const counts = state.lastSuccessCounts;
  if (counts !== null) {
    lines.push({ id: 'sent', tone: 'plain', text: `Workouts sent in the last sync: ${counts.sent}.` });
    if (counts.rejected > 0) {
      lines.push({
        id: 'not_accepted',
        tone: 'attention',
        text: `${counts.rejected} of them ${plural(counts.rejected, 'was', 'were')} not accepted by the Hub (for example a workout older than 90 days). ${plural(counts.rejected, 'It', 'They')} will not be sent again.`,
      });
    }
  }

  if (state.problem !== null && state.syncEnabled) {
    const again = state.notBefore !== null ? ` It will try again after ${formatTime(state.notBefore)}, the next time the app runs.` : '';
    const text =
      state.problem === 'unreachable'
        ? `Cannot reach the Hub right now. Nothing is lost: workouts stay on this phone until they are sent.${again}`
        : state.problem === 'rate_limited'
          ? `The Hub asked this app to wait before sending more.${again}`
          : state.problem === 'health_unavailable'
            ? 'Could not read Apple Health just now. This can happen while the phone is locked. Open this app and tap Sync now.'
            : `The Hub could not take the workouts just now. Nothing is lost.${again}`;
    lines.push({ id: 'problem', tone: 'attention', text });
  }

  if (state.clockAheadSeconds * 1000 > CLOCK_TOLERANCE_MS) {
    lines.push({
      id: 'clock',
      tone: 'attention',
      text: `This phone's clock is about ${minutes(state.clockAheadSeconds)} minutes ahead of the Hub's. A workout that has just ended waits until the Hub's clock catches up. To fix the clock: Settings, General, Date & Time, then turn on Set Automatically.`,
    });
  }
  if (state.heldBack > 0) {
    lines.push({
      id: 'held',
      tone: 'plain',
      text: `${state.heldBack} ${plural(state.heldBack, 'workout is', 'workouts are')} waiting for the Hub's clock and will be sent later.`,
    });
  }

  if (state.healthAsked && state.syncEnabled && state.lastSuccessAt !== null && !state.everFoundWorkouts) {
    lines.push({
      id: 'no_workouts',
      tone: 'attention',
      text: `No workouts were found from the last ${FIRST_SYNC_DAYS} days. If you have recorded some, this app may not be allowed to read them. Apple does not tell an app whether reading is allowed, so it cannot check for you. ${WHERE_TO_CHECK_PERMISSION}`,
    });
  }
  return lines;
}

export const BACKGROUND_NOTE =
  'After a workout ends, your iPhone usually wakes this app to send it. Your iPhone decides when, and it can take a while. Opening this app always sends what is waiting.';

/** Read aloud by VoiceOver after "Sync now" finishes. */
export function syncedAnnouncement(sent: number): string {
  return `Sync finished. ${sent} ${plural(sent, 'workout', 'workouts')} sent.`;
}

export function waitingMessage(until: string, formatTime: TimeFormatter): string {
  return `The Hub asked this app to wait. You can sync again after ${formatTime(until)}.`;
}
