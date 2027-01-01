import { db } from "@/db";
import { DEVICE_RATE, clientKey, deviceError, deviceJson, deviceLimiters, deviceServerError, readJsonBody, retryAfter } from "@/lib/anywhere/device-http";
import { hashPairingCode, pairDevice, pairInput } from "@/lib/anywhere/devices";

/**
 * POST /api/devices/pair: trade a one-time pairing code for a device token.
 * No session and no token: the code is the only proof. See docs/DEVICE-API.md.
 */
export async function POST(req: Request) {
  const limits = deviceLimiters();
  try {
    if (!limits.pairPerClient.check(clientKey(req))) return deviceError("rate_limited", retryAfter(DEVICE_RATE.pairPerClient.windowMs));
    const body = await readJsonBody(req, 4096);
    if (!body.ok) return deviceError(body.error);
    const input = pairInput.safeParse(body.value);
    if (!input.success) return deviceError("invalid_request");
    // By the hash, so the code itself is never a key in memory.
    if (!limits.pairPerCode.check(hashPairingCode(input.data.code))) return deviceError("rate_limited", retryAfter(DEVICE_RATE.pairPerCode.windowMs));
    const result = await db.transaction((tx) => pairDevice(tx, input.data));
    if (!result.ok) {
      if (result.error === "invalid_code" && !limits.pairFailuresGlobal.check("all")) return deviceError("rate_limited", retryAfter(DEVICE_RATE.pairFailuresGlobal.windowMs));
      return deviceError(result.error);
    }
    return deviceJson({ token: result.token, connectionId: result.connectionId, athleteFirstName: result.athleteFirstName, organizationName: result.organizationName, provider: result.provider }, 201);
  } catch (e) {
    return deviceServerError(e, "/api/devices/pair");
  }
}
