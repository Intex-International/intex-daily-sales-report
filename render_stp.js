#!/usr/bin/env node
/**
 * STP report - formatter.
 *
 * Reads the JSON data file NetSuite attaches to its daily STP email (schema intex-stp/2) and writes,
 * into the output folder:
 *   STP_Report_YYYY-MM-DD.html            the email body: Company AU and Company NZ, then one card per branch (embedded PNGs)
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
    INTEX_SALES_ON_TRACK: { text: 'Company Sales bonus on track', strong: false },
    INTEX_SALES_GP_ON_TRACK: { text: 'Company Sales and GP bonus on track', strong: false },
    INTEX_ACHIEVED: { text: 'Company Sales bonus achieved', strong: true }
};
// Labels on the Company AU / Company NZ cards, from the same status codes as a branch.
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
    ['AU', 'NZ'].forEach((c) => { if ((data.intex[c].status || null) !== statusOf(data.intex[c])) warnings.push(`Company ${c} status does not match its percentages; check the NetSuite script.`); });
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
    s += `<line x1="${left}" x2="${W - right}" y1="${y(0).toFixed(1)}" y2="${y(0).toFixed(1)}" stroke="${C.rule}" stroke-width="1"/>`;
    const slot = pw / bars.length, bw = Math.min(70, slot * 0.42);
    bars.forEach((b, i) => {
        const v = (b.pct || 0) * 100, tv = b.target * 100;
        const cx = left + slot * (i + 0.5), colour = v >= tv ? GOOD : BAD;
        s += `<rect x="${(cx - bw / 2).toFixed(1)}" y="${y(v).toFixed(1)}" width="${bw.toFixed(1)}" height="${(y(0) - y(v)).toFixed(1)}" fill="${colour}"/>`;
        s += `<line x1="${(cx - bw / 2 - 14).toFixed(1)}" x2="${(cx + bw / 2 + 14).toFixed(1)}" y1="${y(tv).toFixed(1)}" y2="${y(tv).toFixed(1)}" stroke="${C.ink}" stroke-width="2" stroke-dasharray="5 4"/>`;
        // One rule for every bar: the value goes inside the bar whenever the text fits (height and width),
        // otherwise just above the bar. Either way it never sits on the dashed target line.
        const fsz = W < 400 ? 13 : 15, txt = pctText(b.pct), pad = 4;
        const barH = y(0) - y(v), textW = txt.length * fsz * 0.6;
        const fits = (h) => h >= fsz + 2 * pad;
        const inside = fits(barH) && textW <= bw - 2 * pad;
        let ly;
        if (inside) {
            ly = y(v) + pad + fsz - 2;
            // Target line through the label: move the label just below the line if the bar still has room there.
            if (y(tv) > y(v) - 2 && y(tv) < ly + 3 && y(0) - y(tv) >= fsz + 3 * pad) ly = y(tv) + 2 * pad + fsz - 1;
        } else {
            ly = y(v) - 6;
            // Target line through the label above the bar: lift the label above the line.
            if (y(tv) > ly - fsz && y(tv) < ly + 4) ly = y(tv) - 6;
        }
        s += `<text x="${cx.toFixed(1)}" y="${ly.toFixed(1)}" font-size="${fsz}" font-weight="bold" fill="${inside ? '#FFFFFF' : C.ink}" text-anchor="middle">${esc(txt)}</text>`;
        s += `<text x="${cx.toFixed(1)}" y="${H - 10}" font-size="12" fill="${C.muted}" text-anchor="middle">${esc(b.label)}</text>`;
    });
    return s + '</svg>';
};

const twoBars = (m, x) => [
    { label: 'Sales vs monthly target', pct: x.salesMonthPct, target: m.rules.salesTarget },
    { label: 'GP vs monthly target', pct: x.gpMonthPct, target: m.rules.gpTarget }
];
// Company AU and NZ share one scale; all branches share another.
const intexMax = (m) => yMaxFor(['AU', 'NZ'].reduce((a, c) => a.concat([m.intex[c].salesMonthPct, m.intex[c].gpMonthPct]), []));
const branchMax = (m) => yMaxFor(m.branches.reduce((a, b) => a.concat([b.salesMonthPct, b.gpMonthPct]), []));
const intexChart = (m, c, W, H) => barChart(twoBars(m, m.intex[c]), W, H, intexMax(m));
const branchChart = (m, b, W, H) => barChart(twoBars(m, b), W, H, branchMax(m));

// ---------- Shared pieces ----------

const pill = (st) => (!st ? '' : `<span style="display:inline-block;padding:3px 10px;border-radius:10px;font-size:12px;font-weight:bold;white-space:nowrap;`
    + `background:${st.strong ? GOOD : GOOD_BG};color:${st.strong ? '#FFFFFF' : GOOD}">${esc(st.text)}</span>`);
const branchPills = (b, sep) => [pill(BRANCH_STATUS[b.status]), pill(INTEX_STATUS[b.intexStatus])].filter(Boolean).join(sep);

const FOOTNOTE = 'STP bonus for the month = your golden number &times; bonus % on the last day of the month';
const LEGEND = 'Bars show % of the monthly target. Dashed line = target: sales 100%, GP 90%.';
const sourceLine = (m) => {
    const wd = (c) => (m.workingDays[c] ? `${c} ${m.workingDays[c].elapsed} of ${m.workingDays[c].total}` : '');
    return `Month to date, ${displayDate(m.asOf)}. MTD target = monthly target × working days elapsed ÷ working days in the month `
        + `(${[wd('AU'), wd('NZ')].filter(Boolean).join(', ')}). "On track" = against the MTD target; "met" and "achieved" = against the monthly target. `
        + 'Source: NetSuite invoices, credit memos and sales journals, product lines only, ex GST. NT is excluded. '
        + 'Company AU = VIC, NSW, QLD, SA, WA, TAS (AUD); Company NZ = NZ (NZD).';
};

// ---------- Email (table-based, inline styles; charts as PNG data URIs) ----------

const renderEmail = (m, img) => {
    const W = 660;
    const intexCell = (c) => `<td width="50%" valign="top" style="padding:6px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${C.rule};background:#FFFFFF;font-family:${FONT}">
<tr><td style="padding:10px 10px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td style="font-family:${FONT};font-size:16px;font-weight:bold;color:${C.ink};height:24px">Company ${c}</td>
<td align="right" style="font-family:${FONT}">${pill(INTEX_CARD_STATUS[m.intex[c].status]) || '&nbsp;'}</td></tr></table></td></tr>
<tr><td style="padding:4px 4px 6px"><img src="${img['INTEX_' + c]}" width="306" alt="Company ${c}: sales ${esc(pctText(m.intex[c].salesMonthPct))}, GP ${esc(pctText(m.intex[c].gpMonthPct))} of monthly target" style="display:block;width:306px;max-width:100%;height:auto"></td></tr>
</table></td>`;
    const branchRow = (b) => `<tr><td style="padding:6px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${C.rule};background:#FFFFFF;font-family:${FONT}">
<tr><td style="padding:10px 10px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td valign="top" style="font-family:${FONT};font-size:16px;font-weight:bold;color:${C.ink};height:24px">${esc(b.name)} STP</td>
<td align="right" valign="top" style="font-family:${FONT};line-height:26px">${branchPills(b, '<br>') || '&nbsp;'}</td></tr></table></td></tr>
<tr><td style="padding:4px 4px 6px"><img src="${img[b.name]}" width="640" alt="${esc(b.name)}: sales ${esc(pctText(b.salesMonthPct))}, GP ${esc(pctText(b.gpMonthPct))} of monthly target" style="display:block;width:640px;max-width:100%;height:auto"></td></tr>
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
<div class="grid">${['AU', 'NZ'].map((c) => `<div class="card"><div class="bhead"><h2>Company ${c}</h2><div class="pills">${pill(INTEX_CARD_STATUS[m.intex[c].status])}</div></div>${intexChart(m, c, 340, 130)}</div>`).join('')}</div>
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
