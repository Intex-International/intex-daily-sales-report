/**
 * Intex - Daily Sales & GP by Territory (AU + NZ)
 *
 * Scheduled script. Builds the "Daily Sales & GP's x Territory - Group 1" report
 * from NetSuite invoices/credit memos plus budgets held in the custom record
 * customrecord_intex_terr_budget, and emails it as HTML.
 *
 * Rules (validated against the circulated report for 24 Sep 2026):
 *  - Invoices + credit memos, posting only, dated 1st of month to report date.
 *  - Product lines only: inventory items, assemblies, kits. Freight, surcharges,
 *    other charges and service lines are excluded. Amounts ex GST.
 *  - GP = NetSuite estimated gross profit on those lines.
 *  - Rows built from the Territory custom segment (cseg_f5_territory) via TERRITORY_MAP.
 *  - Budgeted MTD = monthly budget x (working days elapsed / working days in month).
 *  - From report date 1 Jan 2027 (decided 10 Dec 2026): Indent sales (item code starts "ID") and International
 *    sales (territory "International", or currency not AUD/NZD) are excluded from actuals and the pace chart.
 *    Journals: International rule only (no item). Budgets unchanged. Same rule as the STP report.
 *
 * @NApiVersion 2.1
 * @NScriptType ScheduledScript
 * @NModuleScope SameAccount
 */
