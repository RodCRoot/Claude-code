import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import pg from "pg";
import { login, USERS } from "./helpers";

/**
 * The front desk's day: find a member, open the class, see who owes money or a form, check people in,
 * add a walk-in; and a parent checking in from their own phone with the code on the kiosk.
 * Run against `pnpm build && pnpm start` seeded with `pnpm db:seed`. Nothing is charged or sent.
 */
test.describe.configure({ mode: "serial" });

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
test.afterAll(() => pool.end());
const one = async <T,>(q: string, args: unknown[] = []) => (await pool.query(q, args)).rows[0] as T;
const checkPage = async (page: Page) => {
  // Colors fade for a moment after a click; measure them once they have settled.
  await page.evaluate(() => Promise.allSettled(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished)));
  expect(await page.evaluate(() => document.documentElement.scrollWidth), `${page.url()} scrolls sideways`).toBeLessThanOrEqual(page.viewportSize()!.width + 1);
  const res = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(res.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(" ")}`), `axe on ${page.url()}`).toEqual([]);
};

/** A class starting in 20 minutes with these athletes booked on a comp, so no credits are involved. */
async function classNow(title: string, emailsOrNames: string[]) {
  const s = await one<{ id: string }>(
    `insert into schedule_sessions (org_id, service_type_id, title, starts_at, ends_at, timezone, capacity, waitlist_capacity, visibility)
     select org_id, id, $1, now() + interval '20 minutes', now() + interval '80 minutes', 'America/Indiana/Indianapolis', 10, 0, 'members' from service_types where kind = 'class' and org_id = (select org_id from users where email = $2) limit 1 returning id`,
    [title, USERS.rod],
  );
  for (const n of emailsOrNames)
    await pool.query(
      `insert into bookings (org_id, session_id, athlete_id, status, entitlement_source) select a.org_id, $1, a.id, 'booked', 'comp' from athletes a join people p on p.id = a.person_id where p.first_name || ' ' || p.last_name = $2`,
      [s.id, n],
    );
  return s.id;
}

test("find a member from any page by typing part of a name", async ({ page, isMobile }) => {
  await login(page, USERS.erin);
  await page.goto("/billing/invoices");
  if (isMobile) await page.getByRole("button", { name: /search/i }).first().click();
  const box = page.getByRole("combobox", { name: /search/i }).first();
  await box.fill("may par");
  await expect(page.getByRole("option", { name: /Maya Parker/ })).toBeVisible();
  await box.press("Enter");
  await page.waitForURL(/\/people\/[0-9a-f-]{36}/);
  await expect(page.getByRole("heading", { name: "Maya Parker" })).toBeVisible();
});

test("roster shows what is owed, checks people in, and takes a walk-in in one step", async ({ page }) => {
  const id = await classNow("E2E desk class", ["Maya Parker", "Eli Parker"]);
  await pool.query(
    `insert into invoices (org_id, payer_account_id, number, status, subtotal_minor, total_minor, due_date)
     select pb.org_id, pb.id, 'E2E-' || substr(gen_random_uuid()::text, 1, 8), 'open', 4200, 4200, current_date - 10 from payer_accounts pb join payer_beneficiaries b on b.payer_account_id = pb.id join athletes a on a.id = b.athlete_id join people p on p.id = a.person_id where p.first_name = 'Maya' and p.last_name = 'Parker' limit 1`,
  );
  await login(page, USERS.erin);
  await page.goto(`/schedule/sessions/${id}`);
  const maya = page.getByRole("row", { name: /Maya Parker/ });
  await expect(maya.getByTestId("roster-alerts")).toContainText("Past due $");
  await checkPage(page);
  await maya.getByRole("button", { name: "Check in Maya Parker" }).click();
  await expect(maya).toContainText("Checked in");

  await page.getByLabel("Add athlete").fill("leo riv");
  await page.getByRole("option", { name: /Leo Rivera/ }).click();
  await page.getByText("Comp or override").click();
  await page.getByLabel("Comp (no credit)", { exact: true }).check();
  await page.getByLabel("Reason: Comp (no credit)").fill("Browser test");
  await page.getByLabel("Skip form and age checks", { exact: true }).check();
  await page.getByLabel("Reason: Skip form and age checks").fill("Browser test");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.getByRole("row", { name: /Leo Rivera/ })).toContainText("Checked in");

  page.once("dialog", (d) => void d.accept());
  await page.getByRole("button", { name: "Check in all 1" }).click();
  await expect(page.getByRole("row", { name: /Eli Parker/ })).toContainText("Checked in");
  expect((await one<{ n: number }>(`select count(*)::int as n from bookings where session_id = $1 and status = 'attended'`, [id])).n).toBe(3);
});

test("a parent scans the kiosk code, signs in, and checks their child in", async ({ page, browser }) => {
  const id = await classNow("E2E door class", ["Maya Parker"]);
  await login(page, USERS.erin);
  await page.goto("/kiosk");
  await expect(page.getByRole("img", { name: /QR code/ })).toBeVisible();
  await checkPage(page);
  expect((await page.request.get("/kiosk/code")).headers()["cache-control"]).toContain("no-store");
  // The link inside the picture, made the way the kiosk makes it.
  const { createHmac } = await import("node:crypto");
  const org = (await one<{ org_id: string }>(`select org_id from users where email = $1`, [USERS.erin])).org_id;
  const minute = Math.floor(Date.now() / 60_000);
  const secret = process.env.SESSION_SECRET;
  test.skip(!secret, "needs SESSION_SECRET of the running server");
  const code = `${minute.toString(36)}.any.${createHmac("sha256", secret!).update(`door:${org}:${minute}:any`).digest("base64url").slice(0, 24)}`;

  const phone = await (await browser.newContext({ baseURL: test.info().project.use.baseURL, viewport: { width: 390, height: 844 } })).newPage();
  await phone.goto(`/here?c=${code}`);
  await expect(phone).toHaveURL(/\/login\?next=/);
  await phone.fill("#email", USERS.alex);
  await phone.fill("#password", "teamwork-demo-1");
  await phone.getByRole("button", { name: "Sign in" }).click();
  await phone.waitForURL(/\/here\?c=/);
  const card = phone.locator("div", { hasText: "E2E door class" }).last();
  await expect(card).toBeVisible();
  await checkPage(phone);
  const before = await phone.getByText("✓ Checked in").count();
  await phone.locator("form", { has: phone.locator(`input[value="${(await one<{ id: string }>(`select id from bookings where session_id = $1`, [id])).id}"]`) }).getByRole("button").click();
  await expect(phone.getByText("✓ Checked in")).toHaveCount(before + 1);
  expect(await one(`select status, check_in_method from bookings where session_id = $1`, [id])).toEqual({ status: "attended", check_in_method: "self" });
  await phone.goto("/here?c=old");
  await expect(phone.getByText("Scan the code again")).toBeVisible();
  await phone.context().close();
});

test("bill search finds a payer and pages stay within the list", async ({ page }) => {
  await login(page, USERS.erin);
  await page.goto("/billing/invoices");
  await page.locator("#list-q").fill("parker");
  await page.locator("#list-q").press("Enter");
  await expect(page).toHaveURL(/q=parker/);
  await expect(page.getByRole("table").first()).toContainText("Parker");
  await page.goto("/billing/invoices?q=zzzznobody");
  await expect(page.getByText(/Nothing found for/)).toBeVisible();
});

test("the owner changes the request deadlines", async ({ page }) => {
  await login(page, USERS.rod);
  await page.goto("/people/requests");
  await page.getByText("Change deadlines").click();
  await page.locator("#rs-slaBreachDays").fill("6");
  await page.getByRole("button", { name: "Save deadlines" }).click();
  await expect(page.getByText("overdue after 6")).toBeVisible();
});

test("from a profile to a saved hold in three clicks, one form at a time", async ({ page }) => {
  // A fresh membership per run, so the hold cap never carries over.
  const m = await one<{ id: string; person_id: string }>(
    `with src as (select m.*, a.person_id from memberships m join athletes a on a.id = m.athlete_id join people p on p.id = a.person_id where p.first_name = 'Maya' and p.last_name = 'Parker' and m.status = 'active' and m.kind = 'regular' limit 1),
      p as (insert into people (org_id, first_name, last_name, status) select org_id, 'Holdtest', substr(gen_random_uuid()::text, 1, 6), 'active' from src returning id, org_id),
      a as (insert into athletes (org_id, person_id) select org_id, id from p returning id, person_id),
      n as (insert into memberships (org_id, athlete_id, payer_account_id, product_version_id, status, kind, start_date, billing_anchor_day, next_bill_date, billing_provider)
        select src.org_id, a.id, src.payer_account_id, src.product_version_id, 'active', 'regular', current_date - 40, 1, current_date + 20, 'manual' from src, a returning id)
     select n.id, a.person_id from n, a`,
  );
  await login(page, USERS.erin);
  await page.goto(`/people/${m.person_id}`);
  await page.getByRole("link", { name: "Hold, change or cancel" }).click();
  await page.waitForURL(/\/billing\/memberships\//);
  await expect(page.getByLabel("Firm restart date")).toHaveCount(0);
  await checkPage(page);
  await page.getByRole("link", { name: "Cancel membership" }).click();
  await expect(page.getByRole("button", { name: "Schedule cancellation" })).toBeVisible();
  await expect(page.getByText("If the family cancels today")).toBeVisible();
  await page.getByRole("link", { name: "Put on hold" }).click();
  await expect(page.getByRole("button", { name: "Schedule cancellation" })).toHaveCount(0);
  await checkPage(page);
  await page.locator("#hr").fill("Browser test");
  await page.getByRole("button", { name: "Save hold" }).click();
  await expect.poll(async () => (await one<{ n: number }>(`select count(*)::int as n from membership_holds where membership_id = $1`, [m.id])).n).toBe(1);
  await page.goto(`/people/${m.person_id}?tab=edit`);
  await expect(page.locator("#p-first")).toHaveValue("Holdtest");
  await checkPage(page);
});

test("a coach records a movement screen and the family sees it", async ({ page, browser }) => {
  const id = (await one<{ id: string }>(`select a.id from athletes a join people p on p.id = a.person_id join users u on u.person_id = p.id where u.email = $1`, [USERS.maya])).id;
  await login(page, USERS.marcus);
  await page.goto(`/performance/${id}#movement-screen`);
  const card = page.locator("#movement-screen");
  await card.getByText("Record a screen").click();
  for (const box of await card.locator("details select").all()) await box.selectOption("2");
  await card.locator("#hurdle_step_left").selectOption("3");
  await card.getByLabel("Pain on the shoulder check").check();
  await checkPage(page);
  await card.getByRole("button", { name: "Save screen" }).click();
  await expect(card.getByText("12 of 21", { exact: true })).toBeVisible();
  await expect(card.getByText(/Pain: shoulder mobility/)).toBeVisible();
  const home = await (await browser.newContext({ baseURL: test.info().project.use.baseURL, viewport: page.viewportSize() })).newPage();
  await login(home, USERS.alex);
  await home.goto(`/performance/${id}`);
  await expect(home.locator("#movement-screen").getByText("12 of 21", { exact: true })).toBeVisible();
  await expect(home.getByText("Record a screen")).toHaveCount(0);
  await home.context().close();
});

