import { eq } from "drizzle-orm";
import type { Tx } from "@/db";
import { automationRules, messageTemplates, organizations, type AutomationTrigger } from "@/db/schema";
import { audit } from "@/lib/audit";
import { assertCan, type Viewer } from "@/lib/authz/policy";
import { SEEDED_AS_SAMPLE } from "@/lib/sample-text";

type Channel = "in_app" | "email" | "sms";
export type Starter = { trigger: AutomationTrigger; rule: string; channels: Channel[]; delay?: number; days?: number; task?: boolean; template: { name: string; channel: Channel; subject?: string; body: string } };

/** Ready-made wording for every trigger. Marked as sample until someone at the gym has read it. */
export const STARTERS: Starter[] = [
  { trigger: "session_cancelled", rule: "Notify families when a session is cancelled", channels: ["in_app", "email"], template: { name: "Session cancelled", channel: "email", subject: "Cancelled: {{session_title}}", body: "Hi {{guardian_first_name}}, {{session_title}} on {{session_time}} for {{athlete_first_name}} is cancelled. Any credit used has been returned. Thanks, {{org_name}}" } },
  { trigger: "session_changed", rule: "Notify families when a session changes", channels: ["in_app", "email"], template: { name: "Session changed", channel: "email", subject: "Updated: {{session_title}}", body: "Hi {{guardian_first_name}}, {{session_title}} for {{athlete_first_name}} has moved to {{session_time}}. Thanks, {{org_name}}" } },
  { trigger: "form_missing", rule: "Remind about missing forms after 3 days", channels: ["in_app", "email"], days: 3, template: { name: "Form reminder", channel: "email", subject: "Reminder: {{form_name}}", body: "Hi {{guardian_first_name}}, we still need {{form_name}} for {{athlete_first_name}} before their next session. Thanks, {{org_name}}" } },
  { trigger: "payment_failed", rule: "Payment failed follow-up", channels: ["in_app", "email"], days: 7, task: true, template: { name: "Payment failed", channel: "email", subject: "Payment issue on invoice {{invoice_number}}", body: "Hi {{recipient_first_name}}, a payment of {{invoice_amount}} for invoice {{invoice_number}} didn't go through. Please update your payment method in the family portal. Thanks, {{org_name}}" } },
  { trigger: "renewal_upcoming", rule: "Renewal heads-up 7 days out", channels: ["in_app", "email"], days: 7, template: { name: "Renewal reminder", channel: "email", subject: "{{athlete_first_name}}'s membership renews {{renewal_date}}", body: "Hi {{recipient_first_name}}, {{athlete_first_name}}'s membership renews on {{renewal_date}}. Reply with any questions. Thanks, {{org_name}}" } },
  { trigger: "membership_restart_upcoming", rule: "Membership restarts in 14 days", channels: ["in_app", "email"], days: 14, template: { name: "Membership restart", channel: "email", subject: "{{athlete_first_name}}'s membership restarts {{restart_date}}", body: "Hi {{recipient_first_name}}, {{athlete_first_name}}'s {{pause_kind}} ends soon and the membership restarts on {{restart_date}}. Reply here if anything has changed. Thanks, {{org_name}}" } },
  { trigger: "attendance_lapsed", rule: "Check in after 14 days without attendance", channels: ["in_app", "sms"], days: 14, task: true, template: { name: "We miss you", channel: "sms", body: "Hi {{guardian_first_name}}, we haven't seen {{athlete_first_name}} since {{last_attended_date}}. Want help booking the next session? Thanks, {{org_name}}" } },
  { trigger: "session_reminder", rule: "Remind families the day before a class", channels: ["in_app", "sms"], days: 1, template: { name: "Class reminder", channel: "sms", body: "Hi {{recipient_first_name}}, a reminder that {{athlete_first_name}} has {{session_title}} on {{session_time}}. Thanks, {{org_name}}" } },
  { trigger: "event_registered", rule: "Confirm a camp sign-up", channels: ["in_app", "email"], template: { name: "Camp sign-up received", channel: "email", subject: "{{event_name}} sign-up for {{athlete_first_name}}", body: "Hi {{recipient_first_name}}, we got your {{event_name}} sign-up for {{athlete_first_name}}. It starts {{event_start}}. {{payment_status}} Details: {{event_link}} Thanks, {{org_name}}" } },
  { trigger: "event_payment_due", rule: "Camp payment due tomorrow", channels: ["in_app", "email"], days: 1, template: { name: "Camp payment due", channel: "email", subject: "{{event_name}}: pay by {{pay_by}}", body: "Hi {{recipient_first_name}}, the {{event_name}} spot for {{athlete_first_name}} is held until {{pay_by}}. Pay {{invoice_amount}} by then to keep it: {{event_link}} Thanks, {{org_name}}" } },
  { trigger: "event_spot_offered", rule: "Tell a family their waitlist spot opened", channels: ["in_app", "sms"], template: { name: "Waitlist spot offered", channel: "sms", body: "Hi {{recipient_first_name}}, a {{event_name}} spot opened for {{athlete_first_name}}. Take it by {{offer_expires}}: {{event_link}} Thanks, {{org_name}}" } },
  { trigger: "lead_created", rule: "Thank new inquiries", channels: ["email"], delay: 5, template: { name: "New inquiry thank-you", channel: "email", subject: "Thanks for reaching out to {{org_name}}", body: "Hi {{recipient_first_name}}, thanks for asking about training for {{lead_first_name}}. A coach will reach out within one business day to set up an assessment. Thanks, {{org_name}}" } },
  { trigger: "assessment_completed", rule: "Assessment follow-up", channels: ["in_app", "email"], delay: 60, task: true, template: { name: "Assessment follow-up", channel: "email", subject: "Next steps after {{athlete_first_name}}'s assessment", body: "Hi {{recipient_first_name}}, thanks for coming in for {{session_title}}. We'll send {{athlete_first_name}}'s recommended plan shortly. Thanks, {{org_name}}" } },
];

