import type { HubWorkout, WorkoutsRequest } from './hubClient';

/** The Hub's limits for one request (contract, sections 6 and 10). */
export const MAX_ITEMS_PER_REQUEST = 100;
export const MAX_BODY_BYTES = 262_144;
/** Stay well under the Hub's limit: the count below is of UTF-8 bytes of the JSON this app builds. */
export const BODY_BYTE_BUDGET = 200_000;

/** UTF-8 length of a string, without TextEncoder (not on every JavaScript engine the app runs on). */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

export const sortOldestFirst = (workouts: readonly HubWorkout[]): HubWorkout[] =>
  [...workouts].sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : a.externalId < b.externalId ? -1 : a.externalId > b.externalId ? 1 : 0));

/**
 * Split what there is to send into requests the Hub accepts: at most 100 workouts and at most
 * 100 deleted ids each, and a body comfortably under the size limit. Workouts keep their order
 * (the caller sorts them oldest first). Deleted ids ride along with the workouts, 100 at a time.
 * Nothing to send gives no requests.
 */
export function buildRequests(workouts: readonly HubWorkout[], deletedIds: readonly string[]): WorkoutsRequest[] {
  const workoutChunks: HubWorkout[][] = [];
  let current: HubWorkout[] = [];
  let currentBytes = 0;
  // Room kept for the ids that share the request: 100 ids of up to 128 characters, quoted and separated.
  const reservedForDeleted = MAX_ITEMS_PER_REQUEST * 131 + 64;
  for (const workout of workouts) {
    const size = utf8Length(JSON.stringify(workout)) + 1;
    if (current.length > 0 && (current.length >= MAX_ITEMS_PER_REQUEST || currentBytes + size > BODY_BYTE_BUDGET - reservedForDeleted)) {
      workoutChunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(workout);
    currentBytes += size;
  }
  if (current.length > 0) workoutChunks.push(current);

  const deletedChunks: string[][] = [];
  for (let i = 0; i < deletedIds.length; i += MAX_ITEMS_PER_REQUEST) deletedChunks.push(deletedIds.slice(i, i + MAX_ITEMS_PER_REQUEST));

  const requests: WorkoutsRequest[] = [];
  const count = Math.max(workoutChunks.length, deletedChunks.length);
  for (let i = 0; i < count; i++) {
    const request: WorkoutsRequest = {};
    const w = workoutChunks[i];
    const d = deletedChunks[i];
    if (w) request.workouts = w;
    if (d) request.deleted = d;
    requests.push(request);
  }
  return requests;
}
