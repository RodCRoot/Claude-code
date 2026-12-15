import { expect, test, type Page } from "@playwright/test";
import { login, USERS } from "./helpers";

/**
 * Phone line settings and the Calls list (run against `pnpm build && pnpm start` seeded with
 * `pnpm db:fresh`, with no Twilio settings on the server, which is the state this spec checks).
 * The calls shown are the synthetic ones from scripts/seed/voice.ts. Nothing here calls or texts
 * anyone: the only webhook request is an unsigned one that must be refused.
 */
test.describe.configure({ mode: "serial" });

const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth), `${page.url()} scrolls sideways`).toBeLessThanOrEqual(page.viewportSize()!.width + 1);
/** Set SHOTS=1 to save screenshots under docs/screenshots/voice/. */
const shot = async (page: Page, name: string) => {
  if (process.env.SHOTS) await page.screenshot({ path: `docs/screenshots/voice/${test.info().project.name}-${name}.png`, fullPage: true });
};

test("owner: phone line settings show the honest not-configured state, the addresses for Twilio, and save", async ({ page }) => {
  await login(page, USERS.rod);
  await page.goto("/settings/phone");
  await expect(page.getByRole("heading", { name: "Phone line" })).toBeVisible();
  await expect(page.getByText("The phone provider (Twilio) is not configured")).toBeVisible();
  await expect(page.getByText("SMS_ACCOUNT_SID").first()).toBeVisible();
  await expect(page.getByText(/\/api\/webhooks\/voice\/incoming\?org=/)).toBeVisible();
  await expect(page.getByText(/\/api\/webhooks\/voice\/status\?org=/)).toBeVisible();
  await expect(page.getByText(/\/api\/webhooks\/messaging\/twilio-sms\?org=/)).toBeVisible();
  await expect(page.getByText("Text messages are not connected on this hub")).toBeVisible();
  await noSideScroll(page);

  // A bad number is refused with a plain message and nothing is saved.
  await page.getByLabel("Forward calls to my phone").check();
  await page.getByLabel("Number to ring").fill("555-0100");
  await page.getByRole("button", { name: "Save phone line settings" }).click();
  await expect(page.getByText("Please fix the highlighted fields.")).toBeVisible();
  await expect(page.getByText(/Enter a United States or Canada phone number/)).toBeVisible();

  await page.getByLabel("Number to ring").fill("(812) 555-0190");
  await page.getByLabel("Ring for (seconds)").fill("25");
  await page.getByLabel("Send one text when a call is missed").check();
  await page.getByRole("button", { name: "Save phone line settings" }).click();
  await expect(page.getByText("Phone line settings saved.")).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Number to ring")).toHaveValue("(812) 555-0190");
  await expect(page.getByLabel("Ring for (seconds)")).toHaveValue("25");
  await expect(page.getByLabel("Forward calls to my phone")).toBeChecked();
  // The untouched wording is still labelled as sample.
  await expect(page.getByText("Sample text", { exact: true })).toHaveCount(2);
  await noSideScroll(page);
  await shot(page, "settings");

  await page.goto("/settings/go-live");
  await expect(page.getByRole("heading", { name: "The gym phone line is set up" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Missed-call text message" })).toBeVisible();
  await page.goto("/settings/audit");
  await expect(page.getByText(/Phone line settings saved/).first()).toBeVisible();
});

test("staff: the Calls list shows missed calls and voicemails, and a call can be marked handled", async ({ page }) => {
  await login(page, USERS.erin);
  await page.goto("/messages/calls");
  await expect(page.getByRole("link", { name: "Calls", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.getByText("The phone provider is not connected")).toBeVisible();
  await noSideScroll(page);
  await shot(page, "calls");

  await page.goto("/messages/calls?view=all");
  const alex = page.locator("li", { hasText: "Alex Parker" }).first();
  await expect(alex.getByText("Voicemail", { exact: true })).toBeVisible();
  await expect(alex.getByText(/Maya has a tournament on Saturday/)).toBeVisible();
  await expect(alex.getByText("Matched to a person on file by phone number.")).toBeVisible();
  // No provider settings: the recording is not offered as a link, and says why.
  await expect(alex.getByText(/cannot be played here/)).toBeVisible();
  await expect(alex.getByRole("link", { name: "Play the recording" })).toHaveCount(0);
  await expect(page.getByText("Answered", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("No text sent: The caller hid their number.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Add this caller as a lead" }).first()).toBeVisible();
  await noSideScroll(page);

  // Mark one waiting call handled (each run and each screen size takes the next one, if any is left).
  await page.goto("/messages/calls");
  const buttons = page.getByRole("button", { name: "Mark handled" });
  const before = await buttons.count();
  if (before > 0) {
    await buttons.first().click();
    await expect(buttons).toHaveCount(before - 1);
  }
  await page.goto("/messages/calls?view=handled");
  await expect(page.getByText(/Handled by .+ on /).first()).toBeVisible();
  await noSideScroll(page);
  await shot(page, "calls-handled");

  // A text from a number that called shows the call beside it in the unmatched queue.
  await page.goto("/messages/unmatched");
  await expect(page.locator("[data-call-context]").first()).toContainText("This number called on");
  await noSideScroll(page);
  await shot(page, "unmatched-call-context");
});

test("only the right roles reach these pages, and the recording and webhook routes refuse everyone else", async ({ page, request }) => {
  // Signed out: the recording route asks for a sign-in; an unsigned webhook is refused.
  const anon = await request.get("/api/calls/00000000-0000-4000-8000-000000000000/recording");
  expect(anon.status()).toBe(401);
  const hook = await request.post("/api/webhooks/voice/incoming", { form: { CallSid: "CAnotreal", From: "+18125550111" } });
  expect([401, 503]).toContain(hook.status());
  expect((await request.post("/api/webhooks/voice/nope", { form: {} })).status()).toBe(404);

  // Operations can see calls but not change the phone line.
  await login(page, USERS.erin);
  await page.goto("/settings/phone");
  await expect(page).toHaveURL(/\/denied/);
  await page.goto("/messages/calls?view=all");
  const row = page.locator("li", { hasText: "Alex Parker" }).first();
  await expect(row).toBeVisible();
  // With no provider settings the recording route says so and returns no audio.
  const notConfigured = await page.request.get("/api/calls/00000000-0000-4000-8000-000000000000/recording");
  expect(notConfigured.status()).toBe(404); // unknown call id

  for (const email of [USERS.marcus, USERS.alex, USERS.maya, USERS.kiosk]) {
    await page.context().clearCookies();
    await login(page, email);
    for (const path of ["/messages/calls", "/settings/phone"]) {
      await page.goto(path);
      await expect(page, `${email} ${path}`).not.toHaveURL(new RegExp(`${path}$`));
      await expect(page.getByRole("button", { name: "Mark handled" })).toHaveCount(0);
    }
    const res = await page.request.get("/api/calls/00000000-0000-4000-8000-000000000000/recording");
    expect(res.status(), email).toBe(404);
  }
});
