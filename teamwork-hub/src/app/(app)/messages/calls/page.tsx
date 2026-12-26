import Link from "next/link";
import { db } from "@/db";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Badge, Callout, Card, CardBody, EmptyState, PageHeader, type BadgeVariant } from "@/components/ui";
import { requireCap } from "@/lib/auth/viewer";
import { can } from "@/lib/authz/policy";
import { fmt } from "@/lib/time";
import { listCalls, type CallsView } from "@/lib/voice/calls";
import { voiceConfig } from "@/lib/voice/settings";
import { StaffTabs } from "../_components/shared";
import { markCallHandledAction } from "./actions";

export const metadata = { title: "Calls" };

const OUTCOME: Record<string, { label: string; variant: BadgeVariant }> = {
  missed: { label: "Missed call", variant: "yellow" },
  voicemail: { label: "Voicemail", variant: "blue" },
  answered: { label: "Answered", variant: "green" },
  ringing: { label: "Ringing", variant: "neutral" },
};

const TEXT_STATUS: Record<string, string> = {
  queued: "Text waiting to be sent",
  sent: "Text sent",
  delivered: "Text sent",
  test_redirected: "Text sent to the test number only",
  not_configured: "Text not sent: text messages are not connected",
  failed: "Text failed to send",
  suppressed: "Text not sent",
};

const VIEWS: { key: CallsView; label: string }[] = [
  { key: "todo", label: "To do" },
  { key: "handled", label: "Handled" },
  { key: "all", label: "All calls" },
];

const duration = (s: number | null) => (s == null ? "" : s < 60 ? `${s} seconds` : `${Math.floor(s / 60)} min ${s % 60} s`);

export default async function CallsPage({ searchParams }: { searchParams: Promise<{ view?: string }> }) {
  const v = await requireCap("crm.manage");
  const sp = await searchParams;
  const view: CallsView = sp.view === "handled" || sp.view === "all" ? sp.view : "todo";
  const rows = await listCalls(db, v, view);
  const voice = voiceConfig();
  return (
    <>
      <PageHeader title="Messages" description="Calls to the gym's number that nobody answered, and the voicemails people left. Staff only." />
      <StaffTabs v={v} current="calls" />
      <div className="mb-3 flex flex-wrap gap-3 text-sm">
        {VIEWS.map((x) => (
          <Link key={x.key} href={x.key === "todo" ? "/messages/calls" : `/messages/calls?view=${x.key}`} aria-current={view === x.key ? "page" : undefined} className={view === x.key ? "font-semibold" : "text-ink-3 underline"}>
            {x.label}
          </Link>
        ))}
      </div>
      {!voice.configured ? (
        <Callout tone="warn" className="mb-4" title="The phone provider is not connected">
          No calls can reach the hub yet, and voicemail recordings cannot be played here.
          {can(v, "settings.manage") ? (
            <>
              {" "}
              <Link href="/settings/phone" className="underline">
                Open the phone line settings
              </Link>
              .
            </>
          ) : (
            " An owner or admin sets this up under Settings, Phone line."
          )}
        </Callout>
      ) : null}
      {rows.length === 0 ? (
        <EmptyState title={view === "todo" ? "No missed calls or voicemails waiting" : view === "handled" ? "Nothing handled yet" : "No calls yet"} />
      ) : (
        <ul className="space-y-3">
          {rows.map((r) => {
            const o = OUTCOME[r.outcome] ?? OUTCOME.missed;
            const textLine = r.textBackStatus === "skipped" || r.textBackStatus === "cancelled" ? `No text sent: ${r.textBackReason ?? "not needed"}` : r.deliveryStatus ? TEXT_STATUS[r.deliveryStatus] ?? r.deliveryStatus : null;
            return (
              <li key={r.id}>
                <Card>
                  <CardBody>
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={o.variant}>{o.label}</Badge>
                      <span className="font-medium">{r.matchedName ?? r.caller}</span>
                      {r.matchedName ? <span className="text-sm text-ink-3">{r.caller}</span> : null}
                      <span className="ml-auto text-xs text-ink-3">{fmt(r.startedAt)}</span>
                    </div>
                    <p className="mt-1 text-xs text-ink-3">
                      {r.matchedName ? (r.matchedLeadId ? "Matched to a lead by phone number." : "Matched to a person on file by phone number.") : `Not matched to anyone: ${r.matchNote ?? "no match"}.`}
                    </p>
                    {r.hasRecording ? (
                      <p className="mt-2 text-sm">
                        Voicemail{r.recordingDurationSeconds != null ? `, ${duration(r.recordingDurationSeconds)}` : ""}.{" "}
                        {voice.configured ? (
                          <a href={`/api/calls/${r.id}/recording`} target="_blank" rel="noopener noreferrer" className="font-medium text-brand underline">
                            Play the recording
                          </a>
                        ) : (
                          <span className="text-ink-3">The recording is kept by the phone provider, which is not connected on this hub, so it cannot be played here.</span>
                        )}
                      </p>
                    ) : null}
                    {r.transcript ? (
                      <blockquote className="mt-2 border-l-2 border-edge pl-3 text-sm">
                        <span className="block text-xs text-ink-3">Transcript from the phone provider (may contain mistakes)</span>
                        <span className="whitespace-pre-wrap">{r.transcript}</span>
                      </blockquote>
                    ) : null}
                    {textLine ? (
                      <p className="mt-2 text-xs text-ink-3" title={r.deliveryReason ?? undefined}>
                        {textLine}.
                      </p>
                    ) : null}
                    <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
                      {r.matchedLeadId ? (
                        <Link href={`/people/leads/${r.matchedLeadId}`} className="underline">
                          Open the lead
                        </Link>
                      ) : r.matchedPersonId ? (
                        <Link href={`/people/${r.matchedPersonId}`} className="underline">
                          Open the person
                        </Link>
                      ) : (
                        <Link href="/people/leads/new" className="underline">
                          Add this caller as a lead
                        </Link>
                      )}
                      {r.threadId ? (
                        <Link href={`/messages/${r.threadId}`} className="underline">
                          Open the conversation
                        </Link>
                      ) : null}
                      {r.handledAt ? (
                        <span className="text-xs text-ink-3">
                          Handled by {r.handledBy ?? "staff"} on {fmt(r.handledAt)}
                        </span>
                      ) : r.outcome === "missed" || r.outcome === "voicemail" ? (
                        <ActionForm action={markCallHandledAction} className="ml-auto">
                          <input type="hidden" name="callId" value={r.id} />
                          <SubmitButton size="sm" variant="outline">
                            Mark handled
                          </SubmitButton>
                        </ActionForm>
                      ) : null}
                    </div>
                  </CardBody>
                </Card>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
