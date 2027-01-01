import Link from "next/link";
import { Card, CardBody } from "@/components/ui";
import { db } from "@/db";
import { publicOrg } from "@/lib/crm/public";
import { publicSession, sessionWhen } from "@/lib/public-schedule";

export const metadata = { title: "Inquiry received" };

export default async function InquiryThanks({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const org = await publicOrg(db, typeof sp.org === "string" ? sp.org : null);
  const asked = org && sp.session ? await publicSession(db, org.id, sp.session) : null;
  return (
    <Card>
      <CardBody className="pt-6">
        <h1 className="text-2xl font-bold tracking-tight">Thanks — we got your inquiry</h1>
        {asked && org ? (
          <p className="mt-2 text-sm text-ink-2" data-testid="thanks-session">
            You asked about <strong>{asked.title}</strong> on <strong>{sessionWhen(asked, org.timezone)}</strong>. {asked.open ? "It is not booked yet. We will contact you to confirm it." : "That one has just filled up, so we will contact you with other times."}
          </p>
        ) : (
          <p className="mt-2 text-sm text-ink-2">A member of our team will contact you soon to find a time that works.</p>
        )}
        <p className="mt-2 text-sm text-ink-2">If you need us sooner, please call or stop by the front desk.</p>
        <p className="mt-4 text-sm">
          <Link href="/inquire" className="font-medium text-brand underline underline-offset-2">
            Submit another inquiry
          </Link>
        </p>
      </CardBody>
    </Card>
  );
}
