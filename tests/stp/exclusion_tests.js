#!/usr/bin/env node
/**
 * Indent / International exclusion (from report date 2027-01-01) - checks the SuiteQL the STP script builds.
 * No NetSuite needed. Run:  node tests/stp/exclusion_tests.js
 * Set PRINT_SQL=1 to print the January queries (to paste into the NetSuite connector for a live check).
 */
'use strict';
const path = require('path');
const seen = [];
const fakeQuery = { runSuiteQL: (o) => { seen.push(o); return { asMappedResults: () => [] }; } };
let mod;
global.define = (deps, f) => { mod = f(...deps.map((d) => (d === 'N/query' ? fakeQuery : {}))); };
require(path.resolve(__dirname, '../../netsuite/intex_stp_report_ss.js'));
const { getActuals, getJournals, exclusionsApply } = mod._test;

let failed = 0;
const ok = (label, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`); if (!cond) failed++; };
const sqlFor = (asOf) => {
    seen.length = 0;
    const ex = exclusionsApply(asOf);
    getActuals(asOf.slice(0, 8) + '01', asOf, ex);
    getJournals(asOf.slice(0, 8) + '01', asOf, ex);
    return { inv: seen[0].query, jnl: seen[1].query };
};

ok('31 Dec 2026: no exclusions', !exclusionsApply('2026-12-31'));
ok('1 Jan 2027: exclusions apply', exclusionsApply('2027-01-01'));
ok('Later dates: exclusions apply', exclusionsApply('2027-06-30') && exclusionsApply('2028-01-03'));

const dec = sqlFor('2026-12-10');
ok('Dec invoices: no Indent / International / currency filter',
    !/LIKE 'ID%'/.test(dec.inv) && !/International/.test(dec.inv) && !/t\.currency/.test(dec.inv));
ok('Dec journals: no International / currency filter', !/International/.test(dec.jnl) && !/t\.currency/.test(dec.jnl));

const jan = sqlFor('2027-01-15');
ok('Jan invoices: Indent items (code ID...) excluded', /tl\.item NOT IN \(SELECT ix\.id FROM item ix WHERE UPPER\(ix\.itemid\) LIKE 'ID%'\)/.test(jan.inv));
ok('Jan invoices: territory International excluded', /NVL\(BUILTIN\.DF\(t\.cseg_f5_territory\), '-'\) <> 'International'/.test(jan.inv));
ok('Jan invoices: only AUD / NZD transactions', /BUILTIN\.DF\(t\.currency\) IN \('AUD', 'NZD'\)/.test(jan.inv));
ok('Jan journals: International excluded (line, else header territory)',
    /NVL\(NVL\(BUILTIN\.DF\(tl\.cseg_f5_territory\), BUILTIN\.DF\(t\.cseg_f5_territory\)\), '-'\) <> 'International'/.test(jan.jnl));
ok('Jan journals: only AUD / NZD transactions', /BUILTIN\.DF\(t\.currency\) IN \('AUD', 'NZD'\)/.test(jan.jnl));
ok('Jan journals: no item test (journals have no item)', !/LIKE 'ID%'/.test(jan.jnl));
ok('Filters sit before GROUP BY', jan.inv.indexOf("'International'") < jan.inv.indexOf('GROUP BY')
    && jan.jnl.indexOf("'International'") < jan.jnl.indexOf('GROUP BY'));

if (process.env.PRINT_SQL) console.log('\n--- invoices ---\n' + jan.inv + '\n--- journals ---\n' + jan.jnl);
console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
process.exit(failed ? 1 : 0);
