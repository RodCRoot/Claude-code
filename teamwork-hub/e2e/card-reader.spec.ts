import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { login, USERS } from "./helpers";

/**
 * Card reader at the desk (Stripe Terminal). Run against `pnpm build && pnpm start` seeded with
 * `pnpm db:fresh`. This spec never needs Stripe: it checks the screens and the honest states the desk
 * sees whether Stripe is connected or not and whether a reader has been chosen or not. It never presses
 * the button that sends a payment to a reader. The real round trip with a simulated reader is the manual
 * script `scripts/stripe-sandbox-check.ts terminal`.
 * Set SHOTS=1 to save screenshots under docs/screenshots/stripe/.
 */
const shot = async (page: Page, name: string) => {
  if (process.env.SHOTS) await page.screenshot({ path: `docs/screenshots/stripe/${test.info().project.name}-${name}.png`, fullPage: true });
};
const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth), `${page.url()} scrolls sideways`).toBeLessThanOrEqual(page.viewportSize()!.width + 1);
const axe = async (page: Page) => {
  const res = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(res.violations.map((v) => `${v.id}: ${v.nodes.length}`), `axe on ${page.url()}`).toEqual([]);
};
/** Exactly one of the three honest states is shown. */
const STATES = [/Stripe is not configured/, /No card reader is set up/, /on the card reader/];
const oneState = async (text: string) => expect(STATES.filter((re) => re.test(text)), `card reader state in: ${text.slice(0, 200)}`).toHaveLength(1);

test("front desk: Card reader is a payment choice at the point of sale and on an open bill, with an honest state", async ({ page }) => {
  await login(page, USERS.erin);
  await page.goto("/billing/pos");
  await expect(page.locator('#paymentKind option[value="reader"]')).toHaveCount(1);
  await expect(page.getByTestId("pos-reader-note")).toContainText("Card reader");
  await shot(page, "pos-payment-choices");
  await noSideScroll(page);

  // Any open bill with a balance (the seed has several). Nothing is sent to a reader in this spec.
  await page.goto("/billing/invoices");
  const hrefs = await page.locator('a[href^="/billing/invoices/"]').evaluateAll((as) => [...new Set(as.map((a) => a.getAttribute("href")!))].filter((h) => /^\/billing\/invoices\/[0-9a-f-]{36}$/.test(h)));
  let found = false;
  for (const h of hrefs.slice(0, 40)) {
    await page.goto(h);
    if (await page.getByText("Record offline payment").count()) {
      found = true;
      break;
    }
  }
  expect(found, "an open bill with a balance exists in the seed").toBe(true);

  const card = page.locator("#card-reader");
  await expect(card).toContainText("Card reader");
  await expect(card).toContainText("At the desk");
  await oneState(await card.innerText());
  // Nothing claims a payment: the bill is still open and the other ways to pay are still offered.
  await expect(card.getByTestId("reader-status")).toHaveCount(0);
  await expect(page.getByText("Record offline payment")).toBeVisible();
  await expect(page.locator("dl", { hasText: "Balance due" })).toContainText(/Paid \(settled\)\s*\$0\.00/);
  await card.scrollIntoViewIfNeeded();
  await shot(page, "invoice-card-reader");
  await noSideScroll(page);
  await axe(page);

  // The status endpoint the waiting panel polls: staff get "not found" for an unknown payment, never a state.
  const unknown = await page.request.get("/api/billing/terminal/00000000-0000-4000-8000-000000000000");
  expect(unknown.status()).toBe(404);
  expect((await page.request.get("/api/billing/terminal/not-a-uuid")).status()).toBe(404);
});

test("the reader status endpoint is for billing staff only", async ({ page, playwright }) => {
  const anon = await playwright.request.newContext({ baseURL: test.info().project.use.baseURL });
  expect((await anon.get("/api/billing/terminal/00000000-0000-4000-8000-000000000000", { maxRedirects: 0 })).status()).not.toBe(200);
  await anon.dispose();
  await login(page, USERS.alex);
  expect((await page.request.get("/api/billing/terminal/00000000-0000-4000-8000-000000000000")).status()).toBe(403);
});

test("settings: the owner sees where readers are chosen, and that nothing is created in Stripe from here", async ({ page }) => {
  await login(page, USERS.rod);
  await page.goto("/settings/payments");
  const card = page.locator("#card-reader");
  await expect(card).toContainText("Card reader at the desk");
  await expect(card).toContainText("It never creates or changes anything in Stripe");
  const text = await card.innerText();
  expect([/Stripe is not configured/, /Readers could not be listed/, /No readers in the Stripe account yet/, /Readers the desk may use/].filter((re) => re.test(text)), text.slice(0, 200)).toHaveLength(1);
  await card.scrollIntoViewIfNeeded();
  await shot(page, "settings-card-reader");
  await noSideScroll(page);
  await axe(page);
});
