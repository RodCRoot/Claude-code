import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import pg from "pg";
import { login, USERS } from "./helpers";

/**
 * A pay period from hours to spreadsheet: a missed clock-out stops approval, the manager fixes it, saves the
 * run, approves it and downloads it. Uses a quiet month long ago with two shifts of its own.
 */
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
test.afterAll(() => pool.end());

test("hours, a missed clock-out, approval and the spreadsheet", async ({ page }) => {
  const { id, org_id } = (await pool.query(`select id, org_id from users where email = $1`, [USERS.marcus])).rows[0];
  // An approved run can never be deleted, so each run of this test takes a year of its own.
  const mm = test.info().project.name === "mobile" ? "03" : "04";
  const { y } = (await pool.query(`select y from generate_series(2001, 2019) y where not exists (select 1 from payroll_runs where org_id = $1 and from_date = make_date(y, $2::int, 1)) order by y desc limit 1`, [org_id, mm])).rows[0];
  const month = `${y}-${mm}`;
  await pool.query(`delete from time_entries where user_id = $1 and clock_in < '2019-06-01' and clock_out is null`, [id]);
  await pool.query(`insert into staff_pay_rates (org_id, user_id, label, rate_minor, effective_from) values ($1, $2, 'Coach', 2000, '2001-01-01') on conflict do nothing`, [org_id, id]);
  await pool.query(
    `insert into time_entries (org_id, user_id, clock_in, clock_out, source, original_clock_in, original_clock_out) values
     ($1, $2, $3::timestamptz, $3::timestamptz + interval '4 hours', 'staff', $3::timestamptz, $3::timestamptz + interval '4 hours'),
     ($1, $2, $4::timestamptz, null, 'staff', $4::timestamptz, null)`,
    [org_id, id, `${month}-04T14:00:00Z`, `${month}-05T14:00:00Z`],
  );

  await login(page, USERS.rod);
  const range = `/payroll?from=${month}-01&to=${month}-15`;
  await page.goto(range);
  await page.getByRole("button", { name: "Save as draft run" }).click();
  await expect(page).toHaveURL(/\/payroll\/runs\//);
  page.on("dialog", (d) => d.accept());
  const approve = async () => {
    await page.getByRole("button", { name: "Approve", exact: true }).click();
    const sure = page.getByRole("dialog").getByRole("button").last();
    if (await sure.isVisible().catch(() => false)) await sure.click();
  };
  await approve();
  await expect(page.getByText(/open flag/).first()).toBeVisible();

  await page.getByRole("link", { name: "Open live view to fix flags" }).click();
  await page.locator("summary", { hasText: "Fix" }).last().click();
  await page.getByLabel("Real clock out").last().fill(`${month}-05T12:00`);
  await page.getByLabel("Reason (required, audited)").last().fill("Forgot to clock out; confirmed");
  await page.getByRole("button", { name: /save/i }).filter({ hasNotText: "draft" }).last().click();
  await expect.poll(async () => (await pool.query(`select count(*)::int n from time_entries where user_id = $1 and clock_out is null and clock_in < '2019-06-01'`, [id])).rows[0].n).toBe(0);

  await page.goto("/payroll");
  await page.getByRole("link", { name: new RegExp(`${mm === "03" ? "Mar" : "Apr"} 1.*${y}`) }).first().click();
  await page.getByRole("button", { name: "Recalculate from current entries" }).click();
  await expect.poll(async () => (await pool.query(`select gross_minor from payroll_runs where org_id = $1 and from_date = $2`, [org_id, `${month}-01`])).rows[0].gross_minor).toBeGreaterThan(8000);
  await approve();
  await expect(page.getByText(/numbers are frozen; later/)).toBeVisible();
  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Export CSV" }).click()]);
  expect(file.suggestedFilename()).toBe(`teamwork-payroll-${month}-01-to-${month}-15.csv`);
  expect(await readFile(await file.path(), "utf8")).toContain("Marcus");
});
