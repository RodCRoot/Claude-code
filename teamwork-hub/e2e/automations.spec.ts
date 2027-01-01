import { expect, test } from "@playwright/test";
import { checkPage, login, one, pool, USERS } from "./helpers";

test("add a ready-made message, approve its wording, switch it on and off", async ({ page }) => {
  const org = (await one<{ org_id: string }>(`select org_id from users where email = $1`, [USERS.rod])).org_id;
  await pool.query(`delete from automation_rules where org_id = $1 and trigger = 'session_reminder'`, [org]);
  await login(page, USERS.rod);
  await page.goto("/messages/automations");
  page.on("dialog", (d) => d.accept());
  await page.getByRole("button", { name: /^Add \d+ ready-made messages?$/ }).click();
  const row = page.getByRole("row").filter({ hasText: "Remind families the day before a class" });
  await expect(page.getByText(/^Added \d+ rules?, all switched off/)).toBeVisible();
  await expect(row).toContainText("disabled");
  await checkPage(page);
  await row.getByRole("button", { name: "Enable" }).click();
  await expect(page.getByText(/still marked sample/)).toBeVisible();

  const { template_id } = await one<{ template_id: string }>(`select template_id from automation_rules where org_id = $1 and trigger = 'session_reminder'`, [org]);
  await page.goto(`/messages/templates/${template_id}`);
  await page.getByLabel(/This is SAMPLE text/).uncheck();
  await page.getByRole("button", { name: "Save template" }).click();
  await expect(page.getByLabel(/This is SAMPLE text/)).not.toBeChecked();
  await expect.poll(async () => (await one<{ is_sample: boolean }>(`select is_sample from message_templates where id = $1`, [template_id])).is_sample).toBe(false);

  await page.goto("/messages/automations");
  await row.getByRole("button", { name: "Enable" }).click();
  await expect(row).toContainText("enabled");
  await row.getByRole("button", { name: "Disable" }).click();
  await expect(row).toContainText("disabled");
});

test("add the standard exercises a gym does not have yet", async ({ page }) => {
  const org = (await one<{ org_id: string }>(`select org_id from users where email = $1`, [USERS.rod])).org_id;
  await pool.query(`delete from exercises where org_id = $1 and name in ('Rower Interval', 'Bike Interval')`, [org]);
  await login(page, USERS.rod);
  await page.goto("/training/exercises");
  await page.getByRole("button", { name: /^Add \d+ standard exercises$/ }).click();
  await expect(page.getByText(/^Added \d+ exercises\. Open any one/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Rower Interval" })).toBeVisible();
  await checkPage(page);
});
