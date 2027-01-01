import { expect, test } from "@playwright/test";
import { checkPage, login, one, pool, USERS } from "./helpers";

test("make a group, add an athlete and a coach, archive it", async ({ page, browser }) => {
  const name = `Winter ${test.info().project.name} ${Date.now() % 100000}`;
  await login(page, USERS.erin);
  await page.goto("/people/groups");
  await checkPage(page);
  await page.locator("#g-name").fill(name);
  await page.getByRole("button", { name: "Create group" }).click();
  await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();
  await page.locator("#g-add").fill("Harper");
  await page.getByRole("option", { name: /Harper/ }).first().click();
  await page.getByRole("button", { name: "Add to group" }).click();
  await expect(page.getByRole("heading", { name: "Athletes (1)" })).toBeVisible();

  const { id, person } = await one<{ id: string; person: string }>(`select u.id, (select a.person_id from group_members gm join athletes a on a.id = gm.athlete_id join groups g on g.id = gm.group_id where g.name = $2) as person from users u where u.email = $1`, [USERS.tess, name]);
  await page.getByLabel("Coach to add").selectOption(id);
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.getByText("No coach yet.")).toHaveCount(0);
  await checkPage(page);

  const coach = await (await browser.newContext({ baseURL: test.info().project.use.baseURL, viewport: page.viewportSize() })).newPage();
  await login(coach, USERS.tess);
  await coach.goto(`/people/${person}`);
  await expect(coach.getByText(name).first()).toBeVisible();
  await coach.context().close();

  page.on("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Archive group" }).click();
  await expect(page.getByRole("button", { name: "Bring back" })).toBeVisible();
});

test("tick people in the list and change them together", async ({ page }) => {
  test.skip(test.info().project.name === "mobile", "The tick boxes are on the table, which phones do not show.");
  await login(page, USERS.erin);
  const tag = `Bulk ${Date.now() % 1000000}`;
  await page.goto("/people?kind=all");
  page.on("dialog", (d) => d.accept());
  await page.locator('input[name="personId"]').nth(0).check();
  await page.locator('input[name="personId"]').nth(1).check();
  await expect(page.getByText("2 people selected")).toBeVisible();
  await page.getByLabel("What to do").selectOption("tag");
  await page.getByLabel("Tag", { exact: true }).last().fill(tag);
  await checkPage(page);
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByText(`Tagged 2 with "${tag}".`)).toBeVisible();
  await expect(page.locator('input[name="personId"]:checked')).toHaveCount(0);

  await page.getByLabel("Select everyone on this page").check();
  await page.getByRole("button", { name: /^Select all \d+ in this list$/ }).click();
  await page.getByLabel("What to do").selectOption("tag");
  await page.getByLabel("Tag", { exact: true }).last().fill(`${tag} all`);
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByText(new RegExp(`^Tagged \\d+ with "${tag} all"\\.`))).toBeVisible();
  const { n, all } = await one<{ n: number; all: number }>(
    `select (select count(*)::int from person_tags pt join tags t on t.id = pt.tag_id where t.name = $2) as n, (select count(*)::int from people where archived_at is null and org_id = (select org_id from users where email = $1)) as all`,
    [USERS.erin, `${tag} all`],
  );
  expect(n).toBe(all);

  const down = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download list" }).click();
  expect((await down).suggestedFilename()).toMatch(/^people-\d{4}-\d\d-\d\d\.csv$/);
});

test("change one athlete's group and coach from their profile", async ({ page }) => {
  const { id } = await one<{ id: string }>(`select p.id from people p join athletes a on a.person_id = p.id where p.first_name = 'Zoe' limit 1`);
  await login(page, USERS.erin);
  await page.goto(`/people/${id}?tab=edit`);
  const card = page.locator("#groups");
  const add = card.getByLabel("Add to coaches");
  const pick = await add.locator("option:not([disabled])").first().innerText();
  await add.selectOption({ label: pick });
  await card.getByRole("button", { name: "Add" }).last().click();
  await expect(card.getByRole("button", { name: `Remove ${pick}` })).toBeVisible();
  await checkPage(page);
  await card.getByRole("button", { name: `Remove ${pick}` }).click();
  await expect(card.getByRole("button", { name: `Remove ${pick}` })).toHaveCount(0);
});

test("find a duplicate, compare, merge, and the old link still works", async ({ page }) => {
  const last = `Copy${test.info().project.name}${Date.now() % 100000}`;
  const add = async (email: string, phone: string | null) =>
    (await pool.query(`insert into people (org_id, first_name, last_name, email, phone) select org_id, 'Dana', $1, $2, $3 from users where email = $4 returning id`, [last, email, phone, USERS.rod])).rows[0].id as string;
  const keep = await add("dana.copy@example.test", null);
  const dup = await add("dana.copy@example.test", "8125550123");
  await login(page, USERS.rod);
  await page.goto("/people/merge");
  await page.getByRole("listitem").filter({ hasText: last }).getByRole("link", { name: /Compare/ }).click();
  await expect(page.getByText("Nothing has changed yet")).toBeVisible();
  await expect(page.getByText("The kept record gains: phone")).toBeVisible();
  await checkPage(page);
  page.on("dialog", (d) => d.accept());
  await page.getByRole("button", { name: /^Merge into Dana/ }).click();
  await expect(page.getByText(/^Merged\./)).toBeVisible();
  await page.goto(`/people/${dup}`);
  await expect(page).toHaveURL(new RegExp(keep));
});
