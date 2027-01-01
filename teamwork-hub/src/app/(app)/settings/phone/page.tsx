import Link from "next/link";
import { db } from "@/db";
import { ActionForm, SubmitButton } from "@/components/forms";
import { SettingsTabs } from "@/components/settings-tabs";
import { Badge, Callout, Card, CardBody, CardHeader, Field, Input, NotConfigured, PageHeader, Textarea } from "@/components/ui";
import { requireCap } from "@/lib/auth/viewer";
import { smsConfig } from "@/lib/messaging/channels/sms";
import { prettyNumber } from "@/lib/voice/numbers";
import { fillOrgName, GREETING_MAX, phoneLineSettings, publicBase, RING_SECONDS, TEXT_BACK_MAX, VOICEMAIL_MAX_SECONDS, voiceConfig, voiceHookUrl, WINDOW_HOURS } from "@/lib/voice/settings";
import { savePhoneLineAction } from "./actions";

export const metadata = { title: "Phone line" };

function Check({ name, label, hint, checked }: { name: string; label: string; hint?: string; checked: boolean }) {
  return (
    <label className="flex min-h-11 items-start gap-2 text-sm">
      <input type="checkbox" name={name} defaultChecked={checked} className="mt-1 size-4" />
      <span>
        <span className="font-medium">{label}</span>
        {hint ? <span className="block text-xs text-ink-3">{hint}</span> : null}
      </span>
    </label>
  );
}

const Sample = ({ on }: { on: boolean }) => (on ? <Badge variant="yellow">Sample text</Badge> : <Badge variant="green">Your own wording</Badge>);

