import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { and, eq, isNotNull } from "drizzle-orm";
import { invoices } from "@/db/schema";
import { listInvoices } from "@/lib/billing/queries";
import { paymentExceptionsSummary } from "@/lib/dashboards";
import { REPORTS } from "@/lib/reports";
import { fmtDate } from "@/lib/time";
import { closeTestDb, seedOrg, testDb, viewerFor } from "./helpers/db";

const db = testDb();
let ctx: Awaited<ReturnType<typeof seedOrg>>;
beforeAll(async () => {
  ctx = await seedOrg("2026-12-28");
}, 120_000);
afterEach(() => void vi.useRealTimers());
afterAll(closeTestDb);

/** At 8 PM in Bloomington the database's own date (UTC) is already tomorrow. */
it("a bill due today is not past due that evening, and is the next day", async () => {
  const rod = await viewerFor(ctx, "rod");
  const [inv] = await db.select().from(invoices).where(and(eq(invoices.orgId, ctx.orgId), isNotNull(invoices.dueDate))).limit(1);
  const issuedAt = new Date("2027-01-01T01:00:00Z");
  await db.update(invoices).set({ status: "open", dueDate: "2026-12-31", issuedAt }).where(eq(invoices.id, inv.id));
  const aging = REPORTS.find((r) => r.columns.some((c) => c.key === "days_past_due"))!;
  const look = async (iso: string) => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(iso) });
    const res = await aging.run(db, ctx.orgId, { from: "2026-12-01", to: "2026-12-31", tz: "America/Indiana/Indianapolis" });
    return {
      count: (await paymentExceptionsSummary(db, ctx.orgId)).past_due,
      listed: (await listInvoices(db, rod, { status: "past_due", limit: 500 })).some((r) => r.invoice.id === inv.id),
      days: Number(res.rows.find((r) => r.number === inv.number)!.days_past_due),
    };
  };
  const evening = await look("2027-01-01T01:00:00Z"); // Dec 31, 8 PM
  const nextDay = await look("2027-01-01T15:00:00Z"); // Jan 1, 10 AM
  expect(evening).toMatchObject({ listed: false, days: 0 });
  expect(nextDay).toMatchObject({ listed: true, days: 1 });
  expect(nextDay.count).toBeGreaterThan(evening.count);
  expect(fmtDate(issuedAt)).toBe("Dec 31, 2026");
});
