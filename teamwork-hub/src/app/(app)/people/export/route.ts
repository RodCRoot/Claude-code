import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/db";
import { audit } from "@/lib/audit";
import { getViewer } from "@/lib/auth/viewer";
import { AuthzError } from "@/lib/authz/policy";
import { peopleCsv } from "@/lib/people/export";
import { readPeopleFilter } from "@/lib/people/filter";
import { todayLocal } from "@/lib/time";

/** The People list as a spreadsheet, with the same filters as the page. Front desk and up; audited. */
export async function GET(req: NextRequest) {
  const v = await getViewer();
  if (!v) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  try {
    const csv = await db.transaction(async (tx) => {
      const { filter } = await readPeopleFilter(tx, v.orgId, (k) => req.nextUrl.searchParams.get(k) ?? undefined);
      const out = await peopleCsv(tx, v, filter);
      await audit(tx, { orgId: v.orgId, actorUserId: v.userId, actorRole: v.role }, "people.export", "people", null, { summary: `Downloaded ${out.count} people`, after: filter });
      return out.csv;
    });
    return new NextResponse(csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="people-${todayLocal()}.csv"`, "Cache-Control": "private, no-store" } });
  } catch (e) {
    if (e instanceof AuthzError) return NextResponse.json({ error: "forbidden" }, { status: 403 });
    throw e;
  }
}
