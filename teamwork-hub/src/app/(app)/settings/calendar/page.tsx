import Link from "next/link";
import { saveCalendarSettingsAction } from "@/app/(app)/anywhere/calendar/actions";
import { saveDeviceSettingsAction } from "@/app/(app)/anywhere/devices/actions";
import { ActionForm, SubmitButton } from "@/components/forms";
import { SettingsTabs } from "@/components/settings-tabs";
import { Callout, Card, CardBody, CardHeader, Field, Input, NotConfigured, PageHeader, Textarea } from "@/components/ui";
import { PRIMER_LABEL } from "@/lib/anywhere/recommend";
import { calendarLinksConfigured } from "@/lib/anywhere/calendar-links";
import { calendarSettingsOf } from "@/lib/anywhere/calendar-settings";
import { DEVICE_APP_AVAILABLE, DEVICE_CONSENT_IS_SAMPLE, deviceSettingsOf } from "@/lib/anywhere/device-common";
import { getOrg, requireCap } from "@/lib/auth/viewer";

export const metadata = { title: "Calendar settings" };

export default async function CalendarSettingsPage() {
  const v = await requireCap("settings.manage");
  const org = (await getOrg(v.orgId))!;
  const s = calendarSettingsOf(org.settings as Record<string, unknown>);
  const r = s.rules;
  const a = s.afterCheck;
  const devices = deviceSettingsOf(org.settings as Record<string, unknown>);
  return (
    <>
      <PageHeader
        kicker="Settings"
        title="Calendar and after-activity checks"
        description="The rules behind the recommended training days, how long an after-activity check stays on Athlete Home, and the optional reminder. Changes are audited."
      />
      <SettingsTabs current="calendar" />
      {!s.saved ? (
        <Callout tone="warn" title="Sample values" className="mb-4">
          Nothing has been saved yet. Every number below is a sample value, not Teamwork&apos;s policy. The recommended training days already use them, so check them and save your own.
        </Callout>
      ) : null}
      {!calendarLinksConfigured() ? (
        <div className="mb-4">
          <NotConfigured provider="Calendar links" envVars={["CALENDAR_TOKEN_KEY"]}>
            Families cannot link an online calendar yet: addresses are stored encrypted and this server has no key for that. Seasons typed in by hand and uploaded calendar files work as before.
          </NotConfigured>
        </div>
      ) : null}
      <ActionForm action={saveCalendarSettingsAction} className="grid gap-5 lg:grid-cols-2 [&>*]:min-w-0">
        <Card>
          <CardHeader title="Recommended training days" kicker={s.saved ? "Your rules" : "Sample values"} />
          <CardBody className="space-y-4">
            <p className="text-sm text-ink-2">
              The recommendation looks at the schedule only: outside events, Teamwork bookings and open sessions the athlete may book. It never reads wellness answers, soreness, pain reports or load numbers, and it never books anything. A game or tournament day, a rest day and a travel day never get a gym session; that part is fixed.
            </p>
            <label className="flex min-h-11 items-start gap-2 text-sm">
              <input type="checkbox" name="primerLift" defaultChecked={r.primerLift} className="mt-1" />
              <span>
                Recommend a primer lift the day before a game
                <span className="block text-xs text-ink-3">
                  On by default. A session on the day before a game, or before the first day of a tournament, is moved up the list and shown with the label &quot;{PRIMER_LABEL}&quot;. The label comes from the calendar only. It does not say what the workout is, and it does not say anyone is ready or cleared to train. The game day itself, rest
                  days and travel days still never get a gym session.
                </span>
              </span>
            </label>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Gap on the same day (hours)" htmlFor="cs-gap" hint="Least time between an outside event and a gym session.">
                <Input id="cs-gap" name="minGapHours" type="number" min={0} max={12} defaultValue={r.minGapHours} required />
              </Field>
              <Field label="Most days in a row" htmlFor="cs-row" hint="Days with any activity before a day off.">
                <Input id="cs-row" name="maxDaysInARow" type="number" min={1} max={14} defaultValue={r.maxDaysInARow} required />
              </Field>
              <Field label="Weekly target (sessions)" htmlFor="cs-target" hint="A coach can set a different number for one athlete.">
                <Input id="cs-target" name="weeklyTarget" type="number" min={0} max={7} defaultValue={r.weeklyTarget} required />
              </Field>
            </div>
            <Field
              label="On school days, do not recommend sessions that start before"
              htmlFor="cs-school"
              hint="Optional. Leave it empty and the rule is off. It applies only to athletes linked to a K to 12 school calendar, Monday to Friday. A day the school calendar marks as a break or no school is not a school day."
            >
              <Input id="cs-school" name="schoolDayNotBefore" type="time" defaultValue={r.schoolDayNotBefore ?? ""} className="max-w-40" />
            </Field>
            <p className="text-xs text-ink-3">
              School calendars are kept under{" "}
              <Link href="/settings/schools" className="font-semibold text-brand underline">
                Settings, School calendars
              </Link>
              .
            </p>
            <p className="text-xs text-ink-3">Order inside a week: a day with a session to book, then a primer day, then a day with nothing else on, then the day furthest from other gym days. A day whose other activity leaves no open time goes last. Formula: training_slot_recommendation_v1.</p>
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="After-activity check" kicker={a.reminderOn ? "Reminder is on" : "Reminder is off"} />
          <CardBody className="space-y-4">
            <Field label="Show on Athlete Home for (hours)" htmlFor="cs-window" hint="After that, the check can still be answered from the calendar for up to 30 days.">
              <Input id="cs-window" name="windowHours" type="number" min={1} max={168} defaultValue={a.windowHours} required className="max-w-40" />
            </Field>
            <Field
              label="Put a check at the top of the coach queue after it has waited (days)"
              htmlFor="cs-stale"
              hint={`An answered check no coach has reviewed after this many days is shown first and marked as waiting.${s.saved ? "" : " Sample value until you save."}`}
            >
              <Input id="cs-stale" name="reviewStaleDays" type="number" min={1} max={30} defaultValue={a.reviewStaleDays} required className="max-w-40" />
            </Field>
            <fieldset className="space-y-2 rounded-lg border border-edge p-3">
              <legend className="px-1 text-sm font-semibold">Reminder message</legend>
              <label className="flex min-h-11 items-start gap-2 text-sm">
                <input type="checkbox" name="reminderOn" defaultChecked={a.reminderOn} className="mt-1" />
                <span>
                  Send a reminder when a check is still open
                  <span className="block text-xs text-ink-3">
                    Off by default. One message per athlete per day at most, after that day&apos;s outside events are over. It always appears in the Hub&apos;s Messages. It goes to the people the messaging rules already pick: guardians for a minor, the athlete for an adult.
                  </span>
                </span>
              </label>
              <label className="flex min-h-11 items-start gap-2 text-sm">
                <input type="checkbox" name="reminderEmail" defaultChecked={a.reminderEmail} className="mt-1" />
                <span>Also by email</span>
              </label>
              <label className="flex min-h-11 items-start gap-2 text-sm">
                <input type="checkbox" name="reminderSms" defaultChecked={a.reminderSms} className="mt-1" />
                <span>
                  Also by text
                  <span className="block text-xs text-ink-3">Email and text follow each person&apos;s consent, quiet hours and STOP, and only leave when a provider is connected in Settings, Integrations. Until then they show as not configured and nothing is sent.</span>
                </span>
              </label>
            </fieldset>
            {s.reminderTextIsSample ? (
              <Callout tone="warn" title="Sample text">
                The wording below is sample text. Edit it so it sounds like Teamwork before turning the reminder on.
              </Callout>
            ) : null}
            <Field label="Subject" htmlFor="cs-subject">
              <Input id="cs-subject" name="reminderSubject" maxLength={120} defaultValue={a.reminderSubject} required />
            </Field>
            <Field label="Message" htmlFor="cs-body" hint="You can use {first_name}, {athlete_first_name}, {activities} and {link}. Keep {link}.">
              <Textarea id="cs-body" name="reminderBody" rows={5} maxLength={600} defaultValue={a.reminderBody} required />
            </Field>
          </CardBody>
        </Card>

        <div className="lg:col-span-2">
          <SubmitButton size="lg">Save calendar settings</SubmitButton>
        </div>
      </ActionForm>

      <Card className="mt-5 max-w-3xl" id="watches">
        <CardHeader title="Watches and trackers" />
        <CardBody className="space-y-4">
          <p className="text-sm text-ink-2">Workouts recorded by a family&apos;s own watch, sent to the Hub by a phone app. Off until you turn it on.</p>
          {!DEVICE_APP_AVAILABLE ? (
            <Callout tone="warn" title="The phone app is not in the App Store yet">
              Only people you give the test version to can connect a phone. Anyone else can read the consent wording and make a pairing code, and nothing more.
            </Callout>
          ) : null}
          {DEVICE_CONSENT_IS_SAMPLE ? (
            <Callout tone="warn" title="Sample text">
              The consent wording families agree to before connecting is sample text. Have it reviewed and replaced before turning this on for real families.
            </Callout>
          ) : null}
          <ActionForm action={saveDeviceSettingsAction} className="space-y-4">
            <label className="flex min-h-11 items-start gap-2 text-sm">
              <input type="checkbox" name="familiesMayConnect" defaultChecked={devices.familiesMayConnect} className="mt-1" />
              <span>
                Families may connect watches and trackers
                <span className="block text-xs text-ink-3">
                  When on, an athlete 13 or older or their parent or guardian can connect a watch for that athlete; under 13 only a parent or guardian can. Only workout summaries are taken: activity, start, end, minutes, average and peak heart rate, active calories and distance. No sleep, no heart rate history, no routes. When off, no new code can be made, no phone can pair, and phones already connected stop syncing until it is on again. Nothing already received is deleted by turning it off.
                </span>
              </span>
            </label>
            <SubmitButton>Save watch setting</SubmitButton>
          </ActionForm>
        </CardBody>
      </Card>
    </>
  );
}
