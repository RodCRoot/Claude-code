import { db } from "@/db";
import { deviceJson, deviceServerError } from "@/lib/anywhere/device-http";
import { deviceFromRequest } from "@/lib/anywhere/device-route";
import { deviceMe } from "@/lib/anywhere/devices";

/** GET /api/devices/me: who this phone is connected for, and what the Hub last received. See docs/DEVICE-API.md. */
export async function GET(req: Request) {
  try {
    const auth = await deviceFromRequest(req);
    if (!auth.ok) return auth.response;
    const me = await deviceMe(db, auth.conn);
    return deviceJson({
      athleteFirstName: me.athleteFirstName,
      organizationName: me.organizationName,
      provider: me.provider,
      deviceLabel: me.deviceLabel,
      syncEnabled: me.syncEnabled,
      lastSyncAt: me.lastSyncAt?.toISOString() ?? null,
      newestWorkoutEndedAt: me.newestWorkoutEndedAt?.toISOString() ?? null,
      newestWorkoutReceivedAt: me.newestWorkoutReceivedAt?.toISOString() ?? null,
      serverTime: me.serverTime.toISOString(),
    });
  } catch (e) {
    return deviceServerError(e, "/api/devices/me");
  }
}
