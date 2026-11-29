#!/usr/bin/env node
/**
 * STP report - formatter.
 *
 * Reads the JSON data file NetSuite attaches to its daily STP email (schema intex-stp/1) and writes,
 * into the output folder:
 *   STP_Report_YYYY-MM-DD.html            the email body: Intex chart, one chart per branch (embedded PNGs)
 *   STP_Report_YYYY-MM-DD.pdf             the same report as an A4 PDF
 *   STP_Report_YYYY-MM-DD.manifest.json   what was produced; written LAST
 *
 * Usage:  STP_HMAC_KEY=<key> node render_stp.js <data.json> <outDir>
 * Needs:  Node 18+, and the "playwright" package with Chromium (charts and PDF).
 * Exit codes: 0 ok; 1 bad input (schema, checksum, signature, missing key); 2 rendering failed (nothing to send).
 *
 * The numbers and statuses come from the JSON as-is; this script only formats them.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const nodeCrypto = require('crypto');

const C = { ink: '#1B1B19', muted: '#5A5954', rule: '#DAD7CF', faint: '#ECEAE4', grid: '#E4E1D9', navy: '#1F3A5F' };
const GOOD = '#1E6B34', GOOD_BG = '#E2F2E5', BAD = '#B3261E';
const FONT = "'Helvetica Neue', Helvetica, Arial, sans-serif";
const STATUS_TEXT = { BRANCH: 'Branch achieved', BRANCH_AND_INTEX: 'Branch and Intex achieved' };
const BRANCH_ORDER = ['VIC', 'NSW', 'QLD', 'SA', 'WA', 'TAS', 'NZ'];

const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const parseYmd = (s) => { const [y, mo, d] = s.split('-').map(Number); return new Date(Date.UTC(y, mo - 1, d)); };
const displayDate = (s) => `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`;
const longDate = (s) => { const d = parseYmd(s); return `${DAYS_LONG[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS_LONG[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const pctText = (p) => (p === null || p === undefined ? 'n/a' : `${(p * 100).toFixed(2)}%`);

// ---------- Model from the NetSuite JSON (verified) ----------

const buildModel = (data) => {
    if (!data || data.schema !== 'intex-stp/1') throw new Error(`Unexpected schema: ${data && data.schema}`);
    const { checksum, ...payload } = data;
    if (!checksum) throw new Error('Data file has no checksum; refusing to format unverified figures.');
    const actual = nodeCrypto.createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
    if (actual !== String(checksum).toLowerCase()) throw new Error('Data checksum mismatch: the figures differ from what NetSuite sent.');
    const key = (process.env.STP_HMAC_KEY || '').trim();
    if (!key) throw new Error('No signing key provided (STP_HMAC_KEY); refusing to format unverified figures.');
    const { signature, ...signed } = payload;
    if (!signature) throw new Error('Data file is not signed; refusing to format figures that may not come from NetSuite.');
    const expected = nodeCrypto.createHmac('sha256', Buffer.from(key, 'utf8')).update(JSON.stringify(signed), 'utf8').digest();
    const given = Buffer.from(String(signature).toLowerCase(), 'hex');
    if (given.length !== expected.length || !nodeCrypto.timingSafeEqual(given, expected)) {
        throw new Error('Data signature invalid: this file was not produced by NetSuite with the current key.');
    }
    const req = (cond, msg) => { if (!cond) throw new Error(msg); };
    req(/^\d{4}-\d{2}-\d{2}$/.test(data.asOf), 'asOf missing or malformed');
    req(data.intex && typeof data.intex.salesPct === 'number' && typeof data.intex.gpPct === 'number', 'intex percentages missing');
    req(Array.isArray(data.branches), 'branches missing');
    const byName = {};
    data.branches.forEach((b) => { byName[b.name] = b; });
    BRANCH_ORDER.forEach((n) => req(byName[n], `branch ${n} missing`));
    const warnings = Array.isArray(data.warnings) ? data.warnings.slice() : [];
    // Consistency check only (never changes what is shown): statuses must follow the stated rules.
    const gate = data.rules && data.rules.gpGate, tgt = data.rules && data.rules.salesTarget;
    if (typeof gate === 'number' && typeof tgt === 'number') {
        const gateMet = data.intex.gpPct >= gate, intexMet = data.intex.salesPct >= tgt;
        if (gateMet !== !!data.intex.gpGateMet || intexMet !== !!data.intex.salesMet) warnings.push('Intex test results do not match the percentages; check the NetSuite script.');
        BRANCH_ORDER.forEach((n) => {
            const b = byName[n];
            const want = gateMet && b.salesPct !== null && b.salesPct >= tgt ? (intexMet ? 'BRANCH_AND_INTEX' : 'BRANCH') : null;
            if ((b.status || null) !== want) warnings.push(`${n} status does not match its percentage; check the NetSuite script.`);
        });
    }
    return { asOf: data.asOf, intex: data.intex, rules: data.rules || {}, branches: BRANCH_ORDER.map((n) => byName[n]), warnings };
};

// ---------- Charts (SVG; turned into PNG for the email) ----------

// Top of the chart: at least 120% (room above the 100% line), else the highest bar + ~12%, in 10% steps.
const yMaxFor = (vals) => Math.max(120, Math.ceil((Math.max.apply(null, vals) * 100 + 12) / 10) * 10);

// bars: [{ label, pct (ratio), target (ratio), targetLabel }]
const barChart = (bars, W, H, fixedMax) => {
    const top = 22, bottom = 34, left = 14, right = 14;
    const max = fixedMax || yMaxFor(bars.map((b) => b.pct || 0));
    const ph = H - top - bottom, pw = W - left - right;
    const y = (v) => top + ph * (1 - Math.min(Math.max(v, 0), max) / max);
    let s = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Helvetica, Arial, sans-serif">`;
    s += `<rect width="${W}" height="${H}" fill="#FFFFFF"/>`;
    // No % scale on the left: the value is on the bar and the target is labelled on its line. Baseline only.
    s += `<line x1="${left}" x2="${W - right}" y1="${y(0).toFixed(1)}" y2="${y(0).toFixed(1)}" stroke="${C.rule}" stroke-width="1"/>`;
    const slot = pw / bars.length, bw = Math.min(70, slot * 0.42);
    bars.forEach((b, i) => {
        const v = (b.pct || 0) * 100, tv = b.target * 100;
        const cx = left + slot * (i + 0.5), colour = v >= tv ? GOOD : BAD;
        s += `<rect x="${(cx - bw / 2).toFixed(1)}" y="${y(v).toFixed(1)}" width="${bw.toFixed(1)}" height="${(y(0) - y(v)).toFixed(1)}" fill="${colour}"/>`;
        s += `<line x1="${(cx - bw / 2 - 14).toFixed(1)}" x2="${(cx + bw / 2 + 14).toFixed(1)}" y1="${y(tv).toFixed(1)}" y2="${y(tv).toFixed(1)}" stroke="${C.ink}" stroke-width="2" stroke-dasharray="5 4"/>`;
        s += `<text x="${(cx + bw / 2 + 16).toFixed(1)}" y="${(y(tv) + 4).toFixed(1)}" font-size="10" fill="${C.ink}">${esc(b.targetLabel)}</text>`;
        const inside = y(0) - y(v) >= 30;
        // Inside the bar the label sits near the top; if the target line would run through it, drop it below the line.
        let ly = inside ? y(v) + 18 : y(v) - 7;
        if (inside && y(tv) > y(v) - 2 && y(tv) < y(v) + 24 && y(0) - y(tv) >= 26) ly = y(tv) + 18;
        s += `<text x="${cx.toFixed(1)}" y="${ly.toFixed(1)}" font-size="${W < 400 ? 13 : 15}" font-weight="bold" fill="${inside ? '#FFFFFF' : C.ink}" text-anchor="middle">${esc(pctText(b.pct))}</text>`;
        s += `<text x="${cx.toFixed(1)}" y="${H - 12}" font-size="12" fill="${C.muted}" text-anchor="middle">${esc(b.label)}</text>`;
    });
    return s + '</svg>';
};

const intexChart = (m, H) => barChart([
    { label: 'Intex sales', pct: m.intex.salesPct, target: m.rules.salesTarget || 1, targetLabel: 'target 100%' },
    { label: 'Intex GP', pct: m.intex.gpPct, target: m.rules.gpGate || 0.9, targetLabel: 'gate 90%' }
], 640, H || 280);
// All branch charts share one scale so bars can be compared at a glance.
const branchChart = (m, b, H) => barChart([
    { label: 'Sales vs monthly target', pct: b.salesPct, target: m.rules.salesTarget || 1, targetLabel: '100%' }
], 340, H || 230, yMaxFor(m.branches.map((x) => x.salesPct || 0)));

// ---------- Shared pieces ----------

const statusPill = (status) => {
    if (!status) return '';
    const strong = status === 'BRANCH_AND_INTEX';
    return `<span style="display:inline-block;padding:3px 10px;border-radius:10px;font-size:12px;font-weight:bold;white-space:nowrap;`
        + `background:${strong ? GOOD : GOOD_BG};color:${strong ? '#FFFFFF' : GOOD}">${esc(STATUS_TEXT[status] || '')}</span>`;
};
const intexPills = (m) => [
    m.intex.gpGateMet ? statusPill('BRANCH').replace(STATUS_TEXT.BRANCH, 'GP gate achieved') : '',
    m.intex.salesMet ? statusPill('BRANCH').replace(STATUS_TEXT.BRANCH, 'Intex sales achieved') : ''
].filter(Boolean).join('&nbsp;&nbsp;');

const FOOTNOTE = 'STP bonus for the month = your golden number &times; bonus % on the last day of the month';
const sourceLine = (m) => `Month to date, ${displayDate(m.asOf)}: % of the full monthly target. Source: NetSuite invoices, credit memos and sales journals, product lines only, ex GST. `
    + 'NT is excluded. Intex = all seven branches (AUD and NZD added together).';

// ---------- Email (table-based, inline styles; charts as PNG data URIs) ----------

const renderEmail = (m, img) => {
    const W = 660;
    const cell = (b) => `<td width="50%" valign="top" style="padding:6px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${C.rule};background:#FFFFFF;font-family:${FONT}">
<tr><td style="padding:10px 10px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td style="font-family:${FONT};font-size:15px;font-weight:bold;color:${C.ink};height:24px">${esc(b.name)} STP</td>
<td align="right" style="font-family:${FONT}">${statusPill(b.status) || '&nbsp;'}</td></tr></table></td></tr>
<tr><td style="padding:4px 4px 6px"><img src="${img[b.name]}" width="306" alt="${esc(b.name)} sales ${esc(pctText(b.salesPct))} of monthly target" style="display:block;width:306px;max-width:100%;height:auto"></td></tr>
</table></td>`;
    const rows = [];
    for (let i = 0; i < m.branches.length; i += 2) {
        const chunk = m.branches.slice(i, i + 2);
        rows.push(`<tr>${chunk.map(cell).join('')}${'<td width="50%"></td>'.repeat(2 - chunk.length)}</tr>`);
    }
    return `<div style="background:#FFFFFF;padding:12px 0">
<table role="presentation" width="${W}" cellpadding="0" cellspacing="0" align="center" style="font-family:${FONT};color:${C.ink}">
<tr><td style="border-bottom:2px solid ${C.ink};padding-bottom:10px">
<div style="font-size:12px;font-weight:bold;letter-spacing:0.08em;color:${C.navy}">STP REPORT &middot; MONTH TO DATE</div>
<div style="font-family:Georgia,serif;font-size:24px;font-weight:bold">${esc(longDate(m.asOf))}</div></td></tr>
<tr><td style="padding:16px 6px 0">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${C.rule};background:#FFFFFF">
<tr><td style="padding:10px 12px 0;font-family:${FONT};font-size:16px;font-weight:bold">Intex STP</td></tr>
<tr><td style="padding:4px 6px 0"><img src="${img.INTEX}" width="620" alt="Intex sales ${esc(pctText(m.intex.salesPct))} of target; Intex GP ${esc(pctText(m.intex.gpPct))} of budget" style="display:block;width:620px;max-width:100%;height:auto"></td></tr>
<tr><td style="padding:4px 12px 12px;font-family:${FONT}">${intexPills(m) || '&nbsp;'}</td></tr>
</table></td></tr>
<tr><td style="padding-top:6px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows.join('')}</table></td></tr>
<tr><td style="padding:12px 6px 0;font-family:${FONT};font-size:13px;font-style:italic;color:#6B2A6B">${FOOTNOTE}</td></tr>
<tr><td style="padding:10px 6px 0;font-family:${FONT};font-size:11px;color:${C.muted}">${esc(sourceLine(m))}
${m.warnings.length ? `<br><br><span style="color:${BAD}"><b>Check:</b><br>${m.warnings.map(esc).join('<br>')}</span>` : ''}</td></tr>
</table></div>`;
};

// ---------- PDF (Chromium, A4 portrait, vector charts) ----------

const renderPdfHtml = (m) => `<!doctype html><html><head><meta charset="utf-8"><style>
@page { size: A4 portrait; margin: 12mm; }
* { box-sizing: border-box; }
body { margin: 0; font-family: ${FONT}; color: ${C.ink}; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.kick { font-size: 11px; font-weight: bold; letter-spacing: .08em; color: ${C.navy}; }
h1 { margin: 2px 0 0; font-family: Georgia, serif; font-size: 22px; }
.head { border-bottom: 2px solid ${C.ink}; padding-bottom: 8px; margin-bottom: 12px; }
.card { border: 1px solid ${C.rule}; padding: 8px 10px; break-inside: avoid; }
.card h2 { margin: 0 0 4px; font-size: 14px; }
.card svg { width: 100%; height: auto; display: block; }
.grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-top: 8px; }
.grid svg { width: 72%; margin: 0 auto; }
.intex svg { width: 64%; margin: 0 auto; }
.pillrow { min-height: 22px; }
.bhead { display: flex; justify-content: space-between; align-items: center; min-height: 24px; margin-bottom: 4px; }
.bhead h2 { margin: 0; }
.foot { margin-top: 10px; font-size: 12px; font-style: italic; color: #6B2A6B; }
.src { margin-top: 6px; font-size: 9.5px; color: ${C.muted}; }
.warn { color: ${BAD}; }
.notes { padding: 8px 6px; display: flex; flex-direction: column; justify-content: center; }
</style></head><body>
<div class="head"><div class="kick">STP REPORT &middot; MONTH TO DATE</div><h1>${esc(longDate(m.asOf))}</h1></div>
<div class="card intex"><h2>Intex STP</h2>${intexChart(m, 230)}<div class="pillrow">${intexPills(m)}</div></div>
<div class="grid">${m.branches.map((b) => `<div class="card"><div class="bhead"><h2>${esc(b.name)} STP</h2>${statusPill(b.status)}</div>${branchChart(m, b, 165)}</div>`).join('')}
<div class="notes"><div class="foot">${FOOTNOTE}</div>
<div class="src">${esc(sourceLine(m))}${m.warnings.length ? `<div class="warn"><b>Check:</b><br>${m.warnings.map(esc).join('<br>')}</div>` : ''}</div></div></div>
</body></html>`;

// ---------- Chromium ----------

const launchChromium = async () => {
    const { chromium } = require('playwright');
    try { return await chromium.launch(); } catch (first) {
        const roots = [process.env.PLAYWRIGHT_BROWSERS_PATH, '/opt/pw-browsers', path.join(require('os').homedir(), '.cache', 'ms-playwright')].filter(Boolean);
        const found = [];
        for (const root of roots) {
            let dirs = [];
            try { dirs = fs.readdirSync(root); } catch (e) { continue; }
            for (const d of dirs.filter((x) => /^chromium/.test(x)).sort().reverse()) {
                for (const rel of ['chrome-linux/headless_shell', 'chrome-linux/chrome', 'chrome-linux64/chrome', 'chrome-headless-shell-linux64/chrome-headless-shell']) {
                    const exe = path.join(root, d, rel);
                    if (fs.existsSync(exe)) found.push(exe);
                }
            }
        }
        for (const exe of found) {
            try { return await chromium.launch({ executablePath: exe }); } catch (e) { /* try the next one */ }
        }
        throw new Error(`${first.message.split('\n')[0]} (also tried: ${found.join(', ') || 'no Chromium found'})`);
    }
};

