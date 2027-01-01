import { db } from "@/db";
import { deviceError, deviceJson, deviceServerError, readJsonBody } from "@/lib/anywhere/device-http";
import { ingestWorkouts } from "@/lib/anywhere/device-ingest";
import { deviceFromRequest } from "@/lib/anywhere/device-route";

/**
 * POST /api/devices/workouts: a batch of workout summaries (and ids deleted on the phone).
 * Idempotent per workout; per-item results. See docs/DEVICE-API.md.
 */
export async function POST(req: Request) {
  try {
    const auth = await deviceFromRequest(req);
    if (!auth.ok) return auth.response;
    const body = await readJsonBody(req);
    if (!body.ok) return deviceError(body.error);
    const out = await db.transaction((tx) => ingestWorkouts(tx, auth.conn, body.value));
    if (!out.ok) return deviceError(out.error);
    return deviceJson({ results: out.results, deleted: out.deleted, counts: out.counts, serverTime: out.serverTime.toISOString() });
  } catch (e) {
    return deviceServerError(e, "/api/devices/workouts");
  }
}
