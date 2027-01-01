import Link from "next/link";
import { schoolRange } from "@/components/anywhere/school-cards";
import { Card, CardBody, CardHeader, EmptyState, Table, Td, Th } from "@/components/ui";
import { db } from "@/db";
import { SCHOOL_KIND_SHORT, SCHOOL_PERIOD_LABEL, UPCOMING_BREAK_WEEKS, upcomingSchoolBreaks } from "@/lib/anywhere/school-calendars";
import { requireCap } from "@/lib/auth/viewer";
import { fmtDate } from "@/lib/time";
import { TrainingNav } from "../../_components/training-nav";
import { HeroLink, HeroStat, ModuleHero } from "../../_components/tb";

export const metadata = { title: "School breaks" };

/**
 * For planning: confirmed school breaks and days off in the next eight weeks, by school, with how
 * many athletes are linked to each school. Counts only, no names. Staff with reports.operational.
 */
export default async function SchoolBreaksPage() {
  const viewer = await requireCap("reports.operational");
  const up = await upcomingSchoolBreaks(db, viewer);
  const schools = new Set(up.rows.map((r) => r.calendarId)).size;
  return (
    <div>
      <ModuleHero
        kicker="Training · On Your Own"
        title="School breaks"
        description={`Breaks and days off at your athletes' schools over the next ${UPCOMING_BREAK_WEEKS} weeks, for planning daytime sessions and camps. Only dates a staff member typed or confirmed are listed.`}
        actions={up.canManage ? <HeroLink href="/settings/schools">Manage school calendars</HeroLink> : undefined}
      >
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <HeroStat label="Entries coming up" value={up.rows.length} hint={`Next ${UPCOMING_BREAK_WEEKS} weeks`} />
          <HeroStat label="Schools with time off" value={schools} hint="In that time" />
          <HeroStat label="From" value={fmtDate(up.from)} hint={`to ${fmtDate(up.to)}`} />
        </div>
      </ModuleHero>
      <TrainingNav viewer={viewer} current="anywhere" />

      <Card>
        <CardHeader title="Coming up" kicker="By first day off" />
        <CardBody>
          {up.rows.length === 0 ? (
            <EmptyState title="No school time off in the next 8 weeks">
              {up.canManage ? (
                <>
                  Add schools and their days off under{" "}
                  <Link href="/settings/schools" className="font-semibold text-brand underline">
                    Settings, School calendars
                  </Link>
                  .
                </>
              ) : (
                "The owner or the front desk keeps the school calendars."
              )}
            </EmptyState>
          ) : (
            <Table caption={`School breaks and days off, ${fmtDate(up.from)} to ${fmtDate(up.to)}`}>
              <thead>
                <tr>
                  <Th>School</Th>
                  <Th>What</Th>
                  <Th>Dates</Th>
                  <Th>Kind</Th>
                  <Th align="right">Athletes linked</Th>
                </tr>
              </thead>
              <tbody>
                {up.rows.map((r, i) => (
                  <tr key={`${r.calendarId}:${r.label}:${r.startDate}:${i}`}>
                    <th scope="row" className="border-b border-edge/70 px-3 py-2 text-left align-middle font-semibold">
                      {r.school}
                      <span className="block text-xs font-normal text-ink-2">{SCHOOL_KIND_SHORT[r.kind]}</span>
                    </th>
                    <Td>{r.label}</Td>
                    <Td className="whitespace-nowrap tabular">{schoolRange(r.startDate, r.endDate)}</Td>
                    <Td>{SCHOOL_PERIOD_LABEL[r.type]}</Td>
                    <Td align="right">{r.athletes}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          <p className="mt-3 text-xs text-ink-3">A school day off is not a rest day and changes no booking. It only tells you when athletes from that school are free during the day.</p>
        </CardBody>
      </Card>
    </div>
  );
}