const svgToPng = async (page, svg, w, h) => {
    await page.setViewportSize({ width: w, height: h });
    await page.setContent(`<!doctype html><html><body style="margin:0;background:#FFFFFF"><div id="c" style="width:${w}px;height:${h}px">${svg}</div></body></html>`, { waitUntil: 'load' });
    const png = await page.locator('#c').screenshot({ type: 'png' });
    return `data:image/png;base64,${png.toString('base64')}`;
};

// ---------- Main ----------

const main = async () => {
    const [inFile, outDir] = process.argv.slice(2);
    if (!inFile || !outDir) { console.error('Usage: STP_HMAC_KEY=<key> node render_stp.js <data.json> <outDir>'); process.exit(1); }
    let m;
    try { m = buildModel(JSON.parse(fs.readFileSync(inFile, 'utf8'))); } catch (e) { console.error('Bad input: ' + e.message); process.exit(1); }
    fs.mkdirSync(outDir, { recursive: true });
    const base = `STP_Report_${m.asOf}`;
    const htmlFile = `${base}.html`, pdfFile = `${base}.pdf`, manFile = `${base}.manifest.json`;
    let browser;
    try {
        browser = await launchChromium();
        const page = await browser.newPage({ deviceScaleFactor: 2 });
        const img = { INTEX: await svgToPng(page, intexChart(m), 640, 280) };
        for (const b of m.branches) img[b.name] = await svgToPng(page, branchChart(m, b), 340, 230);
        fs.writeFileSync(path.join(outDir, htmlFile), `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${renderEmail(m, img)}</body></html>`);
        await page.setContent(renderPdfHtml(m), { waitUntil: 'load' });
        await page.pdf({ path: path.join(outDir, pdfFile), format: 'A4', printBackground: true, preferCSSPageSize: true });
    } catch (e) {
        console.error('Rendering failed: ' + e.message);
        process.exit(2);
    } finally { if (browser) await browser.close(); }
    const manifest = {
        schema: 'intex-stp-output/1', asOf: m.asOf, status: 'ok',
        subject: `STP REPORT - ${displayDate(m.asOf)}`,
        htmlFile, pdfFile, warnings: m.warnings, generatedAt: new Date().toISOString()
    };
    fs.writeFileSync(path.join(outDir, manFile), JSON.stringify(manifest, null, 1));
    console.log(JSON.stringify(manifest));
    process.exit(0);
};

if (require.main === module) main();
module.exports = { buildModel, renderEmail, renderPdfHtml, barChart };
