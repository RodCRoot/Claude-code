import { expect, test } from "@playwright/test";
import { checkPage, login, one, USERS } from "./helpers";

test("add a skill, sign an athlete off, and the family sees it", async ({ page, browser }) => {
  const name = `Skill ${test.info().project.name} ${Date.now() % 100000}`;
  const maya = (await one<{ id: string }>(`select p.id from people p join athletes a on a.person_id = p.id where p.first_name = 'Maya' and p.last_name = 'Parker' limit 1`, [])).id;
  await login(page, USERS.rod);
  await page.goto("/settings/skills");
  await page.locator("#sk-new-name").fill(name);
  await page.getByRole("button", { name: "Add skill" }).click();
  await expect(page.getByText(name, { exact: true }).first()).toBeVisible();
  await checkPage(page);

  await page.goto(`/people/${maya}`);
  await page.getByRole("button", { name: `Sign off ${name}` }).click();
  await expect(page.getByRole("button", { name: `Undo ${name}` })).toBeVisible();
  await checkPage(page);

  const family = await (await browser.newContext()).newPage();
  await login(family, USERS.alex);
  await family.goto(`/people/${maya}`);
  await expect(family.getByRole("listitem").filter({ hasText: name })).toContainText("Signed off");
  await expect(family.getByRole("button", { name: new RegExp(name) })).toHaveCount(0);
  await family.context().close();

  await page.goto("/settings/skills");
  await page.getByRole("button", { name: `Archive ${name}` }).click();
  await expect(page.getByRole("button", { name: `Restore ${name}` })).toBeVisible();
});
