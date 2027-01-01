import { expect, test } from "@playwright/test";
import { checkPage, login, USERS } from "./helpers";

test("the owner runs the membership audit, filters it, opens a member and downloads it", async ({ page }) => {
  await login(page, USERS.rod);
  await page.goto("/reports/membership-audit");
  await expect(page.getByRole("heading", { level: 1, name: "Membership audit" })).toBeVisible();
  const rows = page.getByRole("table", { name: "Membership exceptions" }).locator("tbody tr");
  const all = await rows.count();
  expect(all).toBeGreaterThan(0);
  await checkPage(page);

  // A filter shows exactly as many lines as its button says, all of that kind.
  const filters = page.getByRole("navigation", { name: "Filter by exception" }).getByRole("link");
  const [label, count] = (await filters.nth(1).innerText()).split(" · ");
  await filters.nth(1).click();
  await expect(page).toHaveURL(/type=/);
  await expect(filters.nth(1)).toHaveAttribute("aria-current", "true");
  await expect(rows).toHaveCount(Number(count));
  for (const t of await rows.locator("td:first-child").allInnerTexts()) expect(t).toBe(label);
  await filters.first().click();
  await expect(rows).toHaveCount(all);

  const res = await page.request.get((await page.getByRole("link", { name: "Export CSV" }).getAttribute("href"))!);
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toContain("text/csv");

  await rows.locator('a[href*="/membership-status"]').first().click();
  await expect(page).toHaveURL(/\/people\/[0-9a-f-]{36}\/membership-status/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await checkPage(page);
});

test("a parent cannot open the membership audit or its download", async ({ page }) => {
  await login(page, USERS.alex);
  await page.goto("/reports/membership-audit");
  await expect(page.getByRole("table", { name: "Membership exceptions" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Membership audit" })).toHaveCount(0);
  expect((await page.request.get("/api/reports/membership-audit")).status()).toBe(401);
});
