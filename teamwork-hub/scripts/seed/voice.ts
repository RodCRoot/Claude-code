import { and, eq } from "drizzle-orm";
import { leads, phoneCalls } from "../../src/db/schema";
import type { SeedCtx } from "./context";

/**
 * A few synthetic calls so the Calls list is not empty in the demo. Every number is in the
 * fictional 555-01xx range, every row is flagged is_demo, the recording id is made up (there is no
 * audio anywhere) and the transcript is sample text. No text message is created for them.
 */
export async function seedVoiceDemo(ctx: SeedCtx) {
  const { tx, orgId } = ctx;
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000);
  const [lead] = await tx
    .select({ id: leads.id, personId: leads.personId })
    .from(leads)
    .where(and(eq(leads.orgId, orgId), eq(leads.id, ctx.extra.crm?.lead_new_adult ?? "00000000-0000-0000-0000-000000000000")));
  const off = { textBackStatus: "skipped" as const, textBackReason: "The missed-call text is turned off" };
  await tx.insert(phoneCalls).values([
    {
      orgId,
      callSid: `CAdemo${"1".repeat(28)}`,
      fromNumber: "+18125550101",
      fromKey: "+18125550101",
      toNumber: "+18125550100",
      matchedPersonId: ctx.people.alex_parker,
      outcome: "voicemail",
      startedAt: ago(2),
      endedAt: ago(2),
      forwardedTo: "+18125550190",
      dialStatus: "no-answer",
      recordingSid: `RE${"0".repeat(32)}`,
      recordingDurationSeconds: 23,
      transcript: "Hi, this is Alex. Maya has a tournament on Saturday, can she move to the Thursday session? Thanks. (sample)",
      ...off,
      isDemo: true,
    },
    {
      orgId,
      callSid: `CAdemo${"2".repeat(28)}`,
      fromNumber: "+18125550142",
      fromKey: "+18125550142",
      toNumber: "+18125550100",
      matchNote: "No one on file has this number",
      outcome: "missed",
      startedAt: ago(26),
      endedAt: ago(26),
      forwardedTo: "+18125550190",
      dialStatus: "no-answer",
      ...off,
      isDemo: true,
    },
    {
      orgId,
      callSid: `CAdemo${"3".repeat(28)}`,
      fromNumber: "anonymous",
      toNumber: "+18125550100",
      matchNote: "The caller hid their number",
      outcome: "missed",
      startedAt: ago(30),
      endedAt: ago(30),
      forwardedTo: "+18125550190",
      dialStatus: "busy",
      textBackStatus: "skipped",
      textBackReason: "The caller hid their number",
      isDemo: true,
    },
    {
      orgId,
      callSid: `CAdemo${"4".repeat(28)}`,
      fromNumber: "+18125550177",
      fromKey: "+18125550177",
      toNumber: "+18125550100",
      matchedPersonId: lead?.personId ?? null,
      matchedLeadId: lead?.id ?? null,
      matchNote: lead ? null : "No one on file has this number",
      outcome: "voicemail",
      startedAt: ago(72),
      endedAt: ago(72),
      forwardedTo: "+18125550190",
      dialStatus: "no-answer",
      recordingSid: `RE${"1".repeat(32)}`,
      recordingDurationSeconds: 41,
      ...off,
      handledByUserId: ctx.users.erin,
      handledAt: ago(70),
      isDemo: true,
    },
    {
      orgId,
      callSid: `CAdemo${"5".repeat(28)}`,
      fromNumber: "+18125550102",
      fromKey: "+18125550102",
      toNumber: "+18125550100",
      matchedPersonId: ctx.people.jordan_parker,
      outcome: "answered",
      startedAt: ago(50),
      endedAt: ago(50),
      forwardedTo: "+18125550190",
      dialStatus: "completed",
      isDemo: true,
    },
  ]);
}
