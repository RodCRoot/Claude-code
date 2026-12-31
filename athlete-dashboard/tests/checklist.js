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
    .replace('[7,17.9,.88,12.5,206,1.46]', '[7,16.0,1.05,15.6,170,1.10]').replace('target: 19.5', 'target: 20.5').replace('age: 17', 'age: 16').replace(/notes: '[^']*'/, "notes: 'Changed.'");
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

  // Every test type gives a message in the group sheet
  p = await open(); await p.click('#openTest'); await p.click('#toGroup'); const kinds = await p.locator('#gT option').evaluateAll(o => o.map(x => x.value)), silent = [];
  for (const t of kinds) { await p.selectOption('#gT', t); if (t === 'splits') await p.check('#gSame'); const i = p.locator('.gr').first().locator('.gi input'), n = await i.count(), v = t === 'splits' ? ['1.71', '3.30'] : ['200', '3']; for (let k = 0; k < n; k++) await i.nth(k).fill(v[k]); if (!(await p.locator('.gm').first().innerText()).trim()) silent.push(t); }
  ok(!silent.length, `All ${kinds.length} test types are checked in the group sheet ${silent}`);

  // Jump check: same height with a changed strategy, three small slips in a row, height drop, too little data, effort check, once-a-week note
  const jc = await p.evaluate(() => {
    const day = (d, h, t, dep, b, v) => ({ date: ago(d), height: h, takeoff: t, rsimod: h * .0254 / t, depth: dep, brake: b, brakeVel: v });
    const base = [[30, 16], [27, 16.2], [24, 15.8], [21, 16.1], [18, 15.9], [15, 16]].map(([d, h], k) => [d, h, k === 5 ? 1 : k]).map(([d, h, i]) => day(d, h, .9 + (i % 3 - 1) * .01, 12 + (i % 3 - 1) * .2, 200 + (i % 3 - 1) * 3, 1.4 + (i % 3 - 1) * .02));
    const go = days => jumpCheck({ jumpDays: days }), last = go([...base, day(2, 16.1, 1.05, 15, 165, 1.15)]);
    return { how: last.state, n: last.how.length, soft: last.soft, sparse: last.sparse, ok: go([...base, day(2, 16.1, .9, 12, 201, 1.41)]).state, low: go([...base, day(2, 14, .9, 12, 200, 1.4)]).state,
      run: go([...base, day(8, 16, .92, 12, 200, 1.4), day(5, 16, .92, 12, 200, 1.4), day(2, 16, .92, 12, 200, 1.4)]).state, two: go([...base, day(5, 16, .92, 12, 200, 1.4), day(2, 16, .92, 12, 200, 1.4)]).state,
      better: go([...base, day(8, 16.6, .87, 12, 206, 1.44), day(5, 16.6, .87, 12, 206, 1.44), day(2, 16.7, .87, 12, 206, 1.44)]).state, need: go(base.slice(0, 3)).need,
      weekly: go([day(23, 16, .9, 12, 200, 1.4), day(16, 16, .9, 12, 200, 1.4), day(9, 16, .9, 12, 200, 1.4), day(2, 16, .9, 12, 200, 1.4)]).sparse,
      flagged: ROSTER.filter(a => flags(a).some(f => f.type === 'jumpcheck')).map(a => a.id), paper: ROSTER.map(paper).join(' ').match(/Jump check|braking/i) };
  });
  ok(jc.how === 'how' && jc.n === 4 && jc.soft && !jc.sparse && jc.ok === 'ok' && jc.low === 'low' && jc.run === 'run' && jc.two === 'ok' && jc.better === 'ok' && jc.need === 1 && jc.weekly && jc.flagged.join() === 'jordan-hayes' && !jc.paper, `Jump check: ${JSON.stringify(jc)}`);
  // How often they jump changes the advice: several times a week, weekly, rarely, back from time off
  const often = await p.evaluate(() => {
    const run = (days, h) => { const a = { ...ROSTER[4], jumpDays: days.map((d, i) => ({ date: ago(d), height: i === days.length - 1 ? h : 16, takeoff: .9, rsimod: .45, depth: 12, brake: 200, brakeVel: 1.4 })) };
      return [jumpCheckCard(a).match(/about once a week|less than once a week|first jump day in \d+ days/)?.[0] || 'none', flags(a).find(f => f.type === 'jumpcheck')?.next.match(/trust how they feel|may be time off|cut jumps/g)?.join('+')]; };
    return [run([14, 11, 8, 5, 2], 14), run([23, 16, 9, 2], 14), run([38, 26, 14, 2], 14), run([32, 29, 26, 2], 14)];
  });
  ok(JSON.stringify(often) === JSON.stringify([['none', 'cut jumps'], ['about once a week', 'cut jumps+trust how they feel'], ['less than once a week', 'cut jumps+trust how they feel'], ['first jump day in 24 days', 'may be time off']]), `Advice fits how often they jump: ${JSON.stringify(often)}`);
  // Growth: fast at 7.3 cm a year, not at 6.6; weight notes both ways; none of it outside the coach panel
  const grow = await p.evaluate(() => {
    const mk = (cm, w1) => ({ tests: { height: [{ date: ago(365), value: 60 }, { date: ago(0), value: 60 + cm / 2.54 }] }, body: [{ date: ago(100), weight: 100 }, { date: ago(1), weight: w1 }], lifts: [], age: 13 });
    const g = (cm, w) => { const a = { ...ROSTER[3], ...mk(cm, w) }; return growthNotes(a).map(x => x.now); };
    const out = ROSTER.map(a => { pick(a.id); return $('#profile').textContent + paper(a); }).join(' ');
    return { fast: g(7.3, 104), slow: g(6.6, 106), loss: g(3, 94), leak: /Growing fast|Bodyweight (up|down)|Grew \d/.test(out) };
  });
  ok(grow.fast.join() === 'true,false' && grow.slow.join() === 'false,true' && grow.loss.join() === 'false,true' && !grow.leak, `Growth and weight notes, coach only: ${JSON.stringify(grow)}`);
  // Goal: refuses a target already beaten, saves a good one, shows on the profile and the parent report
  await p.evaluate(() => { document.querySelectorAll('dialog[open]').forEach(d => d.close()); pick('owen-park'); });
  await p.click('#goalBtn'); await p.selectOption('#goT', 'vertical'); await p.fill('#goV', '5'); await p.click('#goalForm [type=submit]'); const refused = /already/.test(await p.textContent('#goM'));
  await p.fill('#goV', '14'); await p.fill('#goW', 'Block a shot <b>'); await p.click('#goalForm [type=submit]');
  const gl = await p.evaluate(() => ({ shut: !$('#testDlg').open, card: $('#profile').textContent.includes('Block a shot <b>'), paper: paper(current()).includes('Block a shot &lt;b&gt;'), month: sessionsThisMonth(current()) === current().attendance.filter(x => x.date.slice(0, 7) === TODAY().slice(0, 7) && ['attended', 'makeup'].includes(x.status)).length }));
  ok(refused && gl.shut && gl.card && gl.paper && gl.month, `Goal card: ${JSON.stringify({ refused, ...gl })}`);
  const st = await p.evaluate(() => { const a = ROSTER.find(x => x.id === 'marcus-bell'), keep = a.tests, saved = a.nextTest, hide = a.history, r = {}, set = (k, rows) => a.tests = { ...a.tests, [k]: rows.map(([d, value]) => ({ date: ago(d), value, verified: true })) };
    a.tests = {}; r.none = !sinceStart(a).length && /starting line/.test(startCard(a)) && startLine(a, []) === ''; set('sprint40', [[70, 5]]); r.single = !sinceStart(a).length;
    set('sprint40', [[70, 5], [40, 4.7], [5, 4.8]]); set('vertical', [[70, 16], [5, 15]]); set('broad', [[70, 100], [5, 100]]); const g = k => sinceStart(a).find(x => x.k === k);
    r.latestNotBest = Math.abs(g('sprint40').diff + .2) < 1e-9 && Math.abs(g('sprint40').up - 4) < 1e-9; r.slip = g('vertical').up < 0 && /Better on 1 of 3 tests/.test(startCard(a)); r.same = g('broad').up === 0 && />Same</.test(startCard(a));
    r.report = /5\.00 to 4\.80 s/.test(startLine(a, [])) && !/Force plate|Broad/.test(startLine(a, [])) && startLine(a, [{ key: 'sprint40' }]) === '';
    const due = () => (retestDue(a)?.due || []).map(x => x.key + ':' + x.days).join(); a.nextTest = null; a.tests = {}; r.never = due(); const at = d => { set('vertical', [[d, 16]]); set('sprint10', [[1, 1.8]]); a.tests.frontsquat = [{ date: ago(1), weight: 200, reps: 3, verified: true }]; };
    at(55); r.d55 = due(); at(56); r.d56 = due(); r.book = /Book it/.test(retestCard([a])) && /1 with no date booked/.test(retestCard([a])); a.nextTest = ago(-3); r.booked = /All have a date booked/.test(retestCard([a])); a.nextTest = ago(3); r.past = retestDue(a).booked === null;
    a.history = [{ type: 'injury', what: 'Secret knee', status: 'active' }]; r.care = /Read Coach only first/.test(retestCard([a])) && !/Secret/.test(retestCard([a])); r.noFlag = !flags(a).some(x => /retest due/i.test(x.type)); r.clear = /up to date/.test(retestCard([])); a.tests = keep; a.nextTest = saved; a.history = hide; return r; });
  ok(st.none && st.single && st.latestNotBest && st.slip && st.same && st.report, `Since you started: ${JSON.stringify(st)}`);
  ok(st.never === 'vertical:null,sprint10:null,frontsquat:null' && st.d55 === '' && st.d56 === 'vertical:56' && st.book && st.booked && st.past && st.care && st.noFlag && st.clear, 'Retest reminders: due at 8 weeks, never tested, booked, past date, injury pointer without details');
  await p.evaluate(() => { store.set('goalCards', {}); renderAll(); });
  // Force plate jump and arm-swing jump never share a history or a norm; 1.4x applies to both sexes
  const j = await p.evaluate(() => { const m = ROSTER.find(a => a.id === 'marcus-bell'), girl = ROSTER.find(a => a.sex === 'F' && a.age > 12); return { cmj: hist(m, 'vertical').best, ovr: hist(m, 'standvert').best, cmjNorm: normFor(m, 'vertical') || null, ovrNorm: normFor(m, 'standvert')?.sport, std: [squat(m).std, squat(girl).std] }; });
  ok(j.cmj === 18.1 && j.ovr === 23.5 && j.cmjNorm === null && j.ovrNorm === 'Football' && j.std.join() === '1.4,1.4', 'Jump tests stay apart, squat standard is 1.4 for both sexes: ' + JSON.stringify(j));

  // Momentum math, body composition opt-in, and nothing weight-related on shared screens
  const bz = await p.evaluate(() => { const m = ROSTER.find(a => a.id === 'marcus-bell'), out = {}; out.mom = hist(m, 'momentum').best; for (const a of ROSTER) { pick(a.id); const t = document.querySelector('#profile').textContent, w = a.body.filter(b => b.weight).map(b => Math.round(b.weight)); out[a.id] = { opt: !!a.bodyOptIn, body: /Body composition/.test(t), leak: w.some(x => new RegExp('\\b' + x + ' lb(?! x| max| est| [×x])').test(t)) }; } out.typed = GROUP_TESTS().includes('momentum'); out.board = boardTests().includes('momentum'); return out; });
  const own = 205 / 2.2046226218 * Math.sqrt(2 * 9.80665 * 18.1 * .0254), ath = Object.values(bz).filter(x => x && typeof x === 'object');
  ok(Math.abs(bz.mom - own) < .05 && !bz.typed && !bz.board && ath.every(x => x.opt === x.body) && ath.filter(x => !x.opt).every(x => !x.leak), `Momentum ${bz.mom.toFixed(1)} matches ${own.toFixed(1)}; body composition shows for ${ath.filter(x => x.body).length} opted-in athletes only ${JSON.stringify(Object.entries(bz).filter(([, x]) => x?.leak && !x.opt).map(x => x[0]))}`);

  // Coach only panel: closed on open, closes when switching, never on reports or TV. Grades drive groups.
  await p.evaluate(() => { document.querySelectorAll('dialog[open]').forEach(d => d.close()); pick('eli-navarro'); }); const seesAnkle = () => p.evaluate(() => /ankle/i.test(document.body.innerText)); const shut = await seesAnkle(); await p.click('#privBtn'); const openNow = await seesAnkle();
  await p.evaluate(() => { pick('marcus-bell'); pick('eli-navarro'); }); const shutAgain = await seesAnkle();
  const elsewhere = await p.evaluate(() => ROSTER.map(paper).join('') + JSON.stringify(tvSlides()));
  ok(!shut && openNow && !shutAgain && !/ankle|wrist|ligament|depth jumps/i.test(elsewhere), 'Injury history opens only on tap, closes on switching, and is not on reports or TV');
  const gr = await p.evaluate(() => [5, 6, 8, 9, 12, 13].map(g => liveGroups({ gradYear: classOf(g), group: ['High School', 'All Girls'] }).join('+'))); ok(gr.join() === 'Youth+All Girls,Middle School+All Girls,Middle School+All Girls,High School+All Girls,High School+All Girls,College+All Girls', 'Groups follow the grade');

  // Extras: group sheet, team view, batch reports, gym TV
  p = await open(); await p.click('#toggleTeam'); ok(await p.locator('#team .big-table tbody tr').count() === 8, 'Team view lists all 8');
  await p.click('.chip[data-group="All Girls"]'); ok(await p.locator('#team .big-table tbody tr').count() === 2, 'Team view follows the group filter'); await p.click('.chip[data-group="All"]');
  await p.click('#openTest'); await p.click('#toGroup'); const cell = id => p.locator(`.gr[data-a="${id}"] input[type=number]`).first();
  await cell('marcus-bell').fill('18.6'); await cell('ava-lind').fill('16'); await p.click('#gReview');
  ok(/1 will be held/.test(await p.textContent('#gVerdict')) && await p.evaluate(() => localStorage.getItem('tw.results')) === null, 'Group sheet warns about the outlier before saving');
  await cell('owen-park').fill('11.5'); ok(await p.locator('#gSave').count() === 0, 'Editing after review asks for a new review'); await p.click('#gReview'); await p.click('#gSave');
  const best = await p.evaluate(() => ['marcus-bell', 'ava-lind', 'owen-park'].map(i => hist(ROSTER.find(a => a.id === i), 'vertical').best)); ok(best.join() === '18.6,13.4,11.5', 'Group save counts good results and holds the outlier: ' + best);
  await p.click('#testDlg [data-close]'); await p.click('#openReport'); await p.click('#allReports'); const all = await p.pdf({ preferCSSPageSize: true });
  ok((all.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length === 8, 'All 8 parent reports print on 8 pages'); await p.click('#report [data-close]');
  await p.evaluate(() => { HTMLElement.prototype.requestFullscreen = undefined; }); await p.click('#openTv');
  const tv = await p.evaluate(() => { const n = tvSlides().length, t = []; let over = 0; for (let i = 0; i < n; i++) { t.push(document.querySelector('#tv').innerText); for (const c of document.querySelectorAll('.tvc')) if (c.scrollHeight > c.clientHeight + 1 || c.scrollWidth > c.clientWidth + 1) over++; tvStep(1); } return { text: t.join(' '), over, n }; });
  const last = await p.evaluate(() => ROSTER.map(a => a.name.split(' ').at(-1))); ok(!tv.over && !last.some(l => tv.text.includes(l)) && !/waiver|missed|sleep|4\.26|bodyweight/i.test(tv.text), `Gym TV: ${tv.n} screens, nothing cut off, no last names or private data`);
  await p.keyboard.press('Escape'); ok(!await p.evaluate(() => document.querySelector('#tv').open), 'Escape closes gym TV');

  await p.evaluate(() => localStorage.setItem('tw.roster', JSON.stringify({ athletes: [{ id: 'new', name: 'New Person', age: 15, sex: '', sport: '', group: ['High School'], goals: {}, tests: {}, attendance: [], recovery: [], body: [], membership: {} }] }))); await p.reload();
  const blank = await p.evaluate(() => document.body.innerText); ok(/New Person/.test(blank) && /No recent data/.test(blank) && !/on track/i.test(blank), 'An athlete with no data is never called on track');

  // 6. sizes: no sideways scroll, no text under 12px on screen
  for (const [n, w, h] of [['phone', 390, 844], ['small phone', 320, 640], ['tablet', 820, 1180], ['TV 1080p', 1920, 1080], ['TV 4K', 3840, 2160]]) {
    const q = await open({ viewport: { width: w, height: h } }); let worst = 0, small = 99;
    for (const id of ids) { await q.evaluate(i => pick(i), id); const m = await q.evaluate(() => { let s = 99; for (const e of document.querySelectorAll('body *')) { if (![...e.childNodes].some(c => c.nodeType === 3 && c.data.trim()) || !e.getClientRects().length || e.closest('dialog,script,#tip')) continue; let px = parseFloat(getComputedStyle(e).fontSize); if (e.ownerSVGElement) px *= e.ownerSVGElement.getBoundingClientRect().width / e.ownerSVGElement.viewBox.baseVal.width; s = Math.min(s, px); } return [document.documentElement.scrollWidth - innerWidth, s]; }); worst = Math.max(worst, m[0]); small = Math.min(small, m[1]); }
    await q.click('#toggleTeam'); worst = Math.max(worst, await q.evaluate(() => document.documentElement.scrollWidth - innerWidth)); await q.click('#toggleTeam');
    ok(worst <= 0 && small >= (w >= 1900 ? 16 : 10.5), `6. ${n} ${w}px: sideways scroll ${worst}px, smallest text ${small.toFixed(1)}px`); await q.screenshot({ path: path.join(out, n.replace(/ /g, '') + '.png') }); }
  ok(!errs.length, 'No script errors ' + errs.slice(0, 3)); await b.close(); console.log(bad ? bad + ' failed' : 'All passed'); process.exit(bad ? 1 : 0);
})();
