#!/usr/bin/env node
/**
 * STP renderer - release check for render_stp.js (no NetSuite, no real figures).
 * Builds a signed sample from made-up figures with netsuite/intex_stp_report_ss.js, renders it, and checks:
 *   - a good file renders (exit 0) to HTML + one-page PDF + manifest, with the expected labels
 *   - a wrong key, a changed figure and an old-schema file are all refused (exit 1)
 * Needs: npm install playwright@1.56.1   Run:  node tests/stp/render_check.js
 * Leaves previews in tests/stp/out/ (git-ignored) - open the HTML and PDF and look at them before releasing.
 */
'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto'), { spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '../..'), OUT = path.join(__dirname, 'out'), KEY = 'test-key-not-real';
let mod;
global.define = (deps, f) => { mod = f(...deps.map(() => ({}))); };
require(path.join(ROOT, 'netsuite/intex_stp_report_ss.js'));

const budgets = {};
['VIC', 'VIC COM 1', 'VIC COM 2', 'NSW', 'NSW COM', 'QLD', 'QLD COM', 'WA', 'TAS'].forEach((r) => {
    budgets['AU|' + r] = r.includes('COM') ? { sales: 0, gp: 0 } : { sales: 1000, gp: 1000 };
});
budgets['AU|SA/NT'] = { sales: 1100, gp: 1100 }; budgets['AU|NT'] = { sales: 100, gp: 100 };
budgets['NZ|DISTRIBUTION'] = { sales: 0, gp: 0 }; budgets['NZ|COMMERCIAL'] = { sales: 1000, gp: 1000 }; budgets['NZ|OTHER'] = { sales: 0, gp: 0 };
const fig = { VIC: [600, 100], NSW: [520, 470], QLD: [1050, 880], 'STH AUST': [1080, 950], WA: [300, 900], TAS: [480, 470], Commercial: [530, 400] };
const sign = (d) => {
    const { signature, checksum, ...rest } = d;
    rest.signature = crypto.createHmac('sha256', Buffer.from(KEY)).update(JSON.stringify(rest)).digest('hex');
    rest.checksum = crypto.createHash('sha256').update(JSON.stringify(rest)).digest('hex');
    return rest;
};
const data = sign(Object.assign(mod._test.buildData('2026-12-15', '2026-12',
    Object.entries(fig).map(([t, [s, g]]) => ({ sub: t === 'Commercial' ? 7 : 3, territory: t, sales: s, gp: g })),
    budgets, { AU: { total: 20, elapsed: 10 }, NZ: { total: 20, elapsed: 10 } }, []), { generatedAt: 'test' }));

fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(OUT, { recursive: true });
const write = (name, d) => { const p = path.join(OUT, name); fs.writeFileSync(p, JSON.stringify(d, null, 1)); return p; };
const render = (file, key, dir) => spawnSync(process.execPath, [path.join(ROOT, 'render_stp.js'), file, path.join(OUT, dir)],
    { env: Object.assign({}, process.env, { STP_HMAC_KEY: key }), encoding: 'utf8' });

let failed = 0;
const ok = (cond, label) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`); if (!cond) failed++; };

const good = render(write('good.json', data), KEY, 'render');
ok(good.status === 0, `good file renders (exit ${good.status}) ${good.status ? good.stderr.trim() : ''}`);
if (good.status === 0) {
    const base = path.join(OUT, 'render', 'STP_Report_2026-12-15');
    const html = fs.readFileSync(base + '.html', 'utf8');
    const pdf = fs.readFileSync(base + '.pdf', 'latin1');
    const man = JSON.parse(fs.readFileSync(base + '.manifest.json', 'utf8'));
    ok(man.subject === 'STP REPORT - 15/12/2026' && man.status === 'ok', 'manifest subject and status');
    ['Company AU', 'Company NZ', 'Branch sales on track', 'Branch sales and GP on track', 'Branch sales met',
        'Branch sales and GP met', 'Company Sales and GP bonus on track', 'Company Sales bonus on track']
        .forEach((t) => ok(html.includes(t), `HTML shows "${t}"`));
    ok(!/not achieved/i.test(html), 'HTML has no "not achieved" label');
    const pages = (pdf.match(/\/Type\s*\/Page[^s]/g) || []).length;
    ok(pages === 1, `PDF is one page (${pages})`);
}
ok(render(path.join(OUT, 'good.json'), 'wrong-key', 'x1').status === 1, 'wrong key refused');
const tampered = JSON.parse(JSON.stringify(data)); tampered.branches[0].salesMtdPct = 1.5;
ok(render(write('tampered.json', tampered), KEY, 'x2').status === 1, 'changed figure refused');
const old = sign(Object.assign({}, data, { schema: 'intex-stp/1' }));
ok(render(write('old.json', old), KEY, 'x3').status === 1, 'old schema refused');

console.log(failed ? `\n${failed} FAILED` : `\nALL PASS - now open ${path.join(OUT, 'render')} and look at the HTML and PDF.`);
process.exit(failed ? 1 : 0);
