#!/usr/bin/env node
/**
 * render_report.js - the "Indent and International sales are excluded" note shows from 1 Jan 2027 only.
 * Made-up figures only (this repo is public). Run:  node tests/dsr/render_note_check.js
 * Output: tests/dsr/out/<date>/ (HTML, PDF, manifest) - open them and look.
 */
'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const KEY = 'test-key-not-real';
const root = path.resolve(__dirname, '../..');
const outRoot = path.join(__dirname, 'out');

const row = (name, s) => ({ name, salesToday: s / 20, sales: s, salesBudgetMtd: s * 0.95, salesTarget: s * 2,
    gpToday: s / 60, gp: s / 3, gpBudgetMtd: s / 3.1, gpTarget: s / 1.5 });
const sum = (rows, name) => {
    const t = { name };
    Object.keys(rows[0]).filter((k) => k !== 'name').forEach((k) => { t[k] = Math.round(rows.reduce((a, r) => a + r[k], 0) * 100) / 100; });
    return t;
};
const sample = (asOf) => {
    const au = ['VIC', 'VIC COM 1', 'VIC COM 2', 'NSW', 'NSW COM', 'QLD', 'QLD COM', 'SA/NT', 'WA', 'TAS', 'OTHER']
        .map((n, i) => row(n, 10000 + i * 1000));
    const nz = ['DISTRIBUTION', 'COMMERCIAL', 'OTHER'].map((n, i) => row(n, 8000 + i * 500));
    const br = [['VIC', au.slice(0, 3)], ['NSW', au.slice(3, 5)], ['QLD', au.slice(5, 7)], ['SA/NT', [au[7]]], ['WA', [au[8]]], ['TAS', [au[9]]]]
        .map(([n, rs]) => sum(rs, n));
    const month = asOf.slice(0, 8);
    const dates = [];
    for (let d = 1; d <= 28; d++) { const x = `${month}${String(d).padStart(2, '0')}`; const w = new Date(x + 'T00:00:00Z').getUTCDay(); if (w && w < 6) dates.push(x); }
    const elapsed = dates.filter((x) => x <= asOf).length;
    const data = {
        schema: 'intex-daily-sales/1', asOf, generatedAt: new Date().toISOString(),
        workingDays: { AU: { total: dates.length, elapsed, dates }, NZ: { total: dates.length, elapsed, dates } },
        countries: { AU: { currency: 'AUD', rows: au, total: sum(au, 'AU Total') }, NZ: { currency: 'NZD', rows: nz, total: sum(nz, 'NZ Total') } },
        branches: { currency: 'AUD', note: 'AU branches only; AU OTHER is not in a branch. NZ is countries.NZ.total (NZD).', rows: br, total: sum(br, 'AU branches') },
        dailyAU: dates.filter((x) => x <= asOf).map((x) => ({ date: x, sales: 9000, gp: 3000 })),
        warnings: []
    };
    data.signature = crypto.createHmac('sha256', KEY).update(JSON.stringify(data)).digest('hex');
    data.checksum = crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
    return data;
};

let failed = 0;
const NOTE = 'Indent and International sales are excluded.';
[['2026-12-10', false], ['2027-01-15', true]].forEach(([asOf, want]) => {
    const dir = path.join(outRoot, asOf);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const inFile = path.join(dir, 'sample.json');
    fs.writeFileSync(inFile, JSON.stringify(sample(asOf), null, 1));
    execFileSync(process.execPath, [path.join(root, 'render_report.js'), inFile, dir], { env: { ...process.env, DSR_HMAC_KEY: KEY }, stdio: 'pipe' });
    const htmls = fs.readdirSync(dir).filter((f) => f.endsWith('.html'));
    const text = htmls.map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
    const count = text.split(NOTE).length - 1;
    const pass = htmls.length > 0 && (want ? count > 0 : count === 0);
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${asOf}: note ${want ? 'shown' : 'absent'} (found ${count} in ${htmls.join(', ')})`);
    if (!pass) failed++;
});
console.log(failed ? `\n${failed} FAILED` : `\nALL PASS - look at ${outRoot}`);
process.exit(failed ? 1 : 0);
