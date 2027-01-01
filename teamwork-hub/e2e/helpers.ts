import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import pg from "pg";

export const PASSWORD = "teamwork-demo-1";

export async function login(page: Page, email: string) {
  await page.goto("/login");
  await page.fill("#email", email);
  await page.fill("#password", PASSWORD);
  await page.click("button[type=submit]");
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
}

export const USERS = {
  rod: "rod.demo@teamwork-hub.test",
  erin: "erin.demo@teamwork-hub.test",
  marcus: "marcus.demo@teamwork-hub.test",
  tess: "tess.demo@teamwork-hub.test",
  alex: "alex.parker@example.test",
  jordan: "jordan.parker@example.test",
  chris: "chris.parker@example.test",
  maya: "maya.parker@example.test",
  kiosk: "kiosk.demo@teamwork-hub.test",
};

/** The database behind the site under test. Idle connections do not keep the test process open. */
export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, allowExitOnIdle: true });
export const one = async <T,>(q: string, args: unknown[] = []) => (await pool.query(q, args)).rows[0] as T;

/** No sideways scroll and no accessibility violations on the page as it is now. */
export const checkPage = async (page: Page) => {
  // Colors fade for a moment after a click; measure them once they have settled.
  await page.evaluate(() => Promise.allSettled(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished)));
  expect(await page.evaluate(() => document.documentElement.scrollWidth), `${page.url()} scrolls sideways`).toBeLessThanOrEqual(page.viewportSize()!.width + 1);
  const res = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(res.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(" ")}`), `axe on ${page.url()}`).toEqual([]);
};
