#!/usr/bin/env node
/**
 * Daily Sales Report - Indent / International exclusion from report date 2027-01-01.
 * Checks the SuiteQL that netsuite/intex_daily_territory_report_ss.js builds. No NetSuite needed; no real data.
 * Run:  node tests/dsr/exclusion_tests.js      (PRINT_SQL=1 prints the January queries)
 */
'use strict';
const path = require('path');
const seen = [];
const fakeQuery = { runSuiteQL: (o) => { seen.push(o); return { asMappedResults: () => [] }; } };
let mod;
global.define = (deps, f) => { mod = f(...deps.map((d) => (d === 'N/query' ? fakeQuery : {}))); };
require(path.resolve(__dirname, '../../netsuite/intex_daily_territory_report_ss.js'));
const { getActuals, getDailyAU, exclusionsApply } = mod._test;

let failed = 0;
const ok = (label, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`); if (!cond) failed++; };
// Order of queries: getActuals -> invoices, journals; getDailyAU -> daily invoices, daily journals.
const sqlFor = (asOf) => {
    seen.length = 0;
    getActuals(asOf.slice(0, 8) + '01', asOf);
    getDailyAU(asOf.slice(0, 8) + '01', asOf);
    return { inv: seen[0].query, jnl: seen[1].query, dInv: seen[2].query, dJnl: seen[3].query };
};
const INDENT = /tl\.item NOT IN \(SELECT ix\.id FROM item ix WHERE UPPER\(ix\.itemid\) LIKE 'ID%'\)/;
const INTL_HDR = /NVL\(BUILTIN\.DF\(t\.cseg_f5_territory\), '-'\) <> 'International'/;
const INTL_JNL = /NVL\(NVL\(BUILTIN\.DF\(tl\.cseg_f5_territory\), BUILTIN\.DF\(t\.cseg_f5_territory\)\), '-'\) <> 'International'/;
const CUR = /BUILTIN\.DF\(t\.currency\) IN \('AUD', 'NZD'\)/;
const beforeGroup = (q) => q.indexOf("<> 'International'") < q.indexOf('GROUP BY');

ok('31 Dec 2026: no exclusions', !exclusionsApply('2026-12-31'));
ok('1 Jan 2027 onwards: exclusions apply', exclusionsApply('2027-01-01') && exclusionsApply('2027-07-01'));

const dec = sqlFor('2026-12-10');
ok('Dec: none of the four queries has the new filters',
    Object.values(dec).every((q) => !INDENT.test(q) && !/'International'/.test(q) && !/t\.currency/.test(q)));

const jan = sqlFor('2027-01-15');
ok('Jan invoices: Indent, International territory, AUD/NZD only', INDENT.test(jan.inv) && INTL_HDR.test(jan.inv) && CUR.test(jan.inv));
ok('Jan journals: International (line else header) and AUD/NZD; no item test', INTL_JNL.test(jan.jnl) && CUR.test(jan.jnl) && !INDENT.test(jan.jnl));
ok('Jan pace chart invoices: same three filters', INDENT.test(jan.dInv) && INTL_HDR.test(jan.dInv) && CUR.test(jan.dInv));
ok('Jan pace chart journals: same as journals', INTL_JNL.test(jan.dJnl) && CUR.test(jan.dJnl) && !INDENT.test(jan.dJnl));
ok('Filters sit before GROUP BY', Object.values(jan).every(beforeGroup));
ok('Query parameters unchanged (no new placeholders)', Object.keys(dec).every((k) =>
    (dec[k].match(/\?/g) || []).length === (jan[k].match(/\?/g) || []).length));

if (process.env.PRINT_SQL) Object.entries(jan).forEach(([k, q]) => console.log(`\n--- ${k} ---\n${q}`));
console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
process.exit(failed ? 1 : 0);
