import { ActionForm, SubmitButton } from "@/components/forms";
import { ButtonLink, Callout, Card, CardBody, EmptyState, PageHeader } from "@/components/ui";
import { db } from "@/db";
import { getOrg, requireViewer } from "@/lib/auth/viewer";
import { isStaff } from "@/lib/authz/policy";
import { doorBookings } from "@/lib/scheduling/door-code";
import { DEFAULT_TZ, fmtTime } from "@/lib/time";
import { doorCheckInAction } from "./actions";

export const metadata = { title: "Check in" };

const STATE = { in: "✓ Checked in", early: "Check-in opens an hour before", over: "Session has ended" } as const;

/** Where the code on the front-desk screen leads. */
export default async function HerePage({ searchParams }: { searchParams: Promise<{ c?: string }> }) {
  const v = await requireViewer();
  const code = (await searchParams).c ?? "";
  const tz = (await getOrg(v.orgId))?.timezone ?? DEFAULT_TZ;
  const list = await doorBookings(db, v, code);
  return (
    <>
      <PageHeader title="Check in" description="Tap a name when you are at the gym." />
      <div className="max-w-xl space-y-3">
        {!list ? (
          <Callout tone="info" title="Scan the code again">
            That code has run out. Point your camera at the one on the front-desk screen now.
          </Callout>
        ) : isStaff(v) ? (
          <Callout tone="info" title="This page is for families">
            Staff check athletes in from the session roster.
          </Callout>
        ) : !list.length ? (
          <EmptyState title="Nothing booked today">Book a class, or ask at the front desk.</EmptyState>
        ) : (
          list.map((b) => (
            <Card key={b.bookingId}>
              <CardBody className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="text-lg font-bold">{b.name}</div>
                  <div className="text-sm text-ink-3">
                    {b.title}, {fmtTime(b.startsAt, tz)}
                  </div>
                </div>
                {b.state === "open" ? (
                  <ActionForm action={doorCheckInAction}>
                    <input type="hidden" name="code" value={code} />
                    <input type="hidden" name="bookingId" value={b.bookingId} />
                    <SubmitButton size="lg" className="min-h-12" pendingText="Checking in…">
                      Check in<span className="sr-only"> {b.name}</span>
                    </SubmitButton>
                  </ActionForm>
                ) : (
                  <span className={b.state === "in" ? "font-semibold text-ok" : "text-sm text-ink-3"}>{STATE[b.state]}</span>
                )}
              </CardBody>
            </Card>
          ))
        )}
        <ButtonLink href="/schedule" variant="secondary">
          Open the schedule
        </ButtonLink>
      </div>
    </>
  );
}
