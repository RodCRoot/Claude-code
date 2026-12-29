/* Runs the six acceptance checks in a real browser.  node tests/checklist.js [folder for screenshots]
   Needs Playwright with Chromium.                                                                    */
const { chromium } = require('playwright'), fs = require('fs'), path = require('path'), os = require('os');
const file = path.join(__dirname, '..', 'index.html'), url = 'file://' + file, out = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'tw-'));
let bad = 0; const ok = (c, m) => { if (!c) bad++; console.log((c ? 'PASS ' : 'FAIL ') + m); };
(async () => {
  const b = await chromium.launch(), errs = [];
  const open = async (o = {}, u = url) => { const c = await b.newContext({ viewport: { width: 1440, height: 900 }, ...o }), p = await c.newPage(); p.on('pageerror', e => errs.push(String(e))); await p.goto(u); await p.waitForTimeout(300); return p; };
  const cards = p => p.$$eval('#profile .card', x => x.map(c => c.querySelector('h2').textContent + '|' + c.textContent));

  // 1. eight athletes, every card changes
  let p = await open(), ids = await p.$$eval('.who', x => x.map(e => e.dataset.id)); const seen = [];
  for (const id of ids) { await p.click(`.who[data-id="${id}"]`); seen.push(await cards(p)); }
  const nCards = seen[0].length; let same = 0;
  for (let k = 0; k < nCards; k++) if (new Set(seen.map(s => s[k])).size !== 8) same++;
  ok(ids.length === 8 && seen.every(s => s.length === nCards) && !same, `1. ${ids.length} athletes, ${nCards} cards each, ${same} cards repeat between athletes`);

  // 2. change every number in Marcus's data: every card must change, and the page has no data in its HTML
  const src = fs.readFileSync(file, 'utf8'), body = src.slice(src.indexOf('<body>'), src.indexOf('<script>', src.indexOf('<body>'))).replace(/<!--.*?-->|<[^>]+>/gs, ' ');
  const start = src.indexOf("id: 'marcus-bell'"), end = src.indexOf("id: 'ava-lind'"); let blk = src.slice(start, end);
  blk = blk.replace(/value: ([\d.]+)/g, (_, v) => 'value: ' + +(v * 1.03).toFixed(3)).replace(/t10: ([\d.]+), t25: ([\d.]+)/g, (_, x, y) => `t10: ${(x * 1.05).toFixed(2)}, t25: ${(y * 1.05).toFixed(2)}`)
    .replace(/reps: (\d+)/g, (_, r) => 'reps: ' + (+r + 1)).replace('missed: [16, 31]', 'missed: [2, 9, 16]').replace('[8.3, 78, 2, null]', '[6.2, 51, 6, null]').replace('weight: 205, lean: 174', 'weight: 211, lean: 171')
    .replace('age: 17', 'age: 16').replace(/notes: '[^']*'/, "notes: 'Changed.'");
  const tmp = path.join(out, 'edited.html'); fs.writeFileSync(tmp, src.slice(0, start) + blk + src.slice(end));
  const e = await open({}, 'file://' + tmp), c2 = await cards(e), c1 = seen[0], say = s => e.$$eval('#profile .say', x => x.map(q => q.textContent)); await say();
  const says1 = await (async () => { await p.click('.who[data-id="marcus-bell"]'); return p.$$eval('#profile .say', x => x.map(q => q.textContent)); })(), says2 = await say();
  const stuck = c1.filter((t, i) => t === c2[i]).map(t => t.split('|')[0]), stuckSay = says1.filter((t, i) => t === says2[i]);
  ok(!stuck.length && !stuckSay.length && !/\d/.test(body), `2. data edit changed ${c1.length - stuck.length} of ${c1.length} cards; digits in the HTML body: ${(body.match(/\d/g) || []).length}; sentences unchanged: ${JSON.stringify(stuckSay)}`);

  // 3. sprint estimator vs reference times built independently: pick Vmax and tau, and compute times with the Lambert W closed form
  const W = z => { let w = 0; for (let i = 0; i < 200; i++) { const ew = Math.exp(w); w -= (w * ew - z) / (ew * (w + 1)); } return w; };   // Newton
  const T = (x, V, tau) => x / V + tau + tau * W(-Math.exp(-1 - x / (V * tau)));
  for (const [V, tau, age] of [[10.30, 0.84, 17], [8.80, 0.93, 14], [9.80, 0.70, 20], [7.80, 0.91, 12]]) {
    const t10 = +T(10, V, tau).toFixed(2), t25 = +T(25, V, tau).toFixed(2), t40 = T(40, V, tau), r = await p.evaluate(a => fitSprint(...a), [t10, t25, age]);
    ok(!r.reasons.length && Math.abs(r.t40 - t40) <= 0.07, `3. ${t10} / ${t25}: estimate ${r.t40.toFixed(3)}, true ${t40.toFixed(3)}, off ${(r.t40 - t40).toFixed(3)}`);
  }
  const rs = await p.evaluate(() => [fitSprint(1.6, 4.1, 17), fitSprint(1.4, 3.4, 17), fitSprint(1.9, 3.1, 17), fitSprint(1.45, 2.75, 12), estimate({ t10: 1.7, t25: 3.25, run10: 'A', run25: 'B', timing: 'electronic' }, 17)].map(x => x.reasons));
  ok(rs.every(x => x.length), '3. slowing, tau low, no fit, implausible speed and mixed runs all refuse a number: ' + rs.map(x => x[0]).join(' / '));

  // 4. outlier warning before saving, hold, accept, persistence
  const enter = async v => { await p.click('#openTest'); await p.fill('#tVal', String(v)); await p.click('#testForm [type=submit]'); return p.textContent('#verdict'); };
  await p.click('.who[data-id="marcus-bell"]');
  const v1 = await enter(4.30), stored0 = await p.evaluate(() => localStorage.getItem('tw.results'));
  ok(/too good/.test(v1) && /8\.7%/.test(v1) && stored0 === null, `4. 4.30 vs best 4.71: warned, nothing saved yet. "${v1.slice(0, 90)}..."`);
  await p.click('[data-save=hold]'); await p.click('#testDlg [data-close]');
  ok((await p.textContent('.kpi .v')).startsWith('4.71') && /Marcus Bell/.test(await p.textContent('#attn')), '4. held result leaves best at 4.71 and shows in the attention panel');
  const v2 = await enter(4.65); await p.click('[data-save=ok]'); await p.click('#testDlg [data-close]');
  ok(/New best/.test(v2) && (await p.textContent('.kpi .v')).startsWith('4.65'), '4. 4.65 saves without a warning and updates the card at once');
  await p.reload(); await p.waitForTimeout(200); ok((await p.textContent('.kpi .v')).startsWith('4.65'), '4. still 4.65 after a page reload');
  for (const [t, x] of [['vertical', { '#tVal': 20.5 }], ['trapbar', { '#tW': 455, '#tR': 5 }], ['splits', { '#t10': 1.5, '#t25': 2.9 }], ['rsimod', { '#tVal': .6 }]]) {
    await p.click('#openTest'); await p.selectOption('#tT', t); for (const k in x) await p.fill(k, String(x[k])); if (t === 'splits') await p.selectOption('#tSame', 'yes'); await p.click('#testForm [type=submit]');
    ok(/too good/.test(await p.textContent('#verdict')), `4. ${t} over 8% warns too`); await p.click('[data-edit]'); await p.click('#testDlg [data-close]'); }

  // 5. parent report is one Letter page for everyone, no jargon
  const pages = []; let jargon = [];
  for (const id of ids) { await p.click(`.who[data-id="${id}"]`); await p.click('#openReport'); const t = await p.innerText('#report .paper');
    if (/RSI|impulse|asymm|tau|1RM|percentile|\bBW\b/i.test(t)) jargon.push(id); const wins = await p.locator('.win').count();
    const pdf = await p.pdf({ preferCSSPageSize: true, path: path.join(out, id + '.pdf') }); pages.push((pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length + 'p/' + wins + 'w'); await p.click('#report [data-close]'); }
  ok(pages.every(x => x === '1p/3w') && !jargon.length, `5. pages and wins per athlete: ${pages.join(' ')}; jargon found: ${jargon.length}`);
  await p.click('.who[data-id="marcus-bell"]'); await p.click('#openReport'); await p.screenshot({ path: path.join(out, 'report.png') }); await p.click('#report [data-close]');

  // 6. sizes: no sideways scroll, no text under 12px on screen
  for (const [n, w, h] of [['phone', 390, 844], ['small phone', 320, 640], ['tablet', 820, 1180], ['TV 1080p', 1920, 1080], ['TV 4K', 3840, 2160]]) {
    const q = await open({ viewport: { width: w, height: h } }); let worst = 0, small = 99;
    for (const id of ids) { await q.evaluate(i => pick(i), id); const m = await q.evaluate(() => { let s = 99; for (const e of document.querySelectorAll('body *')) { if (![...e.childNodes].some(c => c.nodeType === 3 && c.data.trim()) || !e.getClientRects().length || e.closest('dialog,script,#tip')) continue; let px = parseFloat(getComputedStyle(e).fontSize); if (e.ownerSVGElement) px *= e.ownerSVGElement.getBoundingClientRect().width / e.ownerSVGElement.viewBox.baseVal.width; s = Math.min(s, px); } return [document.documentElement.scrollWidth - innerWidth, s]; }); worst = Math.max(worst, m[0]); small = Math.min(small, m[1]); }
    ok(worst <= 0 && small >= (w >= 1900 ? 16 : 10.5), `6. ${n} ${w}px: sideways scroll ${worst}px, smallest text ${small.toFixed(1)}px`); await q.screenshot({ path: path.join(out, n.replace(/ /g, '') + '.png') }); }
  ok(!errs.length, 'No script errors ' + errs.slice(0, 3)); await b.close(); console.log(bad ? bad + ' failed' : 'All passed'); process.exit(bad ? 1 : 0);
})();
