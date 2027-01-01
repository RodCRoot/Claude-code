import { StableForm, StableSubmit } from "@/app/(app)/messages/_components/stable-form";
import Link from "next/link";
import { Callout, Card, CardBody } from "@/components/ui";
import { db } from "@/db";
import { leadLists, utmFrom } from "@/lib/crm/lead-vocab";
import { publicOrg } from "@/lib/crm/public";
import { publicSession, sessionWhen } from "@/lib/public-schedule";
import { vocabOverridesFromSettings } from "@/lib/zenplanner/vocab";
import { submitInquiry } from "./actions";
import { InquiryFields } from "./_components/inquiry-fields";

export const metadata = { title: "Book an assessment" };

export default async function InquirePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const org = typeof sp.org === "string" ? sp.org : undefined;
  const o = await publicOrg(db, org ?? null);
  const lists = leadLists(vocabOverridesFromSettings(o?.settings));
  // Tracking values in the page address travel with the form (hidden fields) and are kept on the lead.
  const utm = utmFrom(Object.fromEntries(Object.entries(sp).filter(([, x]) => typeof x === "string")));
  const asked = o && sp.session ? await publicSession(db, o.id, sp.session) : null;
  const trying = asked && asked.kind !== "assessment";
  return (
    <>
      <h1 className="text-2xl font-bold tracking-tight">{trying ? "Tell us about the athlete" : "Request an athlete assessment"}</h1>
      <p className="mt-1 max-w-2xl text-sm text-ink-3">
        {trying ? "Send us a few details and we will get back to you about this session." : "Tell us a little about the athlete and we'll reach out to schedule an assessment."} Fields marked * are required.
      </p>
      {asked && o ? (
        <Callout tone={asked.open ? "info" : "warn"} className="mt-4" title={asked.title}>
          <p data-testid="asked-session">
            {sessionWhen(asked, o.timezone)}
            {asked.locationName ? `, ${asked.locationName}` : ""}. {asked.open ? "This sends a request. It is not booked until we confirm it with you." : "This one is full now. Send your details anyway and we will offer other times."}
          </p>
          <p className="mt-1">
            <Link href="/classes" className="font-medium text-brand underline">
              Pick a different time
            </Link>
          </p>
        </Callout>
      ) : sp.session ? (
        <Callout tone="warn" className="mt-4" title="That time is no longer available">
          <Link href="/classes" className="font-medium text-brand underline">
            See the current schedule
          </Link>
          , or send your details below and we will find a time together.
        </Callout>
      ) : null}
      <Card className="mt-6">
        <CardBody className="pt-5">
          <StableForm action={submitInquiry}>
            {org ? <input type="hidden" name="org" value={org} /> : null}
            {asked ? <input type="hidden" name="session" value={asked.id} /> : null}
            {/* Honeypot — hidden from people and assistive tech. */}
            <div aria-hidden="true" className="absolute -left-[9999px] h-px w-px overflow-hidden">
              <label htmlFor="website">Website</label>
              <input id="website" name="website" type="text" tabIndex={-1} autoComplete="off" />
            </div>
            <InquiryFields lists={lists} utm={utm} />
            <div className="mt-6 flex flex-wrap items-center gap-3">
              <StableSubmit pendingText="Sending…" size="lg">
                Send inquiry
              </StableSubmit>
              <p className="text-xs text-ink-3">We only use your details to respond to this inquiry.</p>
            </div>
          </StableForm>
        </CardBody>
      </Card>
    </>
  );
}
