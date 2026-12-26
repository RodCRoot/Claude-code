import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "@/db";
import { organizations, users } from "@/db/schema";
import { audit } from "@/lib/audit";
import { UserError } from "@/lib/actions";
import { newToken, sha256 } from "./session";

const INVITE_HOURS = 72;

/**
 * First-run setup for a staging/production database: creates the organization and its owner
 * login as an INVITE (no password is ever chosen or printed by the operator; the owner sets it
 * on /invite/<token>). Refuses once any organization exists, so it can't be used to add a
 * second owner or take over an existing install.
 *
 * One exception: when the only organization's owner never opened their invite and it has run out,
 * the same owner gets a new one (see `reissueLapsedOwnerInvite`). Otherwise nobody could sign in.
 */
export async function bootstrapOwner(tx: Tx, raw: unknown) {
  const input = z
    .object({
      orgName: z.string().trim().min(2).max(120),
      slug: z
        .string()
        .trim()
        .toLowerCase()
        .regex(/^[a-z0-9][a-z0-9-]{1,48}$/, "slug: lowercase letters, digits, dashes"),
      email: z.string().trim().email(),
      displayName: z.string().trim().min(1).max(100),
    })
    .parse(raw);
  // Serialize concurrent bootstraps, then check emptiness inside the lock.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('teamwork-hub:bootstrap-owner'))`);
  const [{ n }] = (await tx.execute(sql`select count(*)::int as n from organizations`)).rows as { n: number }[];
  if (n === 1) {
    const [only] = await tx.select({ id: organizations.id }).from(organizations);
    const again = await reissueLapsedOwnerInvite(tx, only.id, input.email);
    if (again) return again;
  }
  if (n > 0) throw new UserError("An organization already exists — bootstrap only runs on an empty database. Invite more users from Settings → Users.");
  const [org] = await tx.insert(organizations).values({ name: input.orgName, slug: input.slug, isDemo: false }).returning();
  const token = newToken();
  const [owner] = await tx
    .insert(users)
    .values({
      orgId: org.id,
      email: input.email,
      role: "owner",
      displayName: input.displayName,
      inviteTokenHash: sha256(token),
      inviteExpiresAt: new Date(Date.now() + INVITE_HOURS * 3600_000),
    })
    .returning();
  await audit(tx, { orgId: org.id, actorUserId: null, actorRole: "system" }, "org.bootstrap", "organization", org.id, {
    summary: `Organization created with owner invite for ${input.email}`,
  });
  return { orgId: org.id, userId: owner.id, token, expiresInHours: INVITE_HOURS, reissued: false };
}

/**
 * A new invite for an owner whose first one ran out unused. Returns null, changing nothing, unless
 * all of this holds: nobody in the organization has ever set a password, the login is the owner's
 * and active, the email is the same one, and the earlier invite has expired. So it can neither
 * reset a password in use nor cancel a link that still works.
 */
export async function reissueLapsedOwnerInvite(tx: Tx, orgId: string, email: string) {
  const [inUse] = await tx.select({ id: users.id }).from(users).where(and(eq(users.orgId, orgId), isNotNull(users.passwordHash))).limit(1);
  if (inUse) return null;
  const token = newToken();
  const [owner] = await tx
    .update(users)
    .set({ inviteTokenHash: sha256(token), inviteExpiresAt: new Date(Date.now() + INVITE_HOURS * 3600_000) })
    .where(
      and(
        eq(users.orgId, orgId),
        eq(users.role, "owner"),
        isNull(users.disabledAt),
        sql`lower(${users.email}) = ${email.toLowerCase()}`,
        sql`${users.inviteExpiresAt} <= now()`,
      ),
    )
    .returning({ id: users.id });
  if (!owner) return null;
  await audit(tx, { orgId, actorUserId: null, actorRole: "system" }, "org.bootstrap_reinvite", "user", owner.id, {
    summary: "New owner invite issued: the first one ran out unused",
  });
  return { orgId, userId: owner.id, token, expiresInHours: INVITE_HOURS, reissued: true };
}
