#!/usr/bin/env node
/**
 * The three things the contract check needs a person to do on the Hub's web pages, done in a
 * headless browser against a LOCAL demo Hub: make a pairing code as a parent would, flip the
 * owner's "families may connect" switch, and disconnect a phone on the Watch page.
 *
 * It uses the Hub's own copy of Playwright (found from --hub-dir) and the synthetic demo logins
 * that `pnpm db:fresh` creates. It prints one line of JSON on standard output for the script
 * that called it; nothing is written anywhere else.
 *
 *   node scripts/hub-browser.mjs code       --hub http://localhost:3173 --hub-dir ../teamwork-hub
 *   node scripts/hub-browser.mjs switch off --hub http://localhost:3173 --hub-dir ../teamwork-hub
 *   node scripts/hub-browser.mjs disconnect "Phone label" --hub ... --hub-dir ...
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? fallback : args[at + 1];
};
const [command, argument] = args;
const hub = option('hub', 'http://localhost:3173');
const hubDir = resolve(option('hub-dir', '../teamwork-hub'));

// Only ever a Hub on this machine: these are demo logins and this script changes a setting.
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(hub)) {
  process.stderr.write('hub-browser: --hub must be a local address such as http://localhost:3173\n');
  process.exit(2);
}

const PARENT = process.env.HUB_DEMO_PARENT ?? 'chris.parker@example.test';
const OWNER = process.env.HUB_DEMO_OWNER ?? 'rod.demo@teamwork-hub.test';
const PASSWORD = process.env.HUB_DEMO_PASSWORD ?? 'teamwork-demo-1';
const CHROMIUM = process.env.CHROMIUM_PATH ?? '/opt/pw-browsers/chromium';

const { chromium, expect } = createRequire(resolve(hubDir, 'package.json'))('@playwright/test');
const browser = await chromium.launch(existsSync(CHROMIUM) ? { executablePath: CHROMIUM } : {});

async function signedIn(email) {
  const context = await browser.newContext({ baseURL: hub });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  await page.goto('/login');
  await page.fill('#email', email);
  await page.fill('#password', PASSWORD);
  await page.click('button[type=submit]');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'));
  return page;
}

let result;
try {
  if (command === 'code') {
    const page = await signedIn(PARENT);
    await page.goto('/anywhere/devices');
    const connect = page.locator('#connect');
    await connect.locator('input[name=consent]').check();
    await connect.getByRole('button', { name: /Agree and get a pairing code|Make a new code/ }).click();
    const link = await connect.getByTestId('pairing-link').getAttribute('href');
    const shown = (await connect.getByTestId('pairing-code').textContent())?.trim();
    const heading = (await page.getByRole('heading', { level: 1 }).textContent())?.trim();
    result = { link, codeAsShown: shown, pageHeading: heading };
  } else if (command === 'switch') {
    const on = argument === 'on';
    const page = await signedIn(OWNER);
    await page.goto('/settings/calendar#watches');
    const card = page.locator('#watches');
    await card.getByLabel(/Families may connect watches and trackers/).setChecked(on);
    await card.getByRole('button', { name: 'Save watch setting' }).click();
    await card.getByRole('status').filter({ hasText: on ? 'Families may now connect' : 'Connecting is off' }).waitFor();
    result = { familiesMayConnect: on };
  } else if (command === 'disconnect') {
    const page = await signedIn(PARENT);
    await page.goto('/anywhere/devices');
    // The page streams in: wait for its last card before counting what is on it.
    await page.locator('#connect').waitFor();
    const item = page.getByRole('listitem').filter({ hasText: argument });
    // Every connected phone whose label contains the text. The page itself is the confirmation:
    // the phone leaves the list of connected phones.
    let disconnected = 0;
    for (let left = await item.count(); left > 0; left--) {
      await item.first().getByRole('button', { name: /^Disconnect/ }).click();
      await expect(item).toHaveCount(left - 1);
      disconnected += 1;
    }
    result = { disconnected };
  } else {
    throw new Error('Unknown command. Use: code | switch on|off | disconnect "<label>"');
  }
} finally {
  await browser.close();
}
process.stdout.write(`${JSON.stringify(result)}\n`);
