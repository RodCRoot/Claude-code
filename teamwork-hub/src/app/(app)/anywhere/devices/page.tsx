import Link from "next/link";
import { db } from "@/db";
import { ConnectWatchForm } from "@/components/anywhere/connect-watch";
import { WatchWorkoutTable } from "@/components/anywhere/watch-cards";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Badge, Callout, Card, CardBody, CardHeader, EmptyState } from "@/components/ui";
import {
  DEVICE_APP_AVAILABLE,
  DEVICE_APP_NOT_AVAILABLE_TEXT,
  DEVICE_CONSENT_IS_SAMPLE,
  DEVICE_CONSENT_POINTS,
  DEVICE_CONSENT_VERSION,
  DEVICE_DECISION_MAX_DAYS_BACK,
  MAX_CONNECTIONS_PER_ATHLETE,
  PAIRING_CODE_TTL_MINUTES,
  orgDeviceSettings,
} from "@/lib/anywhere/device-common";
import { athleteWatchWorkouts } from "@/lib/anywhere/device-workouts";
import { connectionsFor, deviceAccess } from "@/lib/anywhere/devices";
import { addDaysYmd, fmt, fmtDate, localYmd } from "@/lib/time";
import { ModuleHero } from "../../training/_components/tb";
import { AnywhereTabs, AthletePills, familyContext } from "../_shared";
import { deleteDeviceDataAction, disconnectDeviceAction } from "./actions";

export const metadata = { title: "Watch" };

/**
 * Athlete and family: connect an Apple Watch (through the Teamwork iPhone app), see which phones
 * are connected and what the watch has sent, and disconnect. Every state is said in words: not
 * turned on, nothing connected, the app not existing yet.
 */
