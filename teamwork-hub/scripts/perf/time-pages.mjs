/**
 * Times every page the way a signed-in person loads it, for four roles, against a running server.
 *   BASE_URL=http://localhost:3000 DATABASE_URL=... node scripts/perf/time-pages.mjs [slowMs=400]
 * Prints pages slower than `slowMs` (best of two loads), heavier than 600 kB, or answering 500.
 * Use it with scripts/perf/scale.sql; only GET requests are sent.
 */
import { readdirSync } from "node:fs";
import { chromium } from "@playwright/test";
import pg from "pg";

const BASE = process.env.BASE_URL ?? "http://localhost:3000";
const SLOW = Number(process.argv[2] ?? 400);
const ROLES = { owner: "rod.demo@teamwork-hub.test", ops: "erin.demo@teamwork-hub.test", coach: "marcus.demo@teamwork-hub.test", parent: "alex.parker@example.test", athlete: "maya.parker@example.test" };
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const one = async (q) => (await pool.query(q).catch((e) => (console.error(`no sample id: ${e.message}`), { rows: [] }))).rows[0]?.id;
const MAYA = "select a.id from athletes a join people p on p.id = a.person_id join users u on u.person_id = p.id where u.email = 'maya.parker@example.test'";
const ids = {
  "/people/[personId]": await one("select person_id id from users where email = 'maya.parker@example.test'"),
  "/people/[personId]/membership-status": await one("select person_id id from users where email = 'maya.parker@example.test'"),
  "/performance/[athleteId]": await one(MAYA), "/schedule/athletes/[athleteId]": await one(MAYA), "/training/athletes/[id]": await one(MAYA), "/training/anywhere/workload/[athleteId]": await one(MAYA),
  "/billing/invoices/[id]": await one("select i.id from invoices i order by created_at desc limit 1"),
  "/billing/memberships/[id]": await one("select id from memberships where status = 'active' order by id limit 1"),
  "/schedule/sessions/[id]": await one("select s.id from schedule_sessions s join bookings b on b.session_id = s.id where s.starts_at < now() group by s.id order by count(*) desc limit 1"),
  "/schedule/classes/[id]": await one("select id from schedule_sessions where starts_at > now() order by starts_at limit 1"),
  "/training/programs/[id]": await one("select id from programs limit 1"), "/training/workouts/[id]": await one("select id from workouts limit 1"), "/training/exercises/[id]": await one("select id from exercises limit 1"),
  "/people/leads/[id]": await one("select id from leads limit 1"), "/messages/[threadId]": await one("select id from threads limit 1"), "/events/[id]": await one("select id from events limit 1"),
};
const walk = (d, p = "") => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${d}/${e.name}`, e.name.startsWith("(") ? p : `${p}/${e.name}`) : e.name === "page.tsx" ? [p || "/"] : []));
const routes = walk("src/app").filter((r) => !/^\/(dev|kiosk|display|invite|reset|login|s\/|r\/)/.test(r)).map((r) => (r.includes("[") ? (ids[r] ? [r, r.replace(/\[[^\]]+\]/, ids[r])] : null) : [r, r])).filter(Boolean);

const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM });
const only = process.env.ROLE ? [process.env.ROLE] : Object.keys(ROLES);
const report = await Promise.all(only.map(async (role) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`${BASE}/login`);
  await page.fill("#email", ROLES[role]);
  await page.fill("#password", "teamwork-demo-1");
  await page.click("button[type=submit]");
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
  await page.close();
  return { role, ctx, rows: [] };
}));
for (const r of report) {
  for (const [name, url] of routes) {
    const load = async () => { const t = performance.now(); const res = await r.ctx.request.get(BASE + url, { timeout: 60_000 }); const body = await res.body(); return { ms: performance.now() - t, status: res.status(), kb: Math.round(body.length / 1024), end: new URL(res.url()).pathname }; };
    const a = await load();
    if (a.end !== url) continue; // sent elsewhere: not a page for this role
    const b = await load();
    r.rows.push({ name, ms: Math.round(Math.min(a.ms, b.ms)), kb: b.kb, status: b.status });
  }
  const sorted = r.rows.map((x) => x.ms).sort((x, y) => x - y);
  console.log(`\n${r.role}: ${r.rows.length} pages, median ${sorted[sorted.length >> 1]} ms, slowest ${sorted.at(-1)} ms`);
  for (const x of r.rows.filter((x) => x.ms > SLOW || x.kb > 600 || x.status >= 500).sort((x, y) => y.ms - x.ms)) console.log(`  ${String(x.ms).padStart(6)} ms ${String(x.kb).padStart(6)} kB ${x.status} ${x.name}`);
}
await browser.close();
await pool.end();
