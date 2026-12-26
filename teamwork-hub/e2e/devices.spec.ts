import AxeBuilder from "@axe-core/playwright";
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { login, PASSWORD, USERS } from "./helpers";

/**
 * Watches and trackers in the browser (run against `pnpm build && pnpm start` seeded with
 * `pnpm db:fresh`, in demo mode): the connect page, the phone app's API as a phone would call it
 * (no cookie, its own token), the activity record with watch entries and the coach's board.
 *
 * Nothing here reaches the internet and no real watch is involved: the "phone" is a plain request
 * context and its workout is made up on the spot. The test that pairs cleans up after itself (the
 * workout is removed and the phone unpaired), so both projects and a second run on the same
 * database see the same starting point. One pairing code is made per project per run; the Hub
 * allows 6 an hour for one athlete.
 */
const TESS = "tess.demo@teamwork-hub.test"; // coaches the youth group Ava is in
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];
const TZ = "America/Indiana/Indianapolis";

async function expectNoAxeViolations(page: Page) {
  const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
}
const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth), `${page.url()} scrolls sideways`).toBeLessThanOrEqual(page.viewportSize()!.width + 1);

/** The button's name is "Disconnect" plus the phone's label for screen readers; the browser may put a space before the colon. */
const disconnectButton = (label: string) => new RegExp(`^Disconnect\\s*: ${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);

/** Yesterday's date at the gym, and that zone's offset then ("-05:00"), so a time can be sent the way a phone would. */
function yesterdayAtTheGym() {
  const at = new Date(Date.now() - 24 * 3600_000);
  const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  const name = new Intl.DateTimeFormat("en-US", { timeZone: TZ, timeZoneName: "longOffset" }).formatToParts(at).find((p) => p.type === "timeZoneName")?.value ?? "GMT-05:00";
  return { ymd, offset: name.replace("GMT", "") || "+00:00" };
}

/** The owner's switch, in the owner's own browser session. */
async function setFamiliesMayConnect(browser: Browser, baseURL: string, on: boolean) {
  const ctx = await browser.newContext({ baseURL });
  try {
    const page = await ctx.newPage();
    await page.goto("/login");
    await page.fill("#email", USERS.rod);
    await page.fill("#password", PASSWORD);
    await page.click("button[type=submit]");
    await page.waitForURL((u) => !u.pathname.startsWith("/login"));
    await page.goto("/settings/calendar#watches");
    const card = page.locator("#watches");
    await expect(card.getByRole("heading", { name: "Watches and trackers" })).toBeVisible();
    await card.getByLabel(/Families may connect watches and trackers/).setChecked(on);
    await card.getByRole("button", { name: "Save watch setting" }).click();
    await expect(card.getByRole("status")).toContainText(on ? "Families may now connect watches and trackers." : "Connecting is off");
  } finally {
    await ctx.close();
  }
}

test("guardian sees the connected phone, the sample consent wording and what the watch sent; the activity record counts each workout once", async ({ page }) => {
  await login(page, USERS.chris);
  await page.goto("/anywhere/devices");
  await expect(page.getByRole("heading", { level: 1, name: "Ava's watch" })).toBeVisible();

  // Honest about what exists: the phone app is not in the App Store, and the wording is a sample.
  await expect(page.getByText("The iPhone app is not in the App Store yet")).toBeVisible();
  const connect = page.locator("#connect");
  await expect(connect.getByRole("heading", { name: "Connect Apple Watch" })).toBeVisible();
  await expect(connect.getByText("Sample text", { exact: true })).toBeVisible();
  await expect(connect.getByText("It does not send sleep, resting heart rate, heart rate variability, a heart rate chart, a map or route, or body measurements.")).toBeVisible();
  // Ava is under 13: the consent line is the parent's.
  await expect(connect.getByLabel("I am Ava's parent or guardian. I have read this and I agree to connect Ava's watch.")).not.toBeChecked();
  await expect(connect.getByRole("button", { name: "Agree and get a pairing code" })).toBeVisible();

  // The demo connection: labelled demo, who agreed and to which wording.
  const phones = page.getByRole("listitem").filter({ hasText: "Sample phone (demo)" });
  await expect(phones).toContainText("Connected");
  await expect(phones).toContainText("Demo");
  await expect(phones).toContainText(/Agreed by .+ \(parent or guardian\)/);
  await expect(phones.getByRole("button", { name: disconnectButton("Sample phone (demo)") })).toBeVisible();
  // Two separate actions: plain disconnect above, and disconnect-and-delete with its own confirmation.
  await expect(page.getByRole("heading", { name: "Disconnect and delete watch data" })).toBeVisible();
  await expect(page.getByLabel("Yes, disconnect and delete the watch data.")).not.toBeChecked();

  // What the watch sent: matched ones say what they are counted with, the run stands on its own with nothing made up.
  const sent = page.getByRole("table", { name: "Watch workouts for Ava, last 30 days" });
  await expect(sent.getByText("Demo data").first()).toBeVisible();
  await expect(sent.getByRole("row").filter({ hasText: "matched by time" }).first()).toBeVisible();
  const run = sent.getByRole("row").filter({ hasText: "Running" });
  await expect(run).toContainText("Its own activity");
  await expect(run).toContainText("Effort: Not answered · Session load: Not known");
  // Chris may see health information for Ava, so heart rate is shown.
  await expect(sent.getByRole("columnheader", { name: "Average heart rate" })).toBeVisible();
  await noSideScroll(page);
  await expectNoAxeViolations(page);

  // A matched workout: counted with the event, and a person can say that is wrong.
  await sent.getByRole("row").filter({ hasText: "matched by time" }).first().getByRole("link", { name: /^Open/ }).click();
  await page.waitForURL(/\/anywhere\/devices\/workout\/[0-9a-f-]{36}/);
  await expect(page.getByTestId("watch-standing")).toContainText(/^Counted with .+ \(matched by time\)$/);
  await expect(page.getByRole("button", { name: "That is wrong: this was something else" })).toBeVisible();
  await expect(page.getByText("Average heart rate")).toBeVisible();
  await noSideScroll(page);
  await expectNoAxeViolations(page);

  // The run on its own: minutes from the watch, effort not answered, one question to give it a load.
  await page.goto("/anywhere/devices");
  await run.getByRole("link", { name: /^Open/ }).click();
  await page.waitForURL(/\/anywhere\/devices\/workout\/[0-9a-f-]{36}/);
  await expect(page.getByRole("heading", { level: 1, name: "Running" })).toBeVisible();
  await expect(page.getByTestId("watch-standing")).toHaveText("Its own activity");
  await expect(page.getByText("Not answered").first()).toBeVisible();
  await expect(page.getByText("Not known").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Save the effort" })).toBeVisible();
  await expectNoAxeViolations(page);

  // All activity, the week of that run: the run is its own line, recorded by the watch; nothing is listed twice.
  await page.getByRole("link", { name: "Back to All activity" }).click();
  await page.waitForURL(/\/anywhere\/activity\?week=\d{4}-\d{2}-\d{2}/);
  const runLine = page.getByRole("row").filter({ hasText: "Recorded by Apple Watch" });
  await expect(runLine).toHaveCount(1);
  await expect(runLine).toContainText("Running");
  await expect(runLine).toContainText("from the watch");
  await expect(runLine).toContainText("Not answered");
  await expect(runLine.getByRole("link", { name: "Rate the effort" })).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: "Watch or tracker:" }).first()).toContainText(/\d+ workouts?, \d+ min recorded\. Each one is counted once/);
  await noSideScroll(page);
  await expectNoAxeViolations(page);
});

test("athlete agrees and gets a pairing code; a phone pairs with it, syncs a workout, removes it and unpairs; the owner's switch refuses pairing while off", async ({ page, browser, playwright, baseURL }, info) => {
  test.setTimeout(180_000);
  const label = `Phone e2e ${info.project.name}`;
  const externalId = `e2e-${info.project.name}-workout`;
  // A phone: no cookie, no browser. Its own address, so the per-client limits see it as one phone.
  const phone: APIRequestContext = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { "X-Forwarded-For": `198.51.100.${1 + Math.floor(Math.random() * 250)}` } });
  const phoneItem = page.getByRole("listitem").filter({ hasText: label });
  let token: string | null = null;
  let switchedOff = false;

  try {
    await login(page, USERS.maya);
    await page.goto("/anywhere/devices");
    await expect(page.getByRole("heading", { level: 1, name: "My watch" })).toBeVisible();
    // A run that stopped half way may have left the phone connected: start clean.
    for (let left = await phoneItem.count(); left > 0; left--) {
      await phoneItem.first().getByRole("button", { name: disconnectButton(label) }).click();
      // The phone leaves the list (and its form with it); the page itself is the confirmation.
      await expect(phoneItem).toHaveCount(left - 1);
    }

    // Nothing connected is said in words.
    await expect(page.getByTestId("no-device")).toContainText("No watch is connected for you.");
    await expect(page.getByTestId("no-device")).toContainText("Nothing is being received from a watch or tracker.");
    await noSideScroll(page);
    await expectNoAxeViolations(page);

    // Consent first: Maya is 15, so she agrees for herself. Then the code, as text, as a link and as a QR picture.
    const connect = page.locator("#connect");
    await connect.getByLabel("I have read this and I agree to connect my watch.").check();
    await connect.getByRole("button", { name: "Agree and get a pairing code" }).click();
    const shown = connect.getByTestId("pairing-code");
    await expect(shown).toHaveText(/^[A-HJKMNP-TV-Z2-9]{4}-[A-HJKMNP-TV-Z2-9]{4}$/);
    const code = (await shown.textContent())!.trim();
    const link = await connect.getByTestId("pairing-link").getAttribute("href");
    expect(link).toBe(`teamworkhub://pair?code=${code}&hub=${encodeURIComponent(new URL(baseURL!).origin)}`);
    await expect(connect.getByRole("img", { name: "QR code that opens the Teamwork app with this pairing code" })).toBeVisible();
    await expect(connect.getByText(/It works once, for 10 minutes/)).toBeVisible();
    expect(page.url()).not.toContain(code);
    await noSideScroll(page);
    await expectNoAxeViolations(page);

    // The owner turns connecting off: the page says so and the API refuses the code (which stays unused).
    switchedOff = true;
    await setFamiliesMayConnect(browser, baseURL!, false);
    const second = await page.context().newPage();
    await second.goto("/anywhere/devices");
    await expect(second.getByText("Not turned on at this gym yet")).toBeVisible();
    await expect(second.getByText("Connecting is not turned on at this gym, so no pairing code can be made.")).toBeVisible();
    await expect(second.getByRole("button", { name: "Agree and get a pairing code" })).toHaveCount(0);
    await expectNoAxeViolations(second);
    await second.close();
    const refused = await phone.post("/api/devices/pair", { data: { code, deviceLabel: label } });
    expect(refused.status()).toBe(403);
    expect(await refused.json()).toEqual({ error: "not_enabled" });
    await setFamiliesMayConnect(browser, baseURL!, true);
    switchedOff = false;

    // The phone trades the code for its token. No cookie, no staging password: the code is the proof.
    const paired = await phone.post("/api/devices/pair", { data: { code: code.toLowerCase().replace("-", " "), deviceLabel: label } });
    expect(paired.status()).toBe(201);
    const pairedBody = await paired.json();
    token = pairedBody.token as string;
    expect(paired.headers()["cache-control"]).toContain("no-store");
    expect(Object.keys(pairedBody).sort()).toEqual(["athleteFirstName", "connectionId", "organizationName", "provider", "token"]);
    expect(pairedBody).toMatchObject({ athleteFirstName: "Maya", provider: "apple_health" });
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const auth = { Authorization: `Bearer ${token}` };
    // Single use: the same code again is just "invalid".
    const again = await phone.post("/api/devices/pair", { data: { code, deviceLabel: label } });
    expect(again.status()).toBe(400);
    expect(await again.json()).toEqual({ error: "invalid_code" });

    // Who am I, and what did the Hub last receive.
    const none = await phone.get("/api/devices/me");
    expect(none.status()).toBe(401);
    expect(await none.json()).toEqual({ error: "unauthorized" });
    const me = await phone.get("/api/devices/me", { headers: auth });
    expect(me.status()).toBe(200);
    expect(await me.json()).toMatchObject({ athleteFirstName: "Maya", provider: "apple_health", deviceLabel: label, syncEnabled: true });

    // One workout, early yesterday morning. A field outside the contract is ignored.
    const { ymd, offset } = yesterdayAtTheGym();
    const workout = {
      externalId,
      activityType: "running",
      startedAt: `${ymd}T04:10:00${offset}`,
      endedAt: `${ymd}T04:36:00${offset}`,
      durationSeconds: 1500,
      avgHeartRate: 142,
      maxHeartRate: 171,
      activeEnergyKcal: 230,
      distanceMeters: 4000,
      sourceName: "Sample Watch (e2e)",
      heartRateSeries: [120, 130, 140],
    };
    const sync = await phone.post("/api/devices/workouts", { headers: auth, data: { workouts: [workout, { ...workout, externalId: `${externalId}-bad`, avgHeartRate: 0 }] } });
    expect(sync.status()).toBe(200);
    const synced = await sync.json();
    expect(["created", "updated", "unchanged"]).toContain(synced.results[0].status);
    expect(synced.results[1]).toEqual({ index: 1, externalId: `${externalId}-bad`, status: "rejected", error: "invalid_heart_rate" });
    // The same workout again changes nothing.
    const resend = await phone.post("/api/devices/workouts", { headers: auth, data: { workouts: [workout] } });
    expect((await resend.json()).results).toEqual([{ index: 0, externalId, status: "unchanged" }]);

    // The page: one phone connected, and the workout in the table once.
    await page.goto("/anywhere/devices");
    await expect(phoneItem).toContainText("Connected");
    await expect(phoneItem).toContainText("Agreed by Maya");
    await expect(phoneItem).toContainText("(the athlete)");
    await expect(page.getByTestId("no-device")).toHaveCount(0);
    const sent = page.getByRole("table", { name: "Watch workouts for Maya, last 30 days" });
    const row = sent.getByRole("row").filter({ hasText: "Sample Watch (e2e)" });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("Running");
    await expect(row).toContainText("25");
    await noSideScroll(page);

    // If something untimed is on the record that day the Hub asks instead of guessing; Maya says it was something else.
    await row.getByRole("link", { name: /^(Open|Answer)/ }).click();
    await page.waitForURL(/\/anywhere\/devices\/workout\/[0-9a-f-]{36}/);
    const standing = page.getByTestId("watch-standing");
    await expect(standing).toBeVisible();
    if ((await standing.textContent())?.startsWith("Waiting for an answer")) {
      await expectNoAxeViolations(page);
      await page.getByRole("button", { name: "No, it was something else" }).click();
      await expect(standing).toHaveText("Its own activity (a person said so)");
    }
    await expect(standing).toContainText("Its own activity");
    // Its own entry: effort not answered and load not known, until one answer.
    await expect(page.getByText("Not answered").first()).toBeVisible();
    await expect(page.getByText("Not known").first()).toBeVisible();
    await page.locator('label:has(input[name="rpe"][value="4"])').click();
    await page.getByRole("button", { name: "Save the effort" }).click();
    await expect(page.getByText("Saved. Session load: 100.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Change the effort" })).toBeVisible();
    await expectNoAxeViolations(page);

    // All activity: one line for it, recorded by the watch, 25 minutes, effort 4, load 100.
    await page.getByRole("link", { name: "Back to All activity" }).click();
    await page.waitForURL(/\/anywhere\/activity\?week=/);
    const line = page.getByRole("row").filter({ hasText: "Recorded by Apple Watch" }).filter({ hasText: "Running" });
    await expect(line).toHaveCount(1);
    await expect(line).toContainText("from the watch");
    await expect(line.getByRole("link", { name: "Open the watch entry" })).toBeVisible();
    await expect(line).toContainText("100");

    // Removed on the phone: the entry goes, and the load row that only existed for it.
    const removed = await phone.post("/api/devices/workouts", { headers: auth, data: { deleted: [externalId] } });
    expect((await removed.json()).deleted).toEqual([{ index: 0, externalId, status: "deleted" }]);
    await page.reload();
    await expect(page.getByRole("row").filter({ hasText: "Recorded by Apple Watch" })).toHaveCount(0);

    // The phone unpairs itself: its token stops working at once.
    const bye = await phone.post("/api/devices/unpair", { headers: auth });
    expect(await bye.json()).toEqual({ ok: true });
    const after = await phone.get("/api/devices/me", { headers: auth });
    expect(after.status()).toBe(401);
    token = null;
    await page.goto("/anywhere/devices");
    await expect(page.getByTestId("no-device")).toContainText("No watch is connected for you.");
    await expect(page.getByText(/^Disconnected earlier \(\d+\)$/)).toBeVisible();
  } finally {
    // Leave the server as it was found, whatever failed above.
    if (switchedOff) await setFamiliesMayConnect(browser, baseURL!, true).catch(() => undefined);
    if (token) {
      const auth = { Authorization: `Bearer ${token}` };
      await phone.post("/api/devices/workouts", { headers: auth, data: { deleted: [externalId] } }).catch(() => undefined);
      await phone.post("/api/devices/unpair", { headers: auth }).catch(() => undefined);
    }
    await phone.dispose();
  }
});

