#!/usr/bin/env node
/**
 * STP report - formatter.
 *
 * Reads the JSON data file NetSuite attaches to its daily STP email (schema intex-stp/2) and writes,
 * into the output folder:
 *   STP_Report_YYYY-MM-DD.html            the email body: Intex AU and Intex NZ, then one card per branch (embedded PNGs)
 *   STP_Report_YYYY-MM-DD.pdf             the same report as a one-page A4 PDF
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

const C = { ink: '#1B1B19', muted: '#5A5954', rule: '#DAD7CF', navy: '#1F3A5F' };
const GOOD = '#1E6B34', GOOD_BG = '#E2F2E5', BAD = '#B3261E';
const FONT = "'Helvetica Neue', Helvetica, Arial, sans-serif";
const BRANCH_ORDER = ['VIC', 'NSW', 'QLD', 'SA', 'WA', 'TAS', 'NZ'];

// Status wording agreed with the user (Dec 2026). "strong" = solid green label, otherwise pale green.
const BRANCH_STATUS = {
    SALES_ON_TRACK: { text: 'Branch sales on track', strong: false },
    SALES_GP_ON_TRACK: { text: 'Branch sales and GP on track', strong: false },
    SALES_MET: { text: 'Branch sales met', strong: true },
    SALES_GP_MET: { text: 'Branch sales and GP met', strong: true }
};
const INTEX_STATUS = {
    INTEX_SALES_ON_TRACK: { text: 'Intex Sales bonus on track', strong: false },
    INTEX_SALES_GP_ON_TRACK: { text: 'Intex Sales and GP bonus on track', strong: false },
    INTEX_ACHIEVED: { text: 'Intex Sales bonus achieved', strong: true }
};
// Labels on the Intex AU / Intex NZ cards, from the same status codes as a branch.
const INTEX_CARD_STATUS = {
    SALES_ON_TRACK: { text: 'Sales on track', strong: false },
    SALES_GP_ON_TRACK: { text: 'Sales and GP on track', strong: false },
    SALES_MET: { text: 'Sales met', strong: true },
    SALES_GP_MET: { text: 'Sales and GP met', strong: true }
};

const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const parseYmd = (s) => { const [y, mo, d] = s.split('-').map(Number); return new Date(Date.UTC(y, mo - 1, d)); };
const displayDate = (s) => `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`;
const longDate = (s) => { const d = parseYmd(s); return `${DAYS_LONG[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS_LONG[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const pctText = (p) => (p === null || p === undefined ? 'n/a' : `${(p * 100).toFixed(2)}%`);

// ---------- Model from the NetSuite JSON (verified) ----------

const NUM_FIELDS = ['salesMtdPct', 'gpMtdPct', 'salesMonthPct', 'gpMonthPct'];

const buildModel = (data) => {
    if (!data || data.schema !== 'intex-stp/2') throw new Error(`Unexpected schema: ${data && data.schema} (this renderer needs intex-stp/2)`);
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
    req(data.rules && typeof data.rules.salesTarget === 'number' && typeof data.rules.gpTarget === 'number', 'rules missing');
    req(data.intex && data.intex.AU && data.intex.NZ, 'intex AU/NZ missing');
    ['AU', 'NZ'].forEach((c) => NUM_FIELDS.forEach((f) => req(data.intex[c][f] === null || typeof data.intex[c][f] === 'number', `intex ${c} ${f} missing`)));
    req(Array.isArray(data.branches), 'branches missing');
    const byName = {};
    data.branches.forEach((b) => { byName[b.name] = b; });
    BRANCH_ORDER.forEach((n) => {
        req(byName[n], `branch ${n} missing`);
        NUM_FIELDS.forEach((f) => req(byName[n][f] === null || typeof byName[n][f] === 'number', `branch ${n} ${f} missing`));
    });

    // Consistency check only (never changes what is shown): statuses must follow the stated rules.
    const warnings = Array.isArray(data.warnings) ? data.warnings.slice() : [];
    const st = data.rules.salesTarget, gt = data.rules.gpTarget;
    const ge = (v, t) => v !== null && v >= t;
    const statusOf = (m) => (ge(m.salesMonthPct, st) ? (ge(m.gpMonthPct, gt) ? 'SALES_GP_MET' : 'SALES_MET')
        : ge(m.salesMtdPct, st) ? (ge(m.gpMtdPct, gt) ? 'SALES_GP_ON_TRACK' : 'SALES_ON_TRACK') : null);
    ['AU', 'NZ'].forEach((c) => { if ((data.intex[c].status || null) !== statusOf(data.intex[c])) warnings.push(`Intex ${c} status does not match its percentages; check the NetSuite script.`); });
    BRANCH_ORDER.forEach((n) => {
        const b = byName[n], ix = data.intex[b.country];
        const s = statusOf(b);
        const i = !s ? null : (ge(ix.salesMonthPct, st) && ge(ix.gpMonthPct, gt) && ge(b.salesMonthPct, st) && ge(b.gpMonthPct, gt)) ? 'INTEX_ACHIEVED'
            : (ge(ix.salesMtdPct, st) && ge(ix.gpMtdPct, gt)) ? 'INTEX_SALES_GP_ON_TRACK' : ge(ix.salesMtdPct, st) ? 'INTEX_SALES_ON_TRACK' : null;
        if ((b.status || null) !== s || (b.intexStatus || null) !== i) warnings.push(`${n} status does not match its percentages; check the NetSuite script.`);
    });
    return {
        asOf: data.asOf, rules: data.rules, workingDays: data.workingDays || {},
        intex: data.intex, branches: BRANCH_ORDER.map((n) => byName[n]), warnings
    };
};

// ---------- Charts (SVG; turned into PNG for the email) ----------

// Intex logo as a faint diagonal watermark behind every chart (drawn first, so bars and lines sit on top).
const LOGO_URI = 'data:image/png;base64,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';
const LOGO_RATIO = 174 / 600, WM_OPACITY = 0.07, WM_ANGLE = -25;
const watermark = (w, h) => {
    const lw = Math.min(w * 0.5, h * 1.3), lh = lw * LOGO_RATIO;
    return `<image href="${LOGO_URI}" x="${((w - lw) / 2).toFixed(1)}" y="${((h - lh) / 2).toFixed(1)}" width="${lw.toFixed(1)}" height="${lh.toFixed(1)}" opacity="${WM_OPACITY}" transform="rotate(${WM_ANGLE} ${w / 2} ${h / 2})" preserveAspectRatio="xMidYMid meet" style="image-rendering:pixelated"/>`;
};

// Top of the chart: at least 120%, else the highest bar + ~12%, in 10% steps.
const yMaxFor = (vals) => Math.max(120, Math.ceil((Math.max.apply(null, vals.map((v) => v || 0)) * 100 + 12) / 10) * 10);

// bars: [{ label, pct (ratio), target (ratio) }]. No % scale and no target text: the value is on the bar
// and the dashed line marks the target.
const barChart = (bars, W, H, max) => {
    const top = 14, bottom = 30, left = 14, right = 14;
    const ph = H - top - bottom, pw = W - left - right;
    const y = (v) => top + ph * (1 - Math.min(Math.max(v, 0), max) / max);
    let s = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Helvetica, Arial, sans-serif">`;
    s += `<rect width="${W}" height="${H}" fill="#FFFFFF"/>`;
    s += watermark(W, H);
    s += `<line x1="${left}" x2="${W - right}" y1="${y(0).toFixed(1)}" y2="${y(0).toFixed(1)}" stroke="${C.rule}" stroke-width="1"/>`;
    const slot = pw / bars.length, bw = Math.min(70, slot * 0.42);
    bars.forEach((b, i) => {
        const v = (b.pct || 0) * 100, tv = b.target * 100;
        const cx = left + slot * (i + 0.5), colour = v >= tv ? GOOD : BAD;
        s += `<rect x="${(cx - bw / 2).toFixed(1)}" y="${y(v).toFixed(1)}" width="${bw.toFixed(1)}" height="${(y(0) - y(v)).toFixed(1)}" fill="${colour}"/>`;
        s += `<line x1="${(cx - bw / 2 - 14).toFixed(1)}" x2="${(cx + bw / 2 + 14).toFixed(1)}" y1="${y(tv).toFixed(1)}" y2="${y(tv).toFixed(1)}" stroke="${C.ink}" stroke-width="2" stroke-dasharray="5 4"/>`;
        const inside = y(0) - y(v) >= 30;
        // Inside the bar the label sits near the top; if the target line would run through it, drop it below the line.
        let ly = inside ? y(v) + 18 : y(v) - 7;
        if (inside && y(tv) > y(v) - 2 && y(tv) < y(v) + 24 && y(0) - y(tv) >= 26) ly = y(tv) + 18;
        s += `<text x="${cx.toFixed(1)}" y="${ly.toFixed(1)}" font-size="${W < 400 ? 13 : 15}" font-weight="bold" fill="${inside ? '#FFFFFF' : C.ink}" text-anchor="middle">${esc(pctText(b.pct))}</text>`;
        s += `<text x="${cx.toFixed(1)}" y="${H - 10}" font-size="12" fill="${C.muted}" text-anchor="middle">${esc(b.label)}</text>`;
    });
    return s + '</svg>';
};

const twoBars = (m, x) => [
    { label: 'Sales vs MTD budget', pct: x.salesMtdPct, target: m.rules.salesTarget },
    { label: 'GP vs MTD budget', pct: x.gpMtdPct, target: m.rules.gpTarget }
];
// Intex AU and NZ share one scale; all branches share another.
const intexMax = (m) => yMaxFor(['AU', 'NZ'].reduce((a, c) => a.concat([m.intex[c].salesMtdPct, m.intex[c].gpMtdPct]), []));
const branchMax = (m) => yMaxFor(m.branches.reduce((a, b) => a.concat([b.salesMtdPct, b.gpMtdPct]), []));
const intexChart = (m, c, W, H) => barChart(twoBars(m, m.intex[c]), W, H, intexMax(m));
const branchChart = (m, b, W, H) => barChart(twoBars(m, b), W, H, branchMax(m));

// ---------- Shared pieces ----------

const pill = (st) => (!st ? '' : `<span style="display:inline-block;padding:3px 10px;border-radius:10px;font-size:12px;font-weight:bold;white-space:nowrap;`
    + `background:${st.strong ? GOOD : GOOD_BG};color:${st.strong ? '#FFFFFF' : GOOD}">${esc(st.text)}</span>`);
const branchPills = (b, sep) => [pill(BRANCH_STATUS[b.status]), pill(INTEX_STATUS[b.intexStatus])].filter(Boolean).join(sep);

const FOOTNOTE = 'STP bonus for the month = your golden number &times; bonus % on the last day of the month';
const LEGEND = 'Bars show % of the month-to-date budget. Dashed line = target: sales 100%, GP 90%.';
const sourceLine = (m) => {
    const wd = (c) => (m.workingDays[c] ? `${c} ${m.workingDays[c].elapsed} of ${m.workingDays[c].total}` : '');
    return `Month to date, ${displayDate(m.asOf)}. MTD budget = monthly budget × working days elapsed ÷ working days in the month `
        + `(${[wd('AU'), wd('NZ')].filter(Boolean).join(', ')}). "On track" = against the MTD budget; "met" and "achieved" = against the full month. `
        + 'Source: NetSuite invoices, credit memos and sales journals, product lines only, ex GST. NT is excluded. '
        + 'Intex AU = VIC, NSW, QLD, SA, WA, TAS (AUD); Intex NZ = NZ (NZD).';
};

// ---------- Email (table-based, inline styles; charts as PNG data URIs) ----------

const renderEmail = (m, img) => {
    const W = 660;
    const intexCell = (c) => `<td width="50%" valign="top" style="padding:6px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${C.rule};background:#FFFFFF;font-family:${FONT}">
<tr><td style="padding:10px 10px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td style="font-family:${FONT};font-size:16px;font-weight:bold;color:${C.ink};height:24px">Intex ${c}</td>
<td align="right" style="font-family:${FONT}">${pill(INTEX_CARD_STATUS[m.intex[c].status]) || '&nbsp;'}</td></tr></table></td></tr>
<tr><td style="padding:4px 4px 6px"><img src="${img['INTEX_' + c]}" width="306" alt="Intex ${c}: sales ${esc(pctText(m.intex[c].salesMtdPct))}, GP ${esc(pctText(m.intex[c].gpMtdPct))} of MTD budget" style="display:block;width:306px;max-width:100%;height:auto"></td></tr>
</table></td>`;
    const branchRow = (b) => `<tr><td style="padding:6px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${C.rule};background:#FFFFFF;font-family:${FONT}">
<tr><td style="padding:10px 10px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td valign="top" style="font-family:${FONT};font-size:16px;font-weight:bold;color:${C.ink};height:24px">${esc(b.name)} STP</td>
<td align="right" valign="top" style="font-family:${FONT};line-height:26px">${branchPills(b, '<br>') || '&nbsp;'}</td></tr></table></td></tr>
<tr><td style="padding:4px 4px 6px"><img src="${img[b.name]}" width="640" alt="${esc(b.name)}: sales ${esc(pctText(b.salesMtdPct))}, GP ${esc(pctText(b.gpMtdPct))} of MTD budget" style="display:block;width:640px;max-width:100%;height:auto"></td></tr>
</table></td></tr>`;
    return `<div style="background:#FFFFFF;padding:12px 0">
<table role="presentation" width="${W}" cellpadding="0" cellspacing="0" align="center" style="font-family:${FONT};color:${C.ink}">
<tr><td style="border-bottom:2px solid ${C.ink};padding-bottom:10px">
<div style="font-size:12px;font-weight:bold;letter-spacing:0.08em;color:${C.navy}">STP REPORT &middot; MONTH TO DATE</div>
<div style="font-family:Georgia,serif;font-size:24px;font-weight:bold">${esc(longDate(m.asOf))}</div>
<div style="font-size:12px;color:${C.muted};padding-top:4px">${esc(LEGEND)}</div></td></tr>
<tr><td style="padding-top:10px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${intexCell('AU')}${intexCell('NZ')}</tr></table></td></tr>
<tr><td><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${m.branches.map(branchRow).join('')}</table></td></tr>
<tr><td style="padding:12px 6px 0;font-family:${FONT};font-size:13px;font-style:italic;color:#6B2A6B">${FOOTNOTE}</td></tr>
<tr><td style="padding:10px 6px 0;font-family:${FONT};font-size:11px;color:${C.muted}">${esc(sourceLine(m))}
${m.warnings.length ? `<br><br><span style="color:${BAD}"><b>Check:</b><br>${m.warnings.map(esc).join('<br>')}</span>` : ''}</td></tr>
</table></div>`;
};

// ---------- PDF (Chromium, one A4 portrait page, vector charts) ----------

const renderPdfHtml = (m) => `<!doctype html><html><head><meta charset="utf-8"><style>
@page { size: A4 portrait; margin: 10mm; }
* { box-sizing: border-box; }
body { margin: 0; font-family: ${FONT}; color: ${C.ink}; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.kick { font-size: 10px; font-weight: bold; letter-spacing: .08em; color: ${C.navy}; }
h1 { margin: 2px 0 0; font-family: Georgia, serif; font-size: 20px; }
.legend { font-size: 9.5px; color: ${C.muted}; margin-top: 3px; }
.head { border-bottom: 2px solid ${C.ink}; padding-bottom: 6px; margin-bottom: 8px; }
.grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 6px; margin-top: 6px; }
.card { border: 1px solid ${C.rule}; padding: 6px 8px; break-inside: avoid; }
.bhead { display: flex; justify-content: space-between; align-items: flex-start; min-height: 22px; gap: 6px; }
.bhead h2 { margin: 2px 0 0; font-size: 13px; white-space: nowrap; }
.pills { text-align: right; line-height: 20px; }
.pills span { font-size: 10px !important; padding: 2px 8px !important; }
.card svg { width: 100%; height: auto; display: block; }
.notes { padding: 8px 6px; display: flex; flex-direction: column; justify-content: center; }
.foot { font-size: 11px; font-style: italic; color: #6B2A6B; }
.src { margin-top: 6px; font-size: 8.5px; color: ${C.muted}; }
.warn { color: ${BAD}; }
</style></head><body>
<div class="head"><div class="kick">STP REPORT &middot; MONTH TO DATE</div><h1>${esc(longDate(m.asOf))}</h1><div class="legend">${esc(LEGEND)}</div></div>
<div class="grid">${['AU', 'NZ'].map((c) => `<div class="card"><div class="bhead"><h2>Intex ${c}</h2><div class="pills">${pill(INTEX_CARD_STATUS[m.intex[c].status])}</div></div>${intexChart(m, c, 340, 130)}</div>`).join('')}</div>
<div class="grid">${m.branches.map((b) => `<div class="card"><div class="bhead"><h2>${esc(b.name)} STP</h2><div class="pills">${branchPills(b, '<br>')}</div></div>${branchChart(m, b, 340, 118)}</div>`).join('')}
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
        const img = {};
        for (const c of ['AU', 'NZ']) img['INTEX_' + c] = await svgToPng(page, intexChart(m, c, 320, 220), 320, 220);
        for (const b of m.branches) img[b.name] = await svgToPng(page, branchChart(m, b, 640, 210), 640, 210);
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
