import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/db";
import { getViewer } from "@/lib/auth/viewer";
import { AuthzError, isStaff } from "@/lib/authz/policy";
import { lookupPeople, type LookupKind } from "@/lib/people/lookup";

const KINDS: LookupKind[] = ["people", "athletes", "contacts", "payers", "billable"];

/** Names for the top search box and the person pickers. Staff only; scope and redaction are in lookupPeople. */
export async function GET(req: NextRequest) {
  const v = await getViewer();
  if (!v || !isStaff(v)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const kind = KINDS.find((k) => k === req.nextUrl.searchParams.get("kind")) ?? "people";
  try {
    const hits = await lookupPeople(db, v, { q: req.nextUrl.searchParams.get("q") ?? "", kind });
    return NextResponse.json({ hits }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (e) {
    if (e instanceof AuthzError) return NextResponse.json({ error: "forbidden" }, { status: 403 });
    throw e;
  }
}
