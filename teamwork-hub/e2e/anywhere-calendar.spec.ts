import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { login, USERS } from "./helpers";

/**
 * Linked calendars, the one calendar, recommended training times and the after-activity check in
 * the browser (run against `pnpm build && pnpm start` seeded with `pnpm db:fresh`, with
 * CALENDAR_TOKEN_KEY set, in demo mode).
 *
 * Nothing here reaches the internet: every address is on `calendar.example`, a name reserved for
 * documentation, and in demo mode the server answers those from its built-in sample generator.
 * The tests clean up after themselves (the link Maya adds is removed again), so both projects
 * and a second run on the same database see the same starting point.
 */
const TESS = "tess.demo@teamwork-hub.test"; // coaches the youth group Ava is in
const NOTE = "Based on the schedule only. It does not look at how anyone feels and it is not clearance to train. Nothing is booked for you.";
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

const sentTable = (page: Page) => page.getByRole("table", { name: "After-activity checks sent in the last 90 days" });

async function expectNoAxeViolations(page: Page) {
  const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
}

test("athlete links a calendar from a preview, sees it on the calendar, answers a check and removes the link", async ({ page }, info) => {
  const label = `Club schedule ${info.project.name}`;
  const secret = `sample-e2e-${info.project.name}`;
  const linkItem = page.getByRole("listitem").filter({ hasText: label }).filter({ hasText: "calendar.example" });
  const remove = async () => {
    page.once("dialog", (d) => void d.accept());
    await linkItem.getByText(`Change or remove: ${label}`).click();
    await linkItem.getByRole("button", { name: "Remove this calendar" }).click();
    await expect(linkItem).toHaveCount(0);
  };

  await login(page, USERS.maya);
  await page.goto("/anywhere/calendar");
  await expect(page.getByRole("heading", { level: 1, name: "My calendar" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Linked calendars" })).toBeVisible();
  // A run that stopped half way may have left the link behind: start clean.
  if (await linkItem.count()) await remove();

  // Recommended training times say what they are based on, in one line.
  await expect(page.getByRole("heading", { name: "Recommended training times" })).toBeVisible();
  await expect(page.getByText(NOTE)).toBeVisible();

  // An address that is not https is refused before anything is read.
  const form = page.locator("form").filter({ has: page.locator("#cl-url") });
  if (!(await page.locator("#cl-url").isVisible())) await page.getByText("Link a calendar", { exact: true }).click();
  await page.fill("#cl-label", label);
  await page.selectOption("#cl-content", "team");
  await page.fill("#cl-url", "http://calendar.example/team/plain.ics");
  await form.getByRole("button", { name: "Read and preview" }).click();
  await expect(form.getByRole("alert")).toContainText("https");

  // Paste the link: fetch, then a preview. Nothing is on the calendar yet.
  await page.fill("#cl-url", `webcal://calendar.example/team/club-${info.project.name}.ics?key=${secret}`);
  await form.getByRole("button", { name: "Read and preview" }).click();
  await expect(linkItem.getByText(/Preview: \d+ events found/)).toBeVisible();
  await expect(linkItem.getByRole("list", { name: "First events found" })).toContainText("Team practice");
  await expect(linkItem.getByText("Nothing is added until you confirm.")).toBeVisible();
  // Only the host and a masked tail are shown. The address itself is never sent back to the page.
  await expect(linkItem).toContainText(/calendar\.example · ends in \w{4}/);
  expect(await page.content()).not.toContain(secret);

  await linkItem.getByRole("button", { name: "Add these to the calendar" }).click();
  await expect(linkItem.getByText(/Last refreshed/)).toBeVisible();
  expect(await page.content()).not.toContain(secret);

  // The events are on the calendar, by day, with the kind in words.
  await page.goto("/anywhere/calendar?view=list");
  await expect(page.getByRole("heading", { level: 2, name: /^Week of/ })).toBeVisible();
  await expect(page.getByText("Team practice").first()).toBeVisible();
  await expectNoAxeViolations(page);
  await page.goto("/anywhere/calendar?view=month");
  await expect(page.getByRole("heading", { level: 2, name: /^[A-Z][a-z]+ \d{4}$/ })).toBeVisible();
  await expect(page.getByText("Pick a day number to open that week as a list.")).toBeVisible();
  await expectNoAxeViolations(page);

  // "Refresh now" straight after linking is held back by the rate limit, in plain words.
  await page.goto("/anywhere/calendar");
  await linkItem.getByRole("button", { name: /^Refresh now/ }).click();
  await expect(linkItem.getByRole("alert").or(linkItem.getByRole("status"))).toBeVisible();

  // A finished event from that calendar is waiting for a check.
  await page.goto("/anywhere/checks");
  await expect(page.getByRole("heading", { level: 1, name: "My after checks" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Waiting for a check" })).toBeVisible();
  await expectNoAxeViolations(page);
  // On a second run the day answered last time is taken back by the new link, so it may already be sent.
  const waiting = page.getByRole("listitem").filter({ hasText: label }).getByRole("link", { name: /How did it go\?/ });
  const fresh = (await waiting.count()) > 0;
  if (fresh) await waiting.first().click();
  else await sentTable(page).getByRole("row").filter({ hasText: "Tournament next weekend" }).first().getByRole("link", { name: /^Open\b/ }).click();
  await page.waitForURL(/\/anywhere\/check\//);
  await expect(page.getByRole("heading", { name: fresh ? "How did it go?" : "Change the answers" })).toBeVisible();
  await expectNoAxeViolations(page);

  await page.getByText("Yes", { exact: true }).click();
  // Minutes come pre-filled (from the event, or from what was sent before).
  await expect(page.locator("#ac-min")).toHaveValue(/^\d+$/);
  await page.fill("#ac-min", "80");
  await page.locator('label:has(input[name="rpe"][value="7"])').click();
  await page.fill("#ac-well", "Stayed in front of my player");
  await page.fill("#ac-improve", "Free throws");
  // "How do you feel you played?" is asked after a game only.
  const played = page.locator('label:has(input[name="playedRating"][value="4"])');
  if (await played.count()) await played.click();
  await page.getByText("No, all good", { exact: true }).click();
  await page.fill("#ac-note", "Tournament next weekend");
  await expectNoAxeViolations(page);
  await page.getByRole("button", { name: fresh ? "Send" : "Update the answers" }).click();
  await expect(page.getByText("Thanks. Your coach can see it now.")).toBeVisible();
  // The same page now offers to change what was sent.
  await expect(page.getByRole("heading", { name: "Change the answers" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Update the answers" })).toBeVisible();

  // History and the trend table (a table, not only a picture).
  await page.goto("/anywhere/checks");
  const row = sentTable(page).getByRole("row").filter({ hasText: "Tournament next weekend" }).first();
  await expect(row).toContainText("Took part");
  await expect(row).toContainText("80");
  await expect(page.getByRole("heading", { name: "Trends by week" })).toBeVisible();

  // Removing the link is confirmed first; the day that was answered stays in the history.
  await page.goto("/anywhere/calendar");
  await remove();
  await page.goto("/anywhere/checks");
  await expect(sentTable(page).getByRole("row").filter({ hasText: "Tournament next weekend" }).first()).toContainText("Took part");
});

test("a guardian sees the linked calendars by site name and a masked tail only, with the recommended times", async ({ page }) => {
  await login(page, USERS.chris);
  await page.goto("/anywhere/calendar");
  await expect(page.getByRole("heading", { level: 1, name: "Ava's calendar" })).toBeVisible();
  // The seeded demo: three linked calendars, each shown by site name and a masked tail only.
  for (const [name, tail] of [
    ["School team schedule", "team"],
    ["School conditioning", "schl"],
    ["Skills lessons", "priv"],
  ]) {
    const item = page.getByRole("listitem").filter({ hasText: name }).filter({ hasText: "calendar.example" });
    await expect(item).toContainText(`calendar.example · ends in ${tail}`);
    await expect(item.getByText(/Last refreshed/)).toBeVisible();
  }
  expect(await page.content()).not.toContain("sample-0000");
  await expect(page.getByRole("heading", { name: "Recommended training times" })).toBeVisible();
  await expect(page.getByText(NOTE)).toBeVisible();
  await expectNoAxeViolations(page);
  // The day before a Saturday game is labelled "Primer lift" in words, not by colour.
  // (The page holds a list and a month grid; only one of them shows at a given width.)
  const reason = page.getByText(/Primer lift: the day before \w+'s (game|tournament)\./).filter({ visible: true });
  if (await reason.count()) {
    // Recommended, with the reason.
    await expect(page.getByText("Primer lift", { exact: true }).filter({ visible: true }).first()).toBeVisible();
  } else {
    // On a Sunday the sample athlete's booked Teamwork session lands on that Friday. A booked day is
    // not recommended again: the booking itself carries the label, on the month view.
    const month = (plus: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Indiana/Indianapolis" }).format(new Date(Date.now() + plus * 86_400_000)).slice(0, 7);
    const booked = page.getByRole("listitem").filter({ hasText: "Teamwork · Primer lift" }).filter({ visible: true });
    // (Wait for the month heading before counting: the page body can arrive after the navigation settles.)
    await page.goto(`/anywhere/calendar?month=${month(0)}&view=month`);
    await expect(page.locator("#cal-month-h")).toBeVisible();
    if (!(await booked.count())) {
      await page.goto(`/anywhere/calendar?month=${month(14)}&view=month`);
      await expect(page.locator("#cal-month-h")).toBeVisible();
    }
    await expect(booked.first()).toBeVisible();
  }
});

test("a parent answers for a child under 13 and it shows as logged by a parent; a parent of a teenager can look but not answer", async ({ page }) => {
  await login(page, USERS.chris);
  await page.goto("/anywhere/checks");
  await expect(page.getByRole("heading", { level: 1, name: "Ava's after checks" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sent checks" })).toBeVisible();
  // Answer one that is waiting, or (on a second run, when none is left) change one already sent.
  const open = page.getByRole("link", { name: /How did it go\?/ });
  if (await open.count()) await open.first().click();
  else await page.getByRole("link", { name: /^Open\b/ }).first().click();
  await page.waitForURL(/\/anywhere\/check\//);
  await expect(page.getByRole("heading", { name: /How did it go for Ava\?|Change the answers/ })).toBeVisible();
  await expect(page.getByText("Did Ava take part?")).toBeVisible();
  await page.getByText("Yes", { exact: true }).click();
  await page.fill("#ac-min", "45");
  await page.locator('label:has(input[name="rpe"][value="5"])').click();
  await page.fill("#ac-note", "Asked about a second session a week");
  await expectNoAxeViolations(page);
  await page.getByRole("button", { name: /^(Send|Update the answers)$/ }).click();
  await expect(page.getByText("Saved. The coach can see it now.")).toBeVisible();
  await page.goto("/anywhere/checks");
  const sentRow = sentTable(page).getByRole("row").filter({ hasText: "Asked about a second session a week" }).first();
  await expect(sentRow).toContainText("Logged by a parent");
  await expect(sentRow).toContainText("Took part");

  // Maya is 15: her parent sees the calendar and the checks, with no way to answer.
  await page.context().clearCookies();
  await login(page, USERS.alex);
  await page.goto("/anywhere/calendar");
  await page.getByRole("navigation", { name: "Choose athlete" }).getByRole("link", { name: "Maya" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Maya's calendar" })).toBeVisible();
  await expect(page.getByText(NOTE)).toBeVisible();
  await page.goto(page.url().replace("/anywhere/calendar", "/anywhere/checks"));
  await expect(page.getByRole("heading", { level: 1, name: "Maya's after checks" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Waiting for a check" })).toBeVisible();
  await expect(page.getByRole("link", { name: /How did it go\?/ })).toHaveCount(0);
});

test("coach reviews new after checks for their own athletes and sets a weekly target", async ({ page }, info) => {
  const reviewNote = `Good effort, keep it up (${info.project.name})`;
  await login(page, TESS);
  await page.goto("/training/anywhere");
  await expect(page.getByRole("heading", { name: "After-activity checks to review" })).toBeVisible();
  const queue = page.getByRole("list", { name: "After-activity checks awaiting review" });
  const waiting = queue.getByRole("listitem").filter({ hasText: "Asked about a second session a week" });
  const before = await waiting.count();
  expect(before).toBeGreaterThan(0);
  const item = waiting.first();
  await expect(item).toContainText("Logged by a parent: Chris Parker");
  await expect(item).toContainText("45 min · effort 5 of 10");
  await expectNoAxeViolations(page);
  // Nothing is reviewed until the coach presses the button. The note is optional.
  const athleteHref = await item.getByRole("link", { name: /Ava/ }).getAttribute("href");
  await item.getByRole("textbox", { name: /^Note to Ava/ }).fill(reviewNote);
  await item.getByRole("button", { name: /^Mark reviewed/ }).click();
  await expect(waiting).toHaveCount(before - 1);

  // (Her other checks may already be reviewed, so the link is taken from the item before it left the queue.)
  await page.goto(athleteHref!);
  await page.waitForURL(/\/training\/athletes\//);
  await expect(page.getByRole("heading", { name: "Recommended training times" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Recent after-activity checks" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Weekly gym target" })).toBeVisible();
  await page.fill("#wt-n", "2");
  await page.getByRole("button", { name: "Save target" }).click();
  await expect(page.getByText("Weekly target set to 2.")).toBeVisible();
  await expect(page.getByText("Set for this athlete")).toBeVisible();
  await expectNoAxeViolations(page);
  // Back to the organization default, so the next run starts the same.
  await page.fill("#wt-n", "");
  await page.getByRole("button", { name: "Save target" }).click();
  await expect(page.getByText("Back to the organization's weekly target.")).toBeVisible();

  // Marcus does not coach Ava: her checks are not in his queue.
  await page.context().clearCookies();
  await login(page, USERS.marcus);
  await page.goto("/training/anywhere");
  await expect(page.getByRole("heading", { name: "After-activity checks to review" })).toBeVisible();
  await expect(page.locator("#after-checks").getByText("Ava")).toHaveCount(0);

  // The family sees who reviewed it and when, with the note.
  await page.context().clearCookies();
  await login(page, USERS.chris);
  await page.goto("/anywhere/checks");
  const reviewed = sentTable(page).getByRole("row").filter({ hasText: reviewNote }).first();
  await expect(reviewed).toContainText(/Reviewed by Tess on \w+ \d+/);
  await expect(reviewed).toContainText(`Coach's note: ${reviewNote}`);
});

test("all activity: the family sees the week by source, how many checks were answered, and what a coach reviewed", async ({ page }) => {
  await login(page, USERS.chris);
  await page.goto("/anywhere/activity");
  await expect(page.getByRole("heading", { level: 1, name: "Ava's activity" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "This week" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Week by week" })).toBeVisible();
  await expectNoAxeViolations(page);

  // Last week is complete in the demo: totals by source, and the answered count in words.
  await page.getByRole("navigation", { name: "Choose week" }).getByRole("link", { name: "Week before" }).click();
  await expect(page.getByRole("heading", { level: 2, name: /^Week of/ })).toBeVisible();
  const totals = page.getByRole("table", { name: /^Totals for the week of/ });
  for (const where of ["Teamwork", "Outside Teamwork", "On Your Own", "Whole week"]) await expect(totals.getByRole("rowheader", { name: where, exact: true })).toBeVisible();
  await expect(page.getByText(/After-activity checks: \d+ of \d+ answered/)).toBeVisible();
  await expect(page.getByText(/Reviewed by a coach: \d+ of \d+ answered checks\./)).toBeVisible();
  const list = page.getByRole("table", { name: /^Everything on record for the week of/ });
  await expect(list.getByRole("row").filter({ hasText: "Outside Teamwork" }).first()).toBeVisible();
  // Read only: a guardian has no review button, and health answers are not on this page.
  await expect(page.getByRole("button", { name: /Mark reviewed|Mark all/ })).toHaveCount(0);
  await expect(list).not.toContainText(/Soreness|Tiredness|Something hurt/);
  await expectNoAxeViolations(page);
  await page.getByRole("navigation", { name: "Choose week" }).getByRole("link", { name: "This week" }).click();
  await expect(page.getByRole("heading", { level: 2, name: "This week" })).toBeVisible();

  // The athlete has the same page for herself.
  await page.context().clearCookies();
  await login(page, USERS.maya);
  await page.goto("/anywhere/activity");
  await expect(page.getByRole("heading", { level: 1, name: "All my activity" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "What happened" })).toBeVisible();
  await expectNoAxeViolations(page);
});

test("coach workload board: own athletes only, sortable, with a filter and a link to the load screen", async ({ page }) => {
  await login(page, TESS);
  await page.goto("/training/anywhere/workload");
  await expect(page.getByRole("heading", { level: 1, name: "Workload board" })).toBeVisible();
  const board = page.getByRole("table", { name: "Workload by athlete: this week and last week" });
  const ava = board.getByRole("row").filter({ hasText: "Ava Parker" });
  await expect(ava).toBeVisible();
  await expect(ava.getByRole("link", { name: /^Load detail/ })).toHaveAttribute("href", /\/science\/load\?athlete=/);
  // Maya is not in this coach's group.
  await expect(board.getByText("Maya Parker")).toHaveCount(0);
  await expectNoAxeViolations(page);

  await page.getByRole("navigation", { name: "Sort the board" }).getByRole("link", { name: "Load this week" }).click();
  await page.waitForURL(/sort=load/);
  await expect(page.getByText(/sorted by load this week/i)).toBeVisible();
  await page.getByRole("navigation", { name: "Filter the board" }).getByRole("link", { name: "Has unreviewed checks" }).click();
  await page.waitForURL(/unreviewed=1/);
  await expect(page.getByRole("heading", { level: 1, name: "Workload board" })).toBeVisible();
  await page.getByRole("navigation", { name: "Filter the board" }).getByRole("link", { name: "All athletes" }).click();

  // One athlete's week, with the review actions. "Mark all" is offered only while something waits.
  await board.getByRole("link", { name: "Ava Parker", exact: true }).click();
  await page.waitForURL(/\/training\/anywhere\/workload\/[0-9a-f-]{36}/);
  await expect(page.getByRole("heading", { level: 1, name: "Ava's activity" })).toBeVisible();
  await page.getByRole("navigation", { name: "Choose week" }).getByRole("link", { name: "Week before" }).click();
  await expect(page.getByRole("heading", { level: 2, name: /^Week of/ })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open the load detail for Ava" })).toBeVisible();
  await expectNoAxeViolations(page);
  const markAll = page.getByRole("button", { name: /^Mark all \d+ reviewed for this week$/ });
  if (await markAll.count()) {
    await markAll.click();
    // The form goes away with the last waiting check; the lines below now carry the coach's name.
    await expect(markAll).toHaveCount(0);
  }
  await expect(page.getByText(/Reviewed by Tess on/).first()).toBeVisible();

  // Marcus coaches another group: Ava is not on his board and her page is not found.
  const avaUrl = page.url();
  await page.context().clearCookies();
  await login(page, USERS.marcus);
  await page.goto("/training/anywhere/workload");
  await expect(page.getByRole("heading", { level: 1, name: "Workload board" })).toBeVisible();
  await expect(page.getByText("Ava Parker")).toHaveCount(0);
  await page.goto(avaUrl);
  await expect(page.getByRole("heading", { level: 1, name: "Ava's activity" })).toHaveCount(0);

  // A guardian has no board.
  await page.context().clearCookies();
  await login(page, USERS.chris);
  await page.goto("/training/anywhere/workload");
  await expect(page.getByRole("heading", { level: 1, name: "Workload board" })).toHaveCount(0);
});

test("owner sees the calendar rules and the refresh job; operations cannot change the rules", async ({ page }) => {
  await login(page, USERS.rod);
  await page.goto("/settings/calendar");
  await expect(page.getByRole("heading", { level: 1, name: "Calendar and after-activity checks" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Recommended training days" })).toBeVisible();
  // The reminder is off until an owner turns it on.
  await expect(page.getByText("Reminder is off")).toBeVisible();
  await expect(page.getByRole("checkbox", { name: /Recommend a primer lift the day before a game/ })).toBeChecked();
  await expect(page.locator("#cs-stale")).toHaveValue(/^\d+$/);
  await expectNoAxeViolations(page);
  await page.goto("/settings/jobs");
  await expect(page.getByRole("heading", { level: 1, name: "Scheduled jobs" })).toBeVisible();
  for (const name of ["Linked calendars", "After-activity check reminder"]) await expect(page.getByRole("row").filter({ hasText: name })).toBeVisible();

  await page.context().clearCookies();
  await login(page, USERS.erin);
  await page.goto("/settings/calendar");
  await page.waitForURL(/\/denied$/);
  await expect(page.getByRole("heading", { level: 1, name: "Calendar and after-activity checks" })).toHaveCount(0);
});

test("staff types in a school break, the athlete picks the school, and the calendar says no school in words", async ({ page }, info) => {
  // Invented school and dates. Each project (desktop, mobile) keeps its own school so the two runs do not meet.
  const ymd = (plus: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Indiana/Indianapolis" }).format(new Date(Date.now() + plus * 86_400_000));
  const school = `Sample Browser Academy ${info.project.name}`;
  const first = ymd(3);
  const last = ymd(5);
  const label = `Sample break ${first}`;

  await login(page, USERS.erin);
  await page.goto("/settings/schools");
  await expect(page.getByRole("heading", { level: 1, name: "School calendars" })).toBeVisible();
  const card = page.locator("section").filter({ has: page.getByRole("heading", { level: 2, name: school, exact: true }) });
  if (!(await card.count())) {
    await page.fill("#sc-name", school);
    await page.fill("#sc-year", "Sample year");
    await page.selectOption("#sc-kind", "k12");
    await page.locator("form").filter({ has: page.locator("#sc-name") }).getByRole("button", { name: "Add school" }).click();
    await expect(card).toHaveCount(1);
  }
  const table = card.getByRole("table", { name: `Days off at ${school}` });
  if (!(await table.getByRole("row").filter({ hasText: label }).count())) {
    const add = card.locator("form").filter({ has: page.getByRole("button", { name: "Add days off" }) });
    if (!(await add.getByLabel("What it is").isVisible())) await card.getByText("Type in days off", { exact: true }).click();
    await add.getByLabel("What it is").fill(label);
    await add.getByLabel("Kind").selectOption("break");
    await add.getByLabel("First day off").fill(first);
    await add.getByLabel("Last day off").fill(last);
    await add.getByRole("button", { name: "Add days off" }).click();
  }
  // Typed in by a named person: the row says who.
  await expect(table.getByRole("row").filter({ hasText: label })).toContainText("Typed in by");
  await expectNoAxeViolations(page);

  // The athlete picks the school where the linked calendars are managed.
  await page.context().clearCookies();
  await login(page, USERS.maya);
  await page.goto(`/anywhere/calendar?week=${first}`);
  const mine = page.locator("section").filter({ has: page.getByRole("heading", { level: 2, name: "My school", exact: true }) });
  await expect(mine).toHaveCount(1);
  if (!(await mine.getByRole("listitem").filter({ hasText: school }).count())) {
    await expect(page.getByText(`No school: ${label} (${school})`)).toHaveCount(0);
    await mine.locator("#ms-school").selectOption({ label: `${school} (Sample year)` });
    await mine.getByRole("button", { name: "Add school" }).click();
    await expect(mine.getByRole("listitem").filter({ hasText: school })).toHaveCount(1);
  }
  // The banner is text on every day of the range, in the list...
  await page.goto(`/anywhere/calendar?week=${first}`);
  await expect(page.locator(`#day-${first}`).getByRole("list", { name: "School, all day" })).toContainText(`No school: ${label} (${school})`);
  await page.goto(`/anywhere/calendar?week=${last}`);
  await expect(page.locator(`#day-${last}`).getByRole("list", { name: "School, all day" })).toContainText(`No school: ${label} (${school})`);
  await expectNoAxeViolations(page);
  // ...and in the month view, in words, not by colour alone.
  await page.goto(`/anywhere/calendar?month=${first.slice(0, 7)}&view=month`);
  await expect(page.getByRole("link", { name: new RegExp(`No school: ${label} \\(${school}\\)`) }).first()).toBeVisible();
  await expectNoAxeViolations(page);

  // Another family's athlete, who did not pick this school, sees nothing of it.
  await page.context().clearCookies();
  await login(page, USERS.chris);
  await page.goto(`/anywhere/calendar?week=${first}`);
  await expect(page.getByRole("heading", { level: 1, name: "Ava's calendar" })).toBeVisible();
  await expect(page.getByText(`No school: ${label} (${school})`)).toHaveCount(0);

  // Staff planning list: the break, by school, with a count of linked athletes and no names.
  await page.context().clearCookies();
  await login(page, USERS.marcus);
  await page.goto("/training/anywhere/schools");
  await expect(page.getByRole("heading", { level: 1, name: "School breaks" })).toBeVisible();
  const row = page.getByRole("row").filter({ hasText: school }).filter({ hasText: label });
  await expect(row).toHaveCount(1);
  await expect(row.getByRole("cell").last()).toHaveText("1");
  await expectNoAxeViolations(page);
  // A coach reads the list but does not keep the calendars.
  await page.goto("/settings/schools");
  await page.waitForURL(/\/denied$/);
});
