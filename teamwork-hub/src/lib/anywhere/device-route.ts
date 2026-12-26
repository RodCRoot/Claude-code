import "server-only";
import { db } from "@/db";
import { DEVICE_RATE, bearerToken, clientKey, deviceError, deviceLimiters, retryAfter } from "./device-http";
import { authenticateDevice, type DeviceConnection } from "./devices";

/**
 * Authenticate one phone request: rate limits first, then the bearer token. Returns the
 * connection, or the response to send back. An unknown token and a revoked one get the same 401.
 */
export async function deviceFromRequest(req: Request): Promise<{ ok: true; conn: DeviceConnection } | { ok: false; response: Response }> {
  const limits = deviceLimiters();
  const client = clientKey(req);
  if (!limits.authedPerClient.check(client)) return { ok: false, response: deviceError("rate_limited", retryAfter(DEVICE_RATE.authedPerClient.windowMs)) };
  const conn = await authenticateDevice(db, bearerToken(req));
  if (!conn) {
    if (!limits.badTokenPerClient.check(client)) return { ok: false, response: deviceError("rate_limited", retryAfter(DEVICE_RATE.badTokenPerClient.windowMs)) };
    return { ok: false, response: deviceError("unauthorized") };
  }
  if (!limits.perToken.check(conn.id)) return { ok: false, response: deviceError("rate_limited", retryAfter(DEVICE_RATE.perToken.windowMs)) };
  return { ok: true, conn };
}
