import { db } from "@/db";
import { deviceJson, deviceServerError } from "@/lib/anywhere/device-http";
import { deviceFromRequest } from "@/lib/anywhere/device-route";
import { unpairDevice } from "@/lib/anywhere/devices";

/** POST /api/devices/unpair: the phone ends its own connection. The token stops working at once; workouts already received are kept. See docs/DEVICE-API.md. */
export async function POST(req: Request) {
  try {
    const auth = await deviceFromRequest(req);
    if (!auth.ok) return auth.response;
    await db.transaction((tx) => unpairDevice(tx, auth.conn));
    return deviceJson({ ok: true });
  } catch (e) {
    return deviceServerError(e, "/api/devices/unpair");
  }
}