define(['N/query', 'N/email', 'N/runtime', 'N/log', 'N/render', 'N/file', 'N/encode', 'N/crypto'],
    (query, email, runtime, log, render, file, encode, crypto) => {

    // ---------- Configuration ----------

    const COUNTRIES = [
        { code: 'AU', subsidiaryId: 3, title: "Australian Daily Sales & GP's x Territory - Group 1", totalLabel: 'AU Total' },
        { code: 'NZ', subsidiaryId: 7, title: "New Zealand Daily Sales & GP's x Territory - Group 1", totalLabel: 'NZ Total' }
    ];

    // Report rows, in display order.
    const ROWS = {
        AU: ['VIC', 'VIC COM 1', 'VIC COM 2', 'NSW', 'NSW COM', 'QLD', 'QLD COM', 'SA/NT', 'WA', 'TAS', 'OTHER'],
        NZ: ['DISTRIBUTION', 'COMMERCIAL', 'OTHER']
    };

    // NetSuite territory name -> report row. Any territory not listed here and not
    // excluded falls into OTHER and is flagged at the bottom of the email.
    const TERRITORY_MAP = {
        AU: {
            'VIC': 'VIC', 'VIC 1': 'VIC', 'VIC 2': 'VIC',
            'VIC COM 1': 'VIC COM 1',
            'VIC COM 2': 'VIC COM 2',
            'NSW': 'NSW', 'NSW North': 'NSW', 'NSW South': 'NSW',
            'NSW COM': 'NSW COM', 'National Tier 1 Projects - NSW': 'NSW COM',
            'QLD': 'QLD',
            'QLD COM': 'QLD COM',
            'STH AUST': 'SA/NT', 'NT': 'SA/NT',
            'WA': 'WA',
            'TAS': 'TAS',
            'Online Sales - AU': 'OTHER', 'Internal Sales': 'OTHER', 'Bunnings': 'OTHER'
        },
        NZ: {
            'North Retail': 'DISTRIBUTION', 'South Retail': 'DISTRIBUTION',
            'Commercial': 'COMMERCIAL',
            'Online Sales - NZ': 'OTHER'
        }
    };

    // Territories left out of the report entirely.
    const EXCLUDED = {
        AU: ['Trade Counter', 'Abnormal Sales', 'AU/NZ'],
        NZ: ['Abnormal Sales', 'AU/NZ']
    };

    // Branch section: sums of report rows. AU OTHER is not part of any branch.
    // NZ is shown in NZD, as in the Phocas report.
    const BRANCHES = [
        { name: 'VIC', country: 'AU', rows: ['VIC', 'VIC COM 1', 'VIC COM 2'] },
        { name: 'NSW', country: 'AU', rows: ['NSW', 'NSW COM'] },
        { name: 'QLD', country: 'AU', rows: ['QLD', 'QLD COM'] },
        { name: 'SA/NT', country: 'AU', rows: ['SA/NT'] },
        { name: 'WA', country: 'AU', rows: ['WA'] },
        { name: 'TAS', country: 'AU', rows: ['TAS'] },
        { name: 'NZ', country: 'NZ', rows: ['DISTRIBUTION', 'COMMERCIAL', 'OTHER'] }
    ];
    const BRANCH_TABLE = {
        title: "Group Daily Sales & GP's x Branch - Group 1",
        totalLabel: 'Group Total',
        rowHeader: 'Branch',
        note: '*AUK/NZ Branch is in NZD'
    };

    const SUM_KEYS = ['salesToday', 'sales', 'salesBudgetMtd', 'salesTarget',
        'gpToday', 'gp', 'gpBudgetMtd', 'gpTarget'];

    // Script parameter IDs as created in the Intex account (labels show the logical names).
    const PARAM_IDS = {
        custscript_itr_author: 'custscript1',
        custscript_itr_recipients: 'custscript2',
        custscript_itr_hol_au: 'custscript3',
        custscript_itr_hol_nz: 'custscript4',
        custscript_itr_today_au: 'custscript5',
        custscript_itr_today_nz: 'custscript6',
        custscript_itr_asof: 'custscript7'
    };

    // ---------- Entry point ----------

    const execute = () => {
        const script = runtime.getCurrentScript();
        const p = (id) => script.getParameter({ name: PARAM_IDS[id] || id });

        const asOf = normaliseAsOf(p('custscript_itr_asof')) || melbourneToday();
        const dow = parseYmd(asOf).getUTCDay();
        if (!p('custscript_itr_asof') && (dow === 0 || dow === 6)) {
            log.audit('Skipped', `${asOf} is a weekend`);
            return;
        }

        const monthStart = asOf.slice(0, 8) + '01';
        const month = asOf.slice(0, 7);

        const calendars = {
            AU: workingDays(asOf, splitList(p('custscript_itr_hol_au')), !!p('custscript_itr_today_au')),
            NZ: workingDays(asOf, splitList(p('custscript_itr_hol_nz')), !!p('custscript_itr_today_nz'))
        };

        const actuals = getActuals(monthStart, asOf);
        const budgets = getBudgets(month);
        const warnings = [];

        const byCountry = {};
        const tables = COUNTRIES.map((c) => {
            byCountry[c.code] = buildRows(c, actuals, budgets, calendars[c.code], warnings);
            return { table: c, rows: byCountry[c.code] };
        });
        tables.push({ table: BRANCH_TABLE, rows: buildBranchRows(byCountry) });

        const tablesHtml = tables.map((t) => renderTable(t.table, t.rows)).join('');
        const html = `<div style="font-family:Arial,sans-serif;font-size:12px">${tablesHtml}`
            + renderFooter(asOf, calendars, warnings) + `</div>`;

        const baseName = `Daily_Sales_GP_by_Territory_${asOf}`;
        const attachments = [];
        try { attachments.push(buildExcel(tables, asOf, baseName)); } catch (e) { log.error('Excel failed', e); warnings.push('Excel attachment failed: ' + e.message); }
        try { attachments.push(buildPdf(tablesHtml, asOf, baseName)); } catch (e) { log.error('PDF failed', e); warnings.push('PDF attachment failed: ' + e.message); }
        try {
            attachments.push(buildJson(asOf, calendars, byCountry, getDailyAU(monthStart, asOf), warnings, baseName));
        } catch (e) { log.error('JSON failed', e); warnings.push('Data (JSON) attachment failed: ' + e.message); }

        // Attachment failures happen after the body is built; show them at the top so they aren't missed.
        const attachmentProblems = warnings.filter((w) => / attachment failed: /.test(w));
        const body = attachmentProblems.length
            ? `<p style="font-family:Arial,sans-serif;font-size:12px;color:#B3261E"><b>Attention:</b> ${attachmentProblems.map(escHtml).join('<br>')}</p>${html}`
            : html;
        const recipients = splitList(p('custscript_itr_recipients'));
        email.send({
            author: Number(p('custscript_itr_author')),
            recipients: recipients,
            subject: `Daily Sales & GP by Territory - ${displayDate(asOf)}`,
            body: body,
            attachments: attachments
        });
        log.audit('Sent', `${asOf} to ${recipients.join(', ')}; warnings: ${warnings.length}`);
    };

    // ---------- Data ----------

    const SALES_ACCOUNT = '40000';   // Sales
    const COGS_ACCOUNT = '45000';    // Cost of Goods Sold

    // Indent / International exclusion (see header). Applies when the report date is on or after EXCLUSION_START.
    //  - Indent = item code starts with "ID" (stock goes from the supplier straight to the customer).
    //  - International = territory "International", or a transaction currency other than AUD / NZD.
    const EXCLUSION_START = '2027-01-01';
    const INDENT_ITEM_PREFIX = 'ID';
    const INTERNATIONAL_TERRITORY = 'International';
    const HOME_CURRENCIES = ['AUD', 'NZD'];
    const exclusionsApply = (asOf) => asOf >= EXCLUSION_START;
    // Extra WHERE conditions. Invoice / credit lines get all three; journals have no item, so no Indent test.
    const exclusionSql = (asOf, territoryExpr, withItem) => (!exclusionsApply(asOf) ? '' : [
        withItem ? `AND tl.item NOT IN (SELECT ix.id FROM item ix WHERE UPPER(ix.itemid) LIKE '${INDENT_ITEM_PREFIX}%')` : '',
        `AND NVL(${territoryExpr}, '-') <> '${INTERNATIONAL_TERRITORY}'`,
        `AND BUILTIN.DF(t.currency) IN (${HOME_CURRENCIES.map((c) => `'${c}'`).join(', ')})`
    ].filter(Boolean).join('\n              '));

    const getActuals = (from, to) => {
        const sql = `
            SELECT tl.subsidiary AS sub,
                   BUILTIN.DF(t.cseg_f5_territory) AS territory,
                   SUM(-tl.netamount) AS sales,
                   SUM(CASE WHEN t.trandate = TO_DATE(?, 'YYYY-MM-DD') THEN -tl.netamount ELSE 0 END) AS sales_today,
                   SUM((CASE WHEN t.type = 'CustCred' THEN -tl.estgrossprofit ELSE tl.estgrossprofit END)) AS gp,
                   SUM(CASE WHEN t.trandate = TO_DATE(?, 'YYYY-MM-DD') THEN (CASE WHEN t.type = 'CustCred' THEN -tl.estgrossprofit ELSE tl.estgrossprofit END) ELSE 0 END) AS gp_today
            FROM transaction t
            JOIN transactionline tl ON tl.transaction = t.id
            WHERE t.type IN ('CustInvc', 'CustCred')
              AND t.posting = 'T'
              AND tl.mainline = 'F'
              AND tl.taxline = 'F'
              AND tl.itemtype IN ('InvtPart', 'Assembly', 'Kit')
              AND NVL(BUILTIN.DF(tl.class), '(none)') NOT IN ('Complimentary Items', 'Miscellaneous')
              AND tl.subsidiary IN (${COUNTRIES.map((c) => c.subsidiaryId).join(',')})
              AND t.trandate BETWEEN TO_DATE(?, 'YYYY-MM-DD') AND TO_DATE(?, 'YYYY-MM-DD')
              ${exclusionSql(to, 'BUILTIN.DF(t.cseg_f5_territory)', true)}
            GROUP BY tl.subsidiary, BUILTIN.DF(t.cseg_f5_territory)`;
        return query.runSuiteQL({ query: sql, params: [to, to, from, to] }).asMappedResults()
            .concat(getJournals(from, to));
    };

    // Journals that post to 40000 Sales count too (finance's rule, 26 Oct 2026). Their 40000 lines are sales; GP is
    // those lines less the same journal's 45000 Cost of Goods Sold lines. Journals with no Sales line (e.g. cost-only
    // adjustments) are left out. Territory comes from the line, else the header.
    const JOURNAL_FROM = `
            FROM transaction t
            JOIN transactionline tl ON tl.transaction = t.id
            JOIN transactionaccountingline tal ON tal.transaction = t.id AND tal.transactionline = tl.id
            JOIN account a ON a.id = tal.account
            WHERE t.type = 'Journal'
              AND t.posting = 'T'
              AND a.acctnumber IN ('${SALES_ACCOUNT}', '${COGS_ACCOUNT}')
              AND NVL(BUILTIN.DF(tl.class), '(none)') NOT IN ('Complimentary Items', 'Miscellaneous')
              AND t.trandate BETWEEN TO_DATE(?, 'YYYY-MM-DD') AND TO_DATE(?, 'YYYY-MM-DD')
              AND t.id IN (SELECT tal2.transaction FROM transactionaccountingline tal2
                           JOIN account a2 ON a2.id = tal2.account WHERE a2.acctnumber = '${SALES_ACCOUNT}')`;
    const JOURNAL_TERRITORY = 'NVL(BUILTIN.DF(tl.cseg_f5_territory), BUILTIN.DF(t.cseg_f5_territory))';

    const getJournals = (from, to) => {
        const sql = `
            SELECT tl.subsidiary AS sub,
                   ${JOURNAL_TERRITORY} AS territory,
                   SUM(CASE WHEN a.acctnumber = '${SALES_ACCOUNT}' THEN NVL(tal.credit, 0) - NVL(tal.debit, 0) ELSE 0 END) AS sales,
                   SUM(CASE WHEN t.trandate = TO_DATE(?, 'YYYY-MM-DD') AND a.acctnumber = '${SALES_ACCOUNT}' THEN NVL(tal.credit, 0) - NVL(tal.debit, 0) ELSE 0 END) AS sales_today,
                   SUM(NVL(tal.credit, 0) - NVL(tal.debit, 0)) AS gp,
                   SUM(CASE WHEN t.trandate = TO_DATE(?, 'YYYY-MM-DD') THEN NVL(tal.credit, 0) - NVL(tal.debit, 0) ELSE 0 END) AS gp_today
            ${JOURNAL_FROM}
              AND tl.subsidiary IN (${COUNTRIES.map((c) => c.subsidiaryId).join(',')})
              ${exclusionSql(to, JOURNAL_TERRITORY, false)}
            GROUP BY tl.subsidiary, ${JOURNAL_TERRITORY}`;
        return query.runSuiteQL({ query: sql, params: [to, to, from, to] }).asMappedResults();
    };

    // Daily AU product sales (report territories only), for the formatting agent's pace chart.
    const getDailyAU = (from, to) => {
        const excl = EXCLUDED.AU.map((x) => `'${x.replace(/'/g, "''")}'`).join(',');
        const sql = `
            SELECT TO_CHAR(t.trandate, 'YYYY-MM-DD') AS d, SUM(-tl.netamount) AS sales, SUM((CASE WHEN t.type = 'CustCred' THEN -tl.estgrossprofit ELSE tl.estgrossprofit END)) AS gp
            FROM transaction t
            JOIN transactionline tl ON tl.transaction = t.id
            WHERE t.type IN ('CustInvc', 'CustCred')
              AND t.posting = 'T'
              AND tl.mainline = 'F'
              AND tl.taxline = 'F'
              AND tl.itemtype IN ('InvtPart', 'Assembly', 'Kit')
              AND NVL(BUILTIN.DF(tl.class), '(none)') NOT IN ('Complimentary Items', 'Miscellaneous')
              AND tl.subsidiary = ${COUNTRIES[0].subsidiaryId}
              AND t.trandate BETWEEN TO_DATE(?, 'YYYY-MM-DD') AND TO_DATE(?, 'YYYY-MM-DD')
              AND NVL(BUILTIN.DF(t.cseg_f5_territory), '(none)') NOT IN (${excl})
              ${exclusionSql(to, 'BUILTIN.DF(t.cseg_f5_territory)', true)}
            GROUP BY TO_CHAR(t.trandate, 'YYYY-MM-DD')
            ORDER BY 1`;
        const byDate = {};
        const add = (r) => {
            const d = byDate[r.d] || (byDate[r.d] = { date: r.d, sales: 0, gp: 0 });
            d.sales += Number(r.sales) || 0; d.gp += Number(r.gp) || 0;
        };
        query.runSuiteQL({ query: sql, params: [from, to] }).asMappedResults().forEach(add);
        const jsql = `
            SELECT TO_CHAR(t.trandate, 'YYYY-MM-DD') AS d,
                   SUM(CASE WHEN a.acctnumber = '${SALES_ACCOUNT}' THEN NVL(tal.credit, 0) - NVL(tal.debit, 0) ELSE 0 END) AS sales,
                   SUM(NVL(tal.credit, 0) - NVL(tal.debit, 0)) AS gp
            ${JOURNAL_FROM}
              AND tl.subsidiary = ${COUNTRIES[0].subsidiaryId}
              AND NVL(${JOURNAL_TERRITORY}, '(none)') NOT IN (${excl})
              ${exclusionSql(to, JOURNAL_TERRITORY, false)}
            GROUP BY TO_CHAR(t.trandate, 'YYYY-MM-DD')`;
        query.runSuiteQL({ query: jsql, params: [from, to] }).asMappedResults().forEach(add);
        return Object.keys(byDate).sort().map((d) => ({ date: d, sales: round2(byDate[d].sales), gp: round2(byDate[d].gp) }));
    };

    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

    // Machine-readable copy of the report for the formatting agent. Schema documented in AGENT_DATA.md.
    // Product groups excluded at finance's request (23 Oct 2026): lines whose Class (Primary Product Group) is
    // Complimentary Items or Miscellaneous.
    // GP: NetSuite stores estimated GP on credit-memo lines with the same sign as on invoices, so it is negated
    // for credit memos (like sales) to reduce GP. Fixed 23 Oct 2026 after finance's reconciliation.
    const SIGNING_SECRET_ID = 'custsecret_dsr_hmac';
    const escHtml = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const buildJson = (asOf, calendars, byCountry, dailyAU, warnings, baseName) => {
        const clean = (r) => {
            const o = { name: r.name };
            SUM_KEYS.forEach((k) => { o[k] = round2(r[k]); });
            return o;
        };
        const sum = (rows, name) => {
            const t = { name };
            SUM_KEYS.forEach((k) => { t[k] = round2(rows.reduce((a, r) => a + r[k], 0)); });
            return t;
        };
        const au = byCountry.AU, nz = byCountry.NZ;
        const auBranches = BRANCHES.filter((b) => b.country === 'AU')
            .map((b) => sum(au.filter((r) => b.rows.includes(r.name)), b.name));
        const data = {
            schema: 'intex-daily-sales/1',
            asOf,
            generatedAt: new Date().toISOString(),
            workingDays: { AU: calendars.AU, NZ: calendars.NZ }, // { total, elapsed, dates: [working-day dates in the month] }
            countries: {
                AU: { currency: 'AUD', rows: au.map(clean), total: sum(au, 'AU Total') },
                NZ: { currency: 'NZD', rows: nz.map(clean), total: sum(nz, 'NZ Total') }
            },
            branches: { currency: 'AUD', note: 'AU branches only; AU OTHER is not in a branch. NZ is countries.NZ.total (NZD).', rows: auBranches, total: sum(auBranches, 'AU branches') },
            dailyAU,
            warnings
        };
        // Authenticity: HMAC-SHA256 of the compact JSON with a secret held in NetSuite's API Secrets
        // (Setup > Company > API Secrets, ID custsecret_dsr_hmac, restricted to this script). Only NetSuite and the
        // formatting task know the key, so a forged data file cannot carry a valid signature.
        let key;
        try {
            key = crypto.createSecretKey({ secret: SIGNING_SECRET_ID, encoding: encode.Encoding.UTF_8 });
        } catch (e) {
            throw new Error(`Signing key ${SIGNING_SECRET_ID} is missing or not available to this script (API Secrets): ${e.message}`);
        }
        const hmac = crypto.createHmac({ algorithm: crypto.HashAlg.SHA256, key });
        hmac.update({ input: JSON.stringify(data), inputEncoding: encode.Encoding.UTF_8 });
        data.signature = hmac.digest({ outputEncoding: encode.Encoding.HEX }).toLowerCase();
        // Integrity stamp: SHA-256 of the compact JSON (without this field, but including the signature). The
        // formatter recomputes it and refuses to run if anything in the data was altered on the way.
        const hash = crypto.createHash({ algorithm: crypto.HashAlg.SHA256 });
        hash.update({ input: JSON.stringify(data), inputEncoding: encode.Encoding.UTF_8 });
        data.checksum = hash.digest({ outputEncoding: encode.Encoding.HEX }).toLowerCase();
        return file.create({ name: `${baseName}.json`, fileType: file.Type.JSON, contents: JSON.stringify(data, null, 1) });
    };

    const getBudgets = (month) => {
        const sql = `
            SELECT custrecord_itb_country AS country,
                   custrecord_itb_row AS rowname,
                   custrecord_itb_sales AS sales,
                   custrecord_itb_gp AS gp
            FROM customrecord_intex_terr_budget
            WHERE custrecord_itb_month = ? AND isinactive = 'F'`;
        const out = {};
        query.runSuiteQL({ query: sql, params: [month] }).asMappedResults().forEach((r) => {
            out[`${String(r.country).trim()}|${String(r.rowname).trim()}`] = {
                sales: Number(r.sales) || 0,
                gp: Number(r.gp) || 0
            };
        });
        return out;
    };

    const buildRows = (country, actuals, budgets, cal, warnings) => {
        const code = country.code;
        const rows = {};
        ROWS[code].forEach((name) => {
            const b = budgets[`${code}|${name}`];
            if (!b) warnings.push(`No ${code} budget for "${name}" this month.`);
            rows[name] = {
                name, salesToday: 0, sales: 0, gpToday: 0, gp: 0,
                salesTarget: b ? b.sales : 0, gpTarget: b ? b.gp : 0
            };
        });

        actuals.filter((a) => Number(a.sub) === country.subsidiaryId).forEach((a) => {
            const terr = a.territory || '(no territory)';
            if (EXCLUDED[code].includes(terr)) return;
            let rowName = TERRITORY_MAP[code][terr];
            if (!rowName) {
                rowName = 'OTHER';
                warnings.push(`${code} territory "${terr}" is not mapped; counted in OTHER (MTD sales ${fmt(a.sales)}).`);
            }
            const r = rows[rowName];
            r.salesToday += Number(a.sales_today) || 0;
            r.sales += Number(a.sales) || 0;
            r.gpToday += Number(a.gp_today) || 0;
            r.gp += Number(a.gp) || 0;
        });

        const frac = cal.total ? cal.elapsed / cal.total : 0;
        return ROWS[code].map((n) => {
            const r = rows[n];
            r.salesBudgetMtd = r.salesTarget * frac;
            r.gpBudgetMtd = r.gpTarget * frac;
            return r;
        });
    };

    // Budgeted MTD is already scaled by each country's working days, so branches just sum.
    const buildBranchRows = (byCountry) => BRANCHES.map((b) => {
        const r = { name: b.name };
        SUM_KEYS.forEach((k) => { r[k] = 0; });
        byCountry[b.country]
            .filter((x) => b.rows.includes(x.name))
            .forEach((x) => SUM_KEYS.forEach((k) => { r[k] += x[k]; }));
        return r;
    });

    // ---------- Rendering ----------

    const th = 'style="border-bottom:1px solid #000;padding:2px 6px;text-align:left;vertical-align:bottom;font-weight:bold"';
    const td = 'style="padding:2px 6px;text-align:right;white-space:nowrap"';
    const tdl = 'style="padding:2px 6px;text-align:left;white-space:nowrap"';
    const tdt = 'style="padding:2px 6px;text-align:right;white-space:nowrap;font-weight:bold;border-top:1px solid #000;border-bottom:3px double #000"';

    const renderTable = (table, rows) => {
        const tot = rows.reduce((t, r) => {
            SUM_KEYS.forEach((k) => { t[k] = (t[k] || 0) + r[k]; });
            return t;
        }, {});

        const line = (r, style, labelStyle, label) => `<tr>
            <td ${labelStyle}>${label}</td>
            <td ${style}>${fmt(r.salesToday)}</td><td ${style}>${fmt(r.sales)}</td>
            <td ${style}>${fmt(r.salesBudgetMtd)}</td><td ${style}>${pct(r.sales, r.salesBudgetMtd)}</td>
            <td ${style}>${fmt(r.salesTarget)}</td>
            <td ${style}>${fmt(r.gpToday)}</td><td ${style}>${fmt(r.gp)}</td>
            <td ${style}>${fmt(r.gpBudgetMtd)}</td><td ${style}>${pct(r.gp, r.gpBudgetMtd)}</td>
            <td ${style}>${fmt(r.gpTarget)}</td></tr>`;

        return `
        <p style="font-weight:bold;text-decoration:underline;margin:18px 0 4px">${esc(table.title)}</p>
        <table cellspacing="0" style="border-collapse:collapse;font-family:Arial,sans-serif;font-size:12px">
          <tr><td></td>
            <td colspan="5" style="text-align:center;font-weight:bold;border-bottom:1px solid #000">Sales</td>
            <td colspan="5" style="text-align:center;font-weight:bold;border-bottom:1px solid #000">Gross Profits</td></tr>
          <tr><td ${th}>${table.rowHeader || 'Territories'}</td>
            <td ${th}>Today's sales</td><td ${th}>MTD Sales</td><td ${th}>Budgeted Sales MTD</td>
            <td ${th}>% Achieved MTD vs Budget</td><td ${th}>Monthly Sales Target</td>
            <td ${th}>Today's GP</td><td ${th}>MTD GP</td><td ${th}>Budgeted GP MTD</td>
            <td ${th}>% Achieved MTD vs Budget</td><td ${th}>Monthly GP Target</td></tr>
          ${rows.map((r) => line(r, td, tdl, esc(r.name))).join('')}
          ${line(tot, tdt, 'style="padding:2px 6px;font-weight:bold"', table.totalLabel)}
        </table>
        ${table.note ? `<p style="color:#c00;font-size:11px;margin:2px 0">${esc(table.note)}</p>` : ''}`;
    };

    const renderFooter = (asOf, calendars, warnings) => {
        let h = `<p style="color:#666;font-size:11px;margin-top:18px">
            Source: NetSuite invoices and credit memos to ${displayDate(asOf)}, product lines only, ex GST${exclusionsApply(asOf) ? '; Indent and International sales excluded' : ''}.
            Budgeted MTD uses working days AU ${calendars.AU.elapsed}/${calendars.AU.total},
            NZ ${calendars.NZ.elapsed}/${calendars.NZ.total}.</p>`;
        if (warnings.length) {
            h += `<p style="color:#c00;font-size:11px"><b>Check:</b><br>${warnings.map(esc).join('<br/>')}</p>`;
        }
        return h;
    };

    // ---------- Attachments ----------

    // PDF via NetSuite's BFO renderer, landscape A4, same tables as the email.
    const buildPdf = (tablesHtml, asOf, baseName) => {
        const xml = `<?xml version="1.0"?>
<!DOCTYPE pdf PUBLIC "-//big.faceless.org//report" "report-1.1.dtd">
<pdf><head><style>body { font-family: Helvetica, sans-serif; font-size: 8pt; } td { font-size: 8pt; }</style></head>
<body size="A4-landscape" padding="0.5in">
<p style="font-size:12pt;font-weight:bold">Daily Sales Report - ${displayDate(asOf)}</p>
${tablesHtml}
</body></pdf>`;
        const pdf = render.xmlToPdf({ xmlString: xml });
        pdf.name = `${baseName}.pdf`;
        return pdf;
    };

    // Excel as SpreadsheetML (.xls). Opens in Excel; Excel may show a one-off
    // "format and extension don't match" prompt, which is safe to accept.
    const buildExcel = (tables, asOf, baseName) => {
        const x = (s) => esc(s).replace(/"/g, '&quot;');
        const cellN = (v, style) => `<Cell ss:StyleID="${style}"><Data ss:Type="Number">${Number(v) || 0}</Data></Cell>`;
        const cellS = (v, style) => `<Cell ss:StyleID="${style}"><Data ss:Type="String">${x(v)}</Data></Cell>`;
        const pctCell = (a, b, bold) => {
            if (!b) return cellS('', bold ? 'tot' : 'txt');
            const v = a / b;
            return cellN(v, (v >= 1 ? 'pg' : 'pr') + (bold ? 'b' : ''));
        };
        const headers = ["Today's sales", 'MTD Sales', 'Budgeted Sales MTD', '% Achieved MTD vs Budget', 'Monthly Sales Target',
            "Today's GP", 'MTD GP', 'Budgeted GP MTD', '% Achieved MTD vs Budget', 'Monthly GP Target'];
        const dataRow = (r, label, bold) => {
            const n = bold ? 'totn' : 'num';
            return `<Row>${cellS(label, bold ? 'tot' : 'txt')}${cellN(r.salesToday, n)}${cellN(r.sales, n)}`
                + `${cellN(r.salesBudgetMtd, n)}${pctCell(r.sales, r.salesBudgetMtd, bold)}${cellN(r.salesTarget, n)}`
                + `${cellN(r.gpToday, n)}${cellN(r.gp, n)}${cellN(r.gpBudgetMtd, n)}`
                + `${pctCell(r.gp, r.gpBudgetMtd, bold)}${cellN(r.gpTarget, n)}</Row>`;
        };
        let rowsXml = `<Row>${cellS(`Daily Sales Report - ${displayDate(asOf)}`, 'h1')}</Row><Row/>`;
        tables.forEach(({ table, rows }) => {
            const tot = rows.reduce((t, r) => { SUM_KEYS.forEach((k) => { t[k] = (t[k] || 0) + r[k]; }); return t; }, {});
            rowsXml += `<Row>${cellS(table.title, 'title')}</Row>`;
            rowsXml += `<Row><Cell/><Cell ss:MergeAcross="4" ss:StyleID="grp"><Data ss:Type="String">Sales</Data></Cell>`
                + `<Cell ss:MergeAcross="4" ss:StyleID="grp"><Data ss:Type="String">Gross Profits</Data></Cell></Row>`;
            rowsXml += `<Row ss:Height="54">${cellS(table.rowHeader || 'Territories', 'hdr')}${headers.map((h) => cellS(h, 'hdr')).join('')}</Row>`;
            rows.forEach((r) => { rowsXml += dataRow(r, r.name, false); });
            rowsXml += dataRow(tot, table.totalLabel, true);
            if (table.note) rowsXml += `<Row>${cellS(table.note, 'note')}</Row>`;
            rowsXml += '<Row/>';
        });
        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
<Styles>
 <Style ss:ID="Default"><Font ss:FontName="Arial" ss:Size="10"/></Style>
 <Style ss:ID="txt"/>
 <Style ss:ID="h1"><Font ss:FontName="Arial" ss:Size="12" ss:Bold="1"/></Style>
 <Style ss:ID="title"><Font ss:FontName="Arial" ss:Size="10" ss:Bold="1" ss:Underline="Single"/></Style>
 <Style ss:ID="grp"><Alignment ss:Horizontal="Center"/><Font ss:FontName="Arial" ss:Size="10" ss:Bold="1"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/></Borders></Style>
 <Style ss:ID="hdr"><Alignment ss:Vertical="Bottom" ss:WrapText="1"/><Font ss:FontName="Arial" ss:Size="10" ss:Bold="1"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/></Borders></Style>
 <Style ss:ID="num"><NumberFormat ss:Format="#,##0;(#,##0);&quot;-&quot;"/></Style>
 <Style ss:ID="pr"><Font ss:FontName="Arial" ss:Size="10" ss:Color="#FF0000"/><NumberFormat ss:Format="0%"/></Style>
 <Style ss:ID="pg"><Font ss:FontName="Arial" ss:Size="10" ss:Color="#00B050"/><NumberFormat ss:Format="0%"/></Style>
 <Style ss:ID="tot"><Font ss:FontName="Arial" ss:Size="10" ss:Bold="1"/><Borders><Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Bottom" ss:LineStyle="Double" ss:Weight="3"/></Borders></Style>
 <Style ss:ID="totn" ss:Parent="tot"><NumberFormat ss:Format="#,##0;(#,##0);&quot;-&quot;"/></Style>
 <Style ss:ID="prb" ss:Parent="tot"><Font ss:FontName="Arial" ss:Size="10" ss:Bold="1" ss:Color="#FF0000"/><NumberFormat ss:Format="0%"/></Style>
 <Style ss:ID="pgb" ss:Parent="tot"><Font ss:FontName="Arial" ss:Size="10" ss:Bold="1" ss:Color="#00B050"/><NumberFormat ss:Format="0%"/></Style>
 <Style ss:ID="note"><Font ss:FontName="Arial" ss:Size="10" ss:Color="#FF0000"/></Style>
</Styles>
<Worksheet ss:Name="${x(displayDate(asOf).replace(/\//g, '-'))}">
<Table><Column ss:Width="110"/><Column ss:Width="80" ss:Span="9"/>
${rowsXml}
</Table></Worksheet></Workbook>`;
        return file.create({
            name: `${baseName}.xls`,
            fileType: file.Type.EXCEL,
            contents: encode.convert({ string: xml, inputEncoding: encode.Encoding.UTF_8, outputEncoding: encode.Encoding.BASE_64 })
        });
    };

    const fmt = (n) => {
        const v = Math.round(Number(n) || 0);
        if (v === 0) return '-';
        const s = Math.abs(v).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
        return v < 0 ? `(${s})` : s;
    };

    const pct = (actual, budget) => {
        if (!budget) return '';
        const v = actual / budget;
        const colour = v >= 1 ? '#00B050' : '#FF0000';
        return `<span style="color:${colour}">${Math.round(v * 100)}%</span>`;
    };

    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    // ---------- Dates ----------

    const melbourneToday = () => {
        try {
            const s = new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Melbourne' });
            if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
        } catch (e) { /* fall through */ }
        // Fallback: fixed UTC+10 (does not adjust for daylight saving; only used if Intl is unavailable).
        log.error('Timezone fallback', 'Intl timezone support unavailable; using UTC+10');
        return new Date(Date.now() + 10 * 3600 * 1000).toISOString().slice(0, 10);
    };

    const parseYmd = (s) => {
        const [y, m, d] = s.split('-').map(Number);
        return new Date(Date.UTC(y, m - 1, d));
    };

    const ymd = (d) => d.toISOString().slice(0, 10);

    const displayDate = (s) => `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`;

    // Working days in the report month (Mon-Fri minus holidays) and how many have elapsed.
    const workingDays = (asOf, holidays, includeToday) => {
        const today = parseYmd(asOf);
        const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
        let total = 0;
        let elapsed = 0;
        const dates = [];
        while (d.getUTCMonth() === today.getUTCMonth()) {
            const dow = d.getUTCDay();
            if (dow !== 0 && dow !== 6 && !holidays.includes(ymd(d))) {
                total++;
                dates.push(ymd(d));
                if (d < today || (includeToday && d.getTime() === today.getTime())) elapsed++;
            }
            d.setUTCDate(d.getUTCDate() + 1);
        }
        return { total, elapsed, dates };
    };

    // Accepts YYYY-MM-DD or DD/MM/YYYY (D/M/YYYY); anything else stops the run with a clear message.
    const normaliseAsOf = (raw) => {
        const s = String(raw || '').trim();
        if (!s) return '';
        let y, mo, d;
        let mt = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
        if (mt) { [y, mo, d] = [mt[1], mt[2], mt[3]]; } else {
            mt = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
            if (!mt) throw new Error(`Test date (custscript_itr_asof) must look like 2026-10-01 or 01/10/2026; got "${s}".`);
            [d, mo, y] = [mt[1], mt[2], mt[3]];
        }
        const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        const chk = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
        if (chk.toISOString().slice(0, 10) !== iso) throw new Error(`Test date (custscript_itr_asof) "${s}" is not a real date.`);
        return iso;
    };

    const splitList = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);

    return { execute, _test: { getActuals, getDailyAU, exclusionsApply } };
});