export default async function DevicesPage({ searchParams }: { searchParams: Promise<{ athlete?: string }> }) {
  const sp = await searchParams;
  const { v, children, child, isAthlete } = await familyContext(sp.athlete);
  const first = child?.name.split(" ")[0];
  const hero = (
    <ModuleHero kicker="On Your Own" title={isAthlete || !first ? "My watch" : `${first}'s watch`} description="Connect an Apple Watch so workouts it records show up in the activity record. Workouts only: no sleep, no resting heart rate, no maps.">
      <AthletePills base="/anywhere/devices" items={children} current={child?.athleteId} />
    </ModuleHero>
  );
  if (!child) {
    return (
      <div className="mx-auto max-w-5xl">
        {hero}
        <EmptyState title="No athletes linked to your account yet">Ask the front desk to link your athlete to your account.</EmptyState>
      </div>
    );
  }
  const multi = children.length > 1;
  const q = multi ? `?athlete=${child.athleteId}` : "";
  const { settings, tz } = await orgDeviceSettings(db, v.orgId);
  const today = localYmd(new Date(), tz);
  const access = await deviceAccess(db, v, child.athleteId, today);
  if (!access?.canSee) {
    return (
      <div className="mx-auto max-w-5xl">
        {hero}
        <AnywhereTabs current="devices" athleteId={child.athleteId} multi={multi} />
        <EmptyState title="Training activity is not shared with this account">Watch workouts are part of the training record, so they are not shown here.</EmptyState>
      </div>
    );
  }
  const connections = await connectionsFor(db, v.orgId, child.athleteId);
  const active = connections.filter((c) => c.active);
  const ended = connections.filter((c) => !c.active).slice(0, 5);
  const recent = await athleteWatchWorkouts(db, v, child.athleteId, { from: addDaysYmd(today, -DEVICE_DECISION_MAX_DAYS_BACK), to: today });
  const asking = recent.workouts.filter((w) => w.standing === "asking").length;
  const on = settings.familiesMayConnect;
  const name = isAthlete ? "you" : access.firstName;

  return (
    <div className="mx-auto max-w-5xl">
      {hero}
      <AnywhereTabs current="devices" athleteId={child.athleteId} multi={multi} />

      <div className="space-y-4">
        {!on ? (
          <Callout tone="info" title="Not turned on at this gym yet">
            Connecting watches and trackers has not been turned on here. Nothing can be connected and nothing is received from a watch until the gym turns it on. If you have questions, ask the front desk.
          </Callout>
        ) : null}
        {!DEVICE_APP_AVAILABLE ? (
          <Callout tone="warn" title="The iPhone app is not in the App Store yet">
            {DEVICE_APP_NOT_AVAILABLE_TEXT}
          </Callout>
        ) : null}

        <Card>
          <CardHeader title="Connected phones" kicker={active.length ? `${active.length} of ${MAX_CONNECTIONS_PER_ATHLETE} connected` : "Nothing connected"} />
          <CardBody className="space-y-3">
            {active.length === 0 ? (
              <p className="text-sm" data-testid="no-device">
                <span className="font-semibold">No watch is connected for {name}.</span> Nothing is being received from a watch or tracker.
              </p>
            ) : (
              <ul className="divide-y divide-edge">
                {active.map((c) => (
                  <li key={c.id} className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
                    <div className="min-w-0 text-sm">
                      <p className="font-semibold">
                        {c.deviceLabel} <Badge variant="green">Connected</Badge> {c.isDemo ? <Badge variant="yellow">Demo</Badge> : null}
                      </p>
                      <p className="text-ink-2">
                        {c.providerLabel} · connected {fmtDate(c.pairedAt, tz)} · {c.lastSyncAt ? `last workouts received ${fmt(c.lastSyncAt, "MMM d, h:mm a", tz)}` : "no workouts received yet"}
                        {!on ? " · paused while connecting is turned off" : ""}
                      </p>
                      <p className="text-xs text-ink-3">
                        Agreed by {c.consentByName} ({c.consentAs === "guardian" ? "parent or guardian" : "the athlete"}) on {fmtDate(c.consentAt, tz)} · wording {c.consentVersion}
                      </p>
                    </div>
                    {access.canDisconnect ? (
                      <ActionForm action={disconnectDeviceAction}>
                        <input type="hidden" name="connectionId" value={c.id} />
                        <SubmitButton variant="secondary" className="h-11!" pendingText="Disconnecting…">
                          Disconnect<span className="sr-only">: {c.deviceLabel}</span>
                        </SubmitButton>
                      </ActionForm>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            {active.length ? <p className="text-xs text-ink-3">Disconnect stops new workouts from that phone at once. Workouts already here stay.</p> : null}
            {ended.length ? (
              <details className="text-sm">
                <summary className="min-h-11 cursor-pointer py-2 font-semibold">Disconnected earlier ({ended.length})</summary>
                <ul className="mt-1 space-y-1 text-ink-2">
                  {ended.map((c) => (
                    <li key={c.id}>
                      {c.deviceLabel} · {c.providerLabel} · disconnected {c.revokedAt ? fmtDate(c.revokedAt, tz) : ""} {c.revokedVia === "app" ? "from the phone" : c.revokedVia === "staff" ? "by the gym" : "on this page"}
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </CardBody>
        </Card>

        <Card id="connect">
          <CardHeader title="Connect Apple Watch" kicker="Through the Teamwork app on the iPhone that is paired with the watch" />
          <CardBody className="space-y-3">
            {!on ? (
              <p className="text-sm text-ink-2">Connecting is not turned on at this gym, so no pairing code can be made.</p>
            ) : !access.canConnect ? (
              <Callout tone="info">{access.cannotConnectWhy}</Callout>
            ) : active.length >= MAX_CONNECTIONS_PER_ATHLETE ? (
              <p className="text-sm text-ink-2">
                {MAX_CONNECTIONS_PER_ATHLETE} phones are already connected. Disconnect one to connect another.
              </p>
            ) : (
              <>
                {access.connectAs === "guardian" && !access.canSeeHealth ? (
                  <Callout tone="info">You can connect the watch. Heart rate and calories are health information, which is not shared with this account, so you will see the type, time, length and distance of each workout only.</Callout>
                ) : null}
                <ConnectWatchForm
                  athleteId={child.athleteId}
                  firstName={access.firstName}
                  consentVersion={DEVICE_CONSENT_VERSION}
                  consentPoints={DEVICE_CONSENT_POINTS}
                  isSample={DEVICE_CONSENT_IS_SAMPLE}
                  self={access.connectAs === "athlete"}
                  ttlMinutes={PAIRING_CODE_TTL_MINUTES}
                />
              </>
            )}
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="What the watch sent" kicker={`Last ${DEVICE_DECISION_MAX_DAYS_BACK} days · ${recent.workouts.length} workout${recent.workouts.length === 1 ? "" : "s"}${asking ? ` · ${asking} waiting for an answer` : ""}`} />
          <CardBody className="space-y-3">
            {recent.workouts.length === 0 ? (
              <p className="text-sm text-ink-2">No watch workouts in the last {DEVICE_DECISION_MAX_DAYS_BACK} days.</p>
            ) : (
              <WatchWorkoutTable workouts={recent.workouts} caption={`Watch workouts for ${access.firstName}, last ${DEVICE_DECISION_MAX_DAYS_BACK} days`} q={q} />
            )}
            <p className="text-xs text-ink-3">
              A workout recorded during a practice, game or Teamwork session is counted with it, once. A workout on its own is listed in{" "}
              <Link href={`/anywhere/activity${q}`} className="font-semibold text-brand underline">
                All activity
              </Link>{" "}
              with its minutes; its effort and session load stay &quot;not known&quot; until someone answers how hard it felt.
              {recent.canSeeHealth ? "" : " Heart rate and calories are health information and are not shown to this account."}
            </p>
          </CardBody>
        </Card>

        {access.canDeleteData && (connections.length > 0 || recent.workouts.length > 0) ? (
          <Card>
            <CardHeader title="Disconnect and delete watch data" kicker="Cannot be undone" />
            <CardBody>
              <ActionForm action={deleteDeviceDataAction} className="space-y-3">
                <input type="hidden" name="athleteId" value={child.athleteId} />
                <p className="text-sm">
                  This disconnects every phone connected for {name} and deletes every workout a watch has sent for {name}, including older ones not listed above. Minutes and effort that a person typed (in an after-activity check, a session check-in or
                  an effort rating) are kept.
                </p>
                <label className="flex min-h-11 items-start gap-2 text-sm font-semibold">
                  <input type="checkbox" name="confirm" required className="mt-1 h-5 w-5" />
                  <span>Yes, disconnect and delete the watch data.</span>
                </label>
                <SubmitButton variant="danger" className="h-11!" pendingText="Deleting…">
                  Disconnect and delete watch data
                </SubmitButton>
              </ActionForm>
            </CardBody>
          </Card>
        ) : null}
      </div>
    </div>
  );
}
