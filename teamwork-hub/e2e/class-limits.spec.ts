import { expect, test } from "@playwright/test";
import { checkPage, login, one, pool, USERS } from "./helpers";

/** A plan with a number of classes per calendar month: the owner makes it, and the family sees how much is used. */
test("a monthly class limit can be set on a plan and the family sees how much is used", async ({ page }) => {
  const name = `Browser Monthly ${Date.now().toString(36)}`;
  await login(page, USERS.rod);
  await page.goto("/billing/products");
  const form = page.locator("form:has(#pname)");
  await form.locator("#pname").fill(name);
  await form.locator('[name="kind"]').selectOption("recurring_membership");
  await form.locator('[name="price"]').fill("90");
  await form.locator('[name="interval"]').selectOption("month");
  await form.locator('[name="classesPerWeek"]').fill("2");
  await form.locator('[name="classesPerMonth"]').fill("8");
  await form.getByRole("button", { name: "Create product" }).click();
  await expect(form.getByText(/not both/).last()).toBeVisible();
  await form.locator('[name="name"]').fill(name);
  await form.locator('[name="kind"]').selectOption("recurring_membership");
  await form.locator('[name="price"]').fill("90");
  await form.locator('[name="interval"]').selectOption("month");
  await form.locator('[name="classesPerWeek"]').fill("");
  await form.locator('[name="classesPerMonth"]').fill("8");
  await form.getByRole("button", { name: "Create product" }).click();
  await expect(page.getByText(name).first()).toBeVisible();
  await expect(page.getByText(/8x\/month/).first()).toBeVisible();
  await checkPage(page);

  // Put Eli on it for a moment and look at the family's page.
  const pv = await one<{ id: string }>("select v.id from product_versions v join products p on p.id = v.product_id where p.name = $1", [name]);
  const m = await one<{ id: string; product_version_id: string }>(
    "select m.id, m.product_version_id from memberships m join athletes a on a.id = m.athlete_id join people p on p.id = a.person_id where p.first_name in ('Eli','Maya') and p.last_name = 'Parker' and m.status = 'active' order by p.first_name limit 1",
  );
  try {
    await pool.query("update memberships set product_version_id = $1 where id = $2", [pv.id, m.id]);
    await page.context().clearCookies();
    await login(page, USERS.alex);
    await page.goto("/schedule/reservations");
    await expect(page.getByText(/\d+ of 8 used or booked this month/)).toBeVisible();
    await checkPage(page);
  } finally {
    await pool.query("update memberships set product_version_id = $1 where id = $2", [m.product_version_id, m.id]);
  }
});
