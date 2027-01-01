import { randomUUID } from "node:crypto";
import http from "node:http";
import { expect, test, type Page } from "@playwright/test";
import pg from "pg";
import { login, USERS } from "./helpers";

/** A new family picks a time on the public schedule, staff give it to them in one tap, and the schedule can be framed by another website. */
test.describe.configure({ mode: "serial" });
const letters = () => Array.from({ length: 7 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width + 1);
const run = letters();
const TITLE = `Assessment ${run}`;
const CLASS = `Open class ${run}`;
const ids = { assessment: randomUUID(), cls: randomUUID() };
let pool: pg.Pool;

test.beforeAll(async () => {
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const add = (id: string, title: string, kind: string, days: number) =>
    pool.query(
      `insert into schedule_sessions (id, org_id, service_type_id, title, starts_at, ends_at, timezone, capacity, visibility, is_demo)
       select $1, st.org_id, st.id, $2, date_trunc('hour', now()) + ($4 || ' days')::interval, date_trunc('hour', now()) + ($4 || ' days')::interval + interval '1 hour', o.timezone, 1, 'public', true
       from service_types st join organizations o on o.id = st.org_id where st.kind = $3 order by st.name limit 1`,
      [id, title, kind, String(days)],
    );
  expect((await add(ids.assessment, TITLE, "assessment", 3)).rowCount).toBe(1);
  expect((await add(ids.cls, CLASS, "class", 4)).rowCount).toBe(1);
});
test.afterAll(async () => {
  await pool.query("update leads set assessment_session_id = null where assessment_session_id = $1", [ids.assessment]);
  await pool.query("delete from schedule_sessions where id = any($1)", [[ids.assessment, ids.cls]]);
  await pool.end();
});

test("a family asks for a time and staff give it to them", async ({ page }) => {
  const surname = `Zd${letters()}`;
  // Its own address, so reruns do not add up to the hourly limit on inquiries from one connection.
  await page.setExtraHTTPHeaders({ "x-forwarded-for": `198.51.100.${1 + Math.floor(Math.random() * 254)}` });
  await page.goto("/classes");
  await noSideScroll(page);
  await page.getByRole("link", { name: new RegExp(`Request this time: ${TITLE}`) }).click();
  await expect(page.getByTestId("asked-session")).toContainText("not booked until we confirm");
  await expect(page.getByText(TITLE)).toBeVisible();
  await noSideScroll(page);
  await page.locator("#contactFirstName").fill("Pat");
  await page.locator("#contactLastName").fill(surname);
  await page.locator("#email").fill(`pat.${surname.toLowerCase()}@example.test`);
  await page.locator("#athleteFirstName").fill("Kit");
  await page.locator("#athleteLastName").fill(surname);
  await page.locator("#athleteAge").fill("14");
  await page.getByRole("button", { name: "Send inquiry" }).click();
  await expect(page.getByTestId("thanks-session")).toContainText(TITLE);
  await expect(page.getByTestId("thanks-session")).toContainText("not booked yet");

  await login(page, USERS.erin);
  await page.goto(`/people/leads?q=${surname}&view=list`);
  await page.getByRole("link", { name: new RegExp(surname) }).first().click();
  await expect(page.getByTestId("asked-for")).toContainText("1 open. Nothing is booked yet.");
  await noSideScroll(page);
  await page.getByRole("button", { name: "Give them this time" }).click();
  await expect(page.getByTestId("asked-for")).toHaveCount(0);
  await expect(page.locator("p", { hasText: "Scheduled:" })).toContainText(TITLE);
  // A confirmation is written for staff to check; nothing is sent until they press the button.
  await expect(page.locator("#lm-subject")).toHaveValue("Your assessment time");
  await expect(page.locator("#lm-body")).toHaveValue(new RegExp(`^Hi Pat, Kit is set for ${TITLE} on `));

  // The session shows who is coming and counts the spot as taken.
  const lead = page.url();
  await page.goto(`/schedule/sessions/${ids.assessment}`);
  await expect(page.getByTestId("new-families")).toContainText(surname);
  await expect(page.getByTestId("new-families")).toContainText("14 yrs");
  await noSideScroll(page);

  // The only spot is taken, so the public schedule stops offering it and an old link says so.
  await page.goto("/classes");
  await expect(page.locator("li", { hasText: TITLE })).toContainText("Full");
  await page.goto(`/inquire?session=${ids.assessment}`);
  await expect(page.getByTestId("asked-session")).toContainText("full now");
  await page.goto(`/inquire?session=${randomUUID()}`);
  await expect(page.getByText("That time is no longer available")).toBeVisible();

  // Once converted, the lead page says a booking is still needed and offers it.
  await page.goto(`${lead}/convert`);
  await page.locator('input[name="dateOfBirth"]').fill("2012-05-05");
  await page.getByRole("button", { name: "Convert to athlete" }).click();
  await expect(page.getByTestId("to-book")).toBeVisible();
  await expect(page.getByRole("button", { name: "Book Kit in" })).toBeVisible();
  await noSideScroll(page);
});

test("the owner turns on the schedule for another website, and it shows there", async ({ page, baseURL }) => {
  await login(page, USERS.rod);
  await page.goto("/settings");
  const card = page.locator("#schedule-embed");
  await card.getByRole("button", { name: /Turn (on|off)/ }).waitFor();
  if (await card.getByRole("button", { name: "Turn off" }).isVisible()) await card.getByRole("button", { name: "Turn off" }).click();
  await expect(card.getByRole("button", { name: "Turn on" })).toBeVisible();
  expect((await page.request.get("/embed/classes")).status()).toBe(404);
  await card.getByRole("button", { name: "Turn on" }).click();
  await expect(card.getByLabel("Code to paste into your website")).toHaveValue(/<iframe src=".*\/embed\/classes"/);
  await noSideScroll(page);

  // A stand-in for the gym's website, on a different origin.
  const site = http.createServer((_q, r) => r.setHeader("content-type", "text/html").end(`<h1>Gym site</h1><iframe title="Class schedule" width="100%" height="700" src="${baseURL}/embed/classes"></iframe>`));
  await new Promise<void>((ok) => site.listen(0, "127.0.0.1", ok));
  try {
    await page.goto(`http://127.0.0.1:${(site.address() as { port: number }).port}/`);
    const link = page.frameLocator("iframe").getByRole("link", { name: new RegExp(`Ask to try it: ${CLASS}`) });
    await expect(link).toBeVisible();
    const [form] = await Promise.all([page.context().waitForEvent("page"), link.click()]);
    await expect(form.getByRole("heading", { level: 1, name: "Tell us about the athlete" })).toBeVisible();
    await expect(form.getByText(CLASS)).toBeVisible();
    await form.close();
  } finally {
    site.close();
  }
  await page.goto("/settings");
  await card.getByRole("button", { name: "Turn off" }).click();
  await expect(card.getByRole("button", { name: "Turn on" })).toBeVisible();
});
