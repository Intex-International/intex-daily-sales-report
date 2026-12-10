#!/usr/bin/env node
/**
 * STP status rules - regression tests for netsuite/intex_stp_report_ss.js (no NetSuite needed).
 * Every figure here is made up. Run:  node tests/stp/status_tests.js
 *
 * Each case sets month-to-date figures with budgets of 1,000 sales / 1,000 GP per branch and
 * 10 of 20 working days elapsed, so the MTD budget is 500 / 500.
 */
'use strict';
const path = require('path');
let mod;
global.define = (deps, f) => { mod = f(...deps.map(() => ({}))); };
require(path.resolve(__dirname, '../../netsuite/intex_stp_report_ss.js'));
const { buildData } = mod._test;

const cal = { AU: { total: 20, elapsed: 10 }, NZ: { total: 20, elapsed: 10 } };
const budgets = {};
['VIC', 'VIC COM 1', 'VIC COM 2', 'NSW', 'NSW COM', 'QLD', 'QLD COM', 'WA', 'TAS'].forEach((r) => {
    budgets['AU|' + r] = r.includes('COM') ? { sales: 0, gp: 0 } : { sales: 1000, gp: 1000 };
});
budgets['AU|SA/NT'] = { sales: 1100, gp: 1100 };
budgets['AU|NT'] = { sales: 100, gp: 100 }; // SA alone = 1,000
budgets['NZ|DISTRIBUTION'] = { sales: 0, gp: 0 };
budgets['NZ|COMMERCIAL'] = { sales: 1000, gp: 1000 };
budgets['NZ|OTHER'] = { sales: 0, gp: 0 };

const run = (fig) => buildData('2026-12-15', '2026-12',
    Object.entries(fig).map(([t, [s, g]]) => ({ sub: t === 'Commercial' ? 7 : 3, territory: t, sales: s, gp: g })),
    budgets, cal, []);

let failed = 0;
const check = (label, d, want) => {
    const got = {};
    d.branches.forEach((b) => { got[b.name] = [b.status, b.intexStatus]; });
    const bad = Object.entries(want).filter(([n, w]) => JSON.stringify(got[n]) !== JSON.stringify(w));
    bad.forEach(([n, w]) => console.log(`  ${n}: got ${JSON.stringify(got[n])}, want ${JSON.stringify(w)}`));
    console.log(`${bad.length ? 'FAIL' : 'PASS'}  ${label}`);
    failed += bad.length ? 1 : 0;
};

check('branch statuses; Intex AU under its MTD budget so no Intex line', run({
    VIC: [-700, 0],          // credits pull Intex AU to 2,799 of its 3,000 MTD budget; VIC itself: no status
    NSW: [500, 449],         // sales 100% MTD, GP 89.8% MTD -> sales on track
    QLD: [500, 450],         // GP exactly 90% MTD passes -> sales and GP on track
    'STH AUST': [1000, 899], // sales met for the month, GP on track but under 90% of month -> sales met
    WA: [1000, 900],         // sales and GP met
    TAS: [499, 1000],        // GP alone earns nothing
    NT: [99999, 99999],      // NT is excluded: must not lift SA or Intex AU
    Commercial: [400, 400]
}), {
    VIC: [null, null], NSW: ['SALES_ON_TRACK', null], QLD: ['SALES_GP_ON_TRACK', null], SA: ['SALES_MET', null],
    WA: ['SALES_GP_MET', null], TAS: [null, null], NZ: [null, null]
});

check('Intex sales on track only (Intex GP under 90% MTD)', run({
    VIC: [600, 100], NSW: [600, 100], QLD: [600, 100], 'STH AUST': [600, 100], WA: [600, 100], TAS: [600, 100], Commercial: [0, 0]
}), { VIC: ['SALES_ON_TRACK', 'INTEX_SALES_ON_TRACK'], TAS: ['SALES_ON_TRACK', 'INTEX_SALES_ON_TRACK'], NZ: [null, null] });

check('Intex sales and GP on track; branch without a status gets no Intex line', run({
    VIC: [1000, 1000], NSW: [500, 450], QLD: [500, 450], 'STH AUST': [500, 450], WA: [500, 450], TAS: [100, 100], Commercial: [0, 0]
}), { VIC: ['SALES_GP_MET', 'INTEX_SALES_GP_ON_TRACK'], NSW: ['SALES_GP_ON_TRACK', 'INTEX_SALES_GP_ON_TRACK'], TAS: [null, null] });

check('"Intex Sales bonus achieved" needs the branch met too (AU and NZ judged separately)', run({
    VIC: [1500, 1500], NSW: [1000, 900], QLD: [1000, 899], 'STH AUST': [600, 600], WA: [1000, 1000], TAS: [1000, 1000], Commercial: [1000, 900]
}), {
    VIC: ['SALES_GP_MET', 'INTEX_ACHIEVED'], NSW: ['SALES_GP_MET', 'INTEX_ACHIEVED'], QLD: ['SALES_MET', 'INTEX_SALES_GP_ON_TRACK'],
    SA: ['SALES_GP_ON_TRACK', 'INTEX_SALES_GP_ON_TRACK'], NZ: ['SALES_GP_MET', 'INTEX_ACHIEVED']
});

const wd = mod._test.workingDays('2026-11-27', ['2026-11-03']);
const wdOk = wd.total === 20 && wd.elapsed === 19;
console.log(`${wdOk ? 'PASS' : 'FAIL'}  working days Nov 2026 with Melbourne Cup: ${wd.elapsed} of ${wd.total} (want 19 of 20)`);
failed += wdOk ? 0 : 1;

console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
process.exit(failed ? 1 : 0);
