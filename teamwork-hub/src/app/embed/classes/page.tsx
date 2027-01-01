import { notFound } from "next/navigation";
import { PublicScheduleList } from "@/components/public/schedule-list";
import { db } from "@/db";
import { publicOrg } from "@/lib/crm/public";
import { embedEnabled, listPublicSessions } from "@/lib/public-schedule";

export const metadata = { title: "Schedule", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

/**
 * The public schedule for an iframe on the gym's own website. It is the only page another site may
 * frame (see src/proxy.ts), so it must stay read-only: no forms, no signed-in content, and links
 * open in a new tab. Not found until an owner turns it on in Settings.
 */
export default async function EmbeddedSchedule() {
  const org = await publicOrg(db);
  if (!org || !embedEnabled(org.settings)) notFound();
  const sessions = await listPublicSessions(db, org.id, org.timezone);
  return (
    <main id="main" className="mx-auto max-w-4xl p-4">
      <h1 className="sr-only">Class schedule</h1>
      {sessions.length ? (
        <PublicScheduleList sessions={sessions} tz={org.timezone} newTab />
      ) : (
        <p className="text-sm text-ink-2">
          No open sessions are posted right now.{" "}
          <a href="/inquire" target="_blank" rel="noopener" className="font-medium text-brand underline">
            Request an assessment
          </a>
        </p>
      )}
    </main>
  );
}