/** Adds the starters for triggers that have no rule yet. Every rule starts off, every wording starts as sample. */
export async function insertStarters(tx: Tx, orgId: string, demo = false) {
  const have = new Set((await tx.select({ t: automationRules.trigger }).from(automationRules).where(eq(automationRules.orgId, orgId))).map((r) => r.t));
  const keys = new Set((await tx.select({ k: messageTemplates.key }).from(messageTemplates).where(eq(messageTemplates.orgId, orgId))).map((r) => r.k));
  let added = 0;
  for (const s of STARTERS) {
    if (have.has(s.trigger)) continue;
    let key: string = s.trigger;
    for (let i = 2; keys.has(key); i++) key = `${s.trigger}_${i}`;
    const t = s.template;
    const [tpl] = await tx
      .insert(messageTemplates)
      .values({ orgId, key, name: demo ? `${t.name} (SAMPLE)` : t.name, channel: t.channel, subject: t.subject ?? null, body: demo ? `SAMPLE TEXT: ${t.body}` : t.body, isSample: SEEDED_AS_SAMPLE })
      .returning({ id: messageTemplates.id });
    await tx.insert(automationRules).values({ orgId, name: s.rule, trigger: s.trigger, templateId: tpl.id, channels: s.channels, delayMinutes: s.delay ?? 0, createTask: !!s.task, conditions: s.days ? { days: s.days } : {}, enabled: false });
    added++;
  }
  return added;
}

export async function addStarters(tx: Tx, v: Viewer) {
  assertCan(v, "crm.manage");
  // Two people pressing the button together add one set.
  await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, v.orgId)).for("update");
  const added = await insertStarters(tx, v.orgId);
  if (added) await audit(tx, { orgId: v.orgId, actorUserId: v.userId, actorRole: v.role }, "automation.starters_added", "automation_rule", null, { summary: `Added ${added} starter message rules, all off` });
  return added;
}