test("coach's workload board marks weeks with watch minutes, and the athlete's page shows the connection without a way for a coach to change it", async ({ page }) => {
  await login(page, TESS);
  await page.goto("/training/anywhere/workload");
  const board = page.getByRole("table", { name: "Workload by athlete: this week and last week" });
  const ava = board.getByRole("row").filter({ hasText: "Ava Parker" });
  const marks = ava.getByTestId("watch-indicator");
  await expect(marks.first()).toBeVisible();
  await expect(marks.first()).toHaveText(/^Watch \d+ min$/);
  // An athlete with no watch has no mark.
  await expect(board.getByRole("row").filter({ hasText: "Eli Parker" }).getByTestId("watch-indicator")).toHaveCount(0);
  await expect(page.getByText(/"Watch" under the minutes is what a watch or tracker recorded that week/)).toBeVisible();
  await expectNoAxeViolations(page);

  await ava.getByRole("link", { name: "Ava Parker", exact: true }).click();
  await page.waitForURL(/\/training\/anywhere\/workload\/[0-9a-f-]{36}/);
  const card = page.locator("#watch");
  await expect(card.getByRole("heading", { name: "Watch and tracker" })).toBeVisible();
  await expect(card).toContainText("1 phone connected");
  await expect(card).toContainText("Sample phone (demo)");
  // A coach cannot connect or disconnect a family's watch.
  await expect(card.getByRole("button")).toHaveCount(0);
  await expect(card.getByText("Disconnect and delete watch data")).toHaveCount(0);
  await noSideScroll(page);
  await expectNoAxeViolations(page);
});