test("a snow day: see what it cancels, close, families see it, reopen", async ({ page, browser }) => {
  // A day of its own per screen size, with one class on it.
  const mobile = test.info().project.name === "mobile";
  const { day } = await one<{ day: string }>(`select to_char((now() at time zone 'America/Indiana/Indianapolis')::date + $1::int, 'YYYY-MM-DD') as day`, [mobile ? 5 : 4]);
  await login(page, USERS.erin);
  await page.goto("/schedule");
  await page.getByRole("link", { name: "Close the gym" }).click();
  await page.getByLabel("Day", { exact: false }).first().fill(day);
  await page.locator("#cl-reason").fill("Snow");
  await page.getByRole("button", { name: "See what this cancels" }).click();
  await expect(page.getByText("Nothing has changed yet")).toBeVisible();
  await checkPage(page);
  page.on("dialog", (d) => d.accept());
  const go = async (name: string) => {
    await page.getByRole("button", { name, exact: true }).click();
    const sure = page.getByRole("dialog").getByRole("button").last();
    if (await sure.isVisible().catch(() => false)) await sure.click();
  };
  await go("Close the gym");
  await expect(page.getByRole("button", { name: "Reopen", exact: true })).toBeVisible();
  const left = async () => (await one<{ n: number }>(`select count(*)::int n from schedule_sessions where status = 'scheduled' and (starts_at at time zone timezone)::date = $1::date and org_id = (select org_id from users where email = $2)`, [day, USERS.erin])).n;
  expect(await left()).toBe(0);

  const home = await (await browser.newContext({ baseURL: test.info().project.use.baseURL, viewport: page.viewportSize() })).newPage();
  await login(home, USERS.alex);
  await expect(home.getByText(/^Closed .*Snow/)).toBeVisible();
  await home.goto(`/schedule?date=${day}`);
  await expect(home.getByText(/^Closed .*Snow/)).toBeVisible();
  await checkPage(home);
  await home.context().close();

  await go("Reopen");
  await expect(page.getByText("None.")).toBeVisible();
});