export default async function PhoneLineSettingsPage() {
  const v = await requireCap("settings.manage");
  const s = await phoneLineSettings(db, v.orgId);
  const voice = voiceConfig();
  const sms = smsConfig();
  const appUrlSet = !!process.env.APP_URL;
  const hooks = [
    { label: "A call comes in", where: "Phone number, Voice configuration, \"A call comes in\": Webhook, HTTP POST", url: voiceHookUrl("incoming", s.orgSlug) },
    { label: "Call status changes", where: "Phone number, Voice configuration, \"Call status changes\": HTTP POST", url: voiceHookUrl("status", s.orgSlug) },
    { label: "A message comes in (texts, so replies reach the hub)", where: "Phone number, Messaging configuration, \"A message comes in\": Webhook, HTTP POST", url: `${publicBase()}/api/webhooks/messaging/twilio-sms?org=${encodeURIComponent(s.orgSlug)}` },
  ];
  const automatic = [voiceHookUrl("dial-result", s.orgSlug), voiceHookUrl("recording", s.orgSlug), voiceHookUrl("transcription", s.orgSlug)];
  return (
    <>
      <PageHeader
        kicker="Settings"
        title="Phone line"
        description="What happens when someone calls the gym's number: your phone rings first, then voicemail, and a caller you missed gets one text they can reply to. Changes are recorded in the audit log."
      />
      <SettingsTabs current="phone" />
      {!voice.configured ? (
        <div className="mb-5">
          <NotConfigured provider="The phone provider (Twilio)" envVars={voice.missing}>
            Calls cannot reach the hub yet. You can still save these settings; nothing is called or texted until the provider is connected.
          </NotConfigured>
        </div>
      ) : (
        <Callout tone="info" className="mb-5" title="The phone provider's settings are present">
          The hub can check that a call really comes from Twilio. It has not placed or received a test call for you: call the number yourself once the addresses below are pasted into Twilio.
        </Callout>
      )}
      <ActionForm action={savePhoneLineAction} className="grid max-w-5xl gap-5 lg:grid-cols-2 [&>*]:min-w-0">
        <Card>
          <CardHeader title="Ring my phone first" />
          <CardBody className="space-y-3">
            <Check name="forwardEnabled" label="Forward calls to my phone" hint="When this is off, callers go straight to voicemail." checked={s.forwardEnabled} />
            <Field label="Number to ring" htmlFor="forwardTo" hint="A United States or Canada number with its area code. It is only shown to owners and admins.">
              <Input id="forwardTo" name="forwardTo" type="tel" autoComplete="off" defaultValue={s.forwardTo ? prettyNumber(s.forwardTo) : ""} placeholder="(812) 555-0100" />
            </Field>
            <Field label="Ring for (seconds)" htmlFor="ringSeconds" hint={`From ${RING_SECONDS.min} to ${RING_SECONDS.max}. Keep it shorter than your own phone's voicemail, or your phone's voicemail answers and the call counts as answered.`}>
              <Input id="ringSeconds" name="ringSeconds" type="number" min={RING_SECONDS.min} max={RING_SECONDS.max} defaultValue={s.ringSeconds} required className="w-28" />
            </Field>
            <p className="text-xs text-ink-3">A call from the number above is never forwarded back to it.</p>
          </CardBody>
        </Card>
        <Card>
          <CardHeader title="Voicemail" action={<Sample on={s.greetingIsSample} />} />
          <CardBody className="space-y-3">
            <Check name="voicemailEnabled" label="Take a voicemail when nobody answers" hint={`Up to ${VOICEMAIL_MAX_SECONDS / 60} minutes. When this is off, callers hear a short closing message and the call ends.`} checked={s.voicemailEnabled} />
            <Field label="Greeting (read aloud to the caller)" htmlFor="greeting" hint={`Up to ${GREETING_MAX} characters. {{org_name}} becomes "${s.orgName}".`}>
              <Textarea id="greeting" name="greeting" rows={4} maxLength={GREETING_MAX} defaultValue={s.greeting} required />
            </Field>
            <Check name="greetingApproved" label="This greeting is our own wording" hint="Leave this off while the sample text is still in place." checked={!s.greetingIsSample} />
            <Check name="transcribe" label="Ask Twilio for a written transcript" hint="Twilio charges extra for this and only does it for English. See Twilio pricing." checked={s.transcribe} />
          </CardBody>
        </Card>
        <Card className="lg:col-span-2">
          <CardHeader title="Text a caller we missed" action={<Sample on={s.textBackIsSample} />} />
          <CardBody className="grid gap-4 lg:grid-cols-2 [&>*]:min-w-0">
            <div className="space-y-3">
              <Check name="textBackEnabled" label="Send one text when a call is missed" hint="Off until you turn it on." checked={s.textBackEnabled} />
              <Field label="Text message" htmlFor="textBackMessage" hint={`Up to ${TEXT_BACK_MAX} characters. Say who you are and how to opt out.`}>
                <Textarea id="textBackMessage" name="textBackMessage" rows={4} maxLength={TEXT_BACK_MAX} defaultValue={s.textBackMessage} required />
              </Field>
              <p className="text-xs text-ink-3">
                The caller would read: <span className="text-ink-2">{fillOrgName(s.textBackMessage, s.orgName)}</span>
              </p>
              <Check name="textBackApproved" label="This text is our own approved wording" hint="Ask your lawyer to confirm the wording and the reason for sending it before you tick this." checked={!s.textBackIsSample} />
              <Field label="At most one text per number every (hours)" htmlFor="textBackWindowHours" hint={`From ${WINDOW_HOURS.min} to ${WINDOW_HOURS.max}.`}>
                <Input id="textBackWindowHours" name="textBackWindowHours" type="number" min={WINDOW_HOURS.min} max={WINDOW_HOURS.max} defaultValue={s.textBackWindowHours} required className="w-28" />
              </Field>
            </div>
            <div className="space-y-2 text-sm text-ink-2">
              <p className="font-semibold text-ink">The rules for this text</p>
              <ul className="list-disc space-y-1 pl-5">
                <li>It is a single reply to a call that person just made, so it does not need them to have opted in to texts first. No other kind of text works this way.</li>
                <li>It is never sent to a number that replied STOP, or that belongs to someone who opted out of texts.</li>
                <li>It is never sent when the caller hid their number, or the number is toll-free or outside the United States and Canada.</li>
                <li>It is sent right away, even during quiet hours, because the person called a moment ago.</li>
                <li>Their reply shows up in Messages. A reply from a number that is not on file waits under Unmatched replies.</li>
              </ul>
              {!sms.configured ? (
                <p className="rounded-lg border border-warn/30 bg-warn/5 px-3 py-2 text-xs">
                  Text messages are not connected on this hub ({sms.missing.join(", ")}). A missed call is still logged, and its text is recorded as not configured. No text is sent.
                </p>
              ) : null}
            </div>
          </CardBody>
        </Card>
        <div className="lg:col-span-2">
          <SubmitButton size="lg">Save phone line settings</SubmitButton>
        </div>
      </ActionForm>

      <Card className="mt-6 max-w-5xl">
        <CardHeader title="Addresses to paste into Twilio" kicker="Open the phone number in the Twilio console" />
        <CardBody className="space-y-4 text-sm">
          {!appUrlSet ? (
            <Callout tone="warn" title="APP_URL is not set on the server">
              These addresses use a placeholder. Twilio signs the exact address it calls, so set APP_URL to the hub&apos;s public address before copying them.
            </Callout>
          ) : null}
          <ul className="space-y-3">
            {hooks.map((h) => (
              <li key={h.label}>
                <p className="font-medium">{h.label}</p>
                <p className="text-xs text-ink-3">{h.where}</p>
                <code className="mt-1 block break-all rounded bg-surface-2 px-2 py-1 text-xs">{h.url}</code>
              </li>
            ))}
          </ul>
          <div>
            <p className="font-medium">Nothing to paste for these</p>
            <p className="text-xs text-ink-3">The hub hands Twilio these addresses itself during each call (ring result, voicemail recording, transcript).</p>
            <ul className="mt-1 space-y-1">
              {automatic.map((u) => (
                <li key={u}>
                  <code className="block break-all rounded bg-surface-2 px-2 py-1 text-xs">{u}</code>
                </li>
              ))}
            </ul>
          </div>
          <p className="text-xs text-ink-3">
            The server settings are listed under{" "}
            <Link href="/settings/integrations" className="underline">
              Integrations
            </Link>
            . Missed calls and voicemails are listed under{" "}
            <Link href="/messages/calls" className="underline">
              Messages, Calls
            </Link>
            .
          </p>
        </CardBody>
      </Card>
    </>
  );
}
