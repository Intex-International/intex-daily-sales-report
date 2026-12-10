/**
 * Intex - STP (short-term incentive) report data (AU + NZ)
 *
 * Scheduled script. Works out month-to-date STP progress and emails it as a signed JSON file
 * (schema intex-stp/1) for the "STP Publish Report" formatting task. It does not change anything
 * used by the Daily Sales Report (it only reads the same transactions and budget records).
 *
 * Rules (agreed Nov 2026):
 *  - Same actuals as the Daily Sales Report: invoices + credit memos, posting only, product lines only
 *    (inventory items, assemblies, kits), Complimentary Items and Miscellaneous excluded, credit-memo GP negated,
 *    plus journals posting to 40000 Sales (GP = their 40000 and 45000 lines). Amounts ex GST, subsidiary currency.
 *  - Branches: VIC, NSW, QLD, SA, WA, TAS, NZ. NT is excluded from everything in this report.
 *    AU OTHER territories (Online, Internal, Bunnings) and excluded territories are not in any branch.
 *  - From report date 1 Jan 2027: Indent sales (item code starts "ID") and International sales (territory
 *    "International", or currency not AUD/NZD) are excluded from actuals (journals: International only). Budgets unchanged.
 *  - Budgets from customrecord_intex_terr_budget; SA budget = SA/NT row - NT row.
 *  - MTD budget = monthly budget x working days elapsed / working days in month (Mon-Fri less public holidays,
 *    today counts), AU and NZ calendars separately - the same method as the Daily Sales Report.
 *  - Intex AU = the six AU branches; Intex NZ = NZ. (No AUD/NZD mixing.)
 *  - Sales target = 100%, GP target = 90%. "On track" compares with the MTD budget, "met" with the full month.
 *  - Branch status: SALES_GP_MET (sales >= 100% month and GP >= 90% month) | SALES_MET (sales >= 100% month) |
 *    SALES_GP_ON_TRACK (sales >= 100% MTD and GP >= 90% MTD) | SALES_ON_TRACK (sales >= 100% MTD) | none.
 *  - Intex status (only when the branch has a status; Intex = the branch's country):
 *    INTEX_ACHIEVED (Intex sales >= 100% month, Intex GP >= 90% month, branch sales >= 100% month, branch GP >= 90%
 *    month) | INTEX_SALES_GP_ON_TRACK (Intex sales >= 100% MTD, Intex GP >= 90% MTD) |
 *    INTEX_SALES_ON_TRACK (Intex sales >= 100% MTD) | none.
 *
 * @NApiVersion 2.1
 * @NScriptType ScheduledScript
 * @NModuleScope SameAccount
 */
define(['N/query', 'N/email', 'N/runtime', 'N/log', 'N/file', 'N/encode', 'N/crypto'],
    (query, email, runtime, log, file, encode, crypto) => {

    // ---------- Configuration ----------

    const SUBSIDIARY = { AU: 3, NZ: 7 };
    const SALES_TARGET = 1.0; // sales must reach 100% of budget
    const GP_TARGET = 0.9;    // GP must reach 90% of budget

    // NetSuite territory -> STP branch. NT is deliberately absent (excluded from STP).
    const TERRITORY_TO_BRANCH = {
        AU: {
            'VIC': 'VIC', 'VIC 1': 'VIC', 'VIC 2': 'VIC', 'VIC COM 1': 'VIC', 'VIC COM 2': 'VIC',
            'NSW': 'NSW', 'NSW North': 'NSW', 'NSW South': 'NSW', 'NSW COM': 'NSW', 'National Tier 1 Projects - NSW': 'NSW',
            'QLD': 'QLD', 'QLD COM': 'QLD',
            'STH AUST': 'SA',
            'WA': 'WA',
            'TAS': 'TAS'
        },
        NZ: {
            'North Retail': 'NZ', 'South Retail': 'NZ', 'Commercial': 'NZ', 'Online Sales - NZ': 'NZ'
        }
    };
    // Known territories that are not in any STP branch (no warning for these).
    const NOT_IN_STP = {
        AU: ['NT', 'Online Sales - AU', 'Internal Sales', 'Bunnings', 'Trade Counter', 'Abnormal Sales', 'AU/NZ'],
        NZ: ['Abnormal Sales', 'AU/NZ']
    };

    // Branch budgets from the Daily Sales Report budget rows (customrecord_intex_terr_budget).
    // minus: rows subtracted (SA = SA/NT - NT).
    const BRANCHES = [
        { name: 'VIC', country: 'AU', rows: ['VIC', 'VIC COM 1', 'VIC COM 2'] },
        { name: 'NSW', country: 'AU', rows: ['NSW', 'NSW COM'] },
        { name: 'QLD', country: 'AU', rows: ['QLD', 'QLD COM'] },
        { name: 'SA', country: 'AU', rows: ['SA/NT'], minus: ['NT'] },
        { name: 'WA', country: 'AU', rows: ['WA'] },
        { name: 'TAS', country: 'AU', rows: ['TAS'] },
        { name: 'NZ', country: 'NZ', rows: ['DISTRIBUTION', 'COMMERCIAL', 'OTHER'] }
    ];

    // Script parameters. Create them with these exact IDs (NetSuite adds the "custscript" prefix).
    const PARAMS = {
        author: 'custscript_stp_author',         // employee internal ID the email is sent from
        recipients: 'custscript_stp_recipients', // comma-separated addresses
        asOf: 'custscript_stp_asof',             // test date YYYY-MM-DD or DD/MM/YYYY; must be blank when scheduled
        holAU: 'custscript_stp_hol_au',          // AU (Victorian) public holidays, YYYY-MM-DD comma-separated - same list as the DSR
        holNZ: 'custscript_stp_hol_nz'           // NZ public holidays, YYYY-MM-DD comma-separated - same list as the DSR
    };

    const SIGNING_SECRET_ID = 'custsecret_stp_report_signing_key';
    const SALES_ACCOUNT = '40000';
    const COGS_ACCOUNT = '45000';

    // Indent and International sales are left out of actuals for report dates from 1 Jan 2027 (user decision,
    // 10 Dec 2026; same rule and date as the Daily Sales Report). Budgets are unchanged.
    //  - Indent = item code starts with "ID" (stock goes from the supplier straight to the customer).
    //  - International = territory "International", or a transaction currency other than AUD / NZD.
    const EXCLUSION_START = '2027-01-01';
    const INDENT_ITEM_PREFIX = 'ID';
    const INTERNATIONAL_TERRITORY = 'International';
    const HOME_CURRENCIES = ['AUD', 'NZD'];
    const exclusionsApply = (asOf) => asOf >= EXCLUSION_START;
    // Extra WHERE conditions. Invoice / credit lines get all three; journals have no item, so no Indent test.
    const exclusionSql = (territoryExpr, withItem) => [
        withItem ? `AND tl.item NOT IN (SELECT ix.id FROM item ix WHERE UPPER(ix.itemid) LIKE '${INDENT_ITEM_PREFIX}%')` : '',
        `AND NVL(${territoryExpr}, '-') <> '${INTERNATIONAL_TERRITORY}'`,
        `AND BUILTIN.DF(t.currency) IN (${HOME_CURRENCIES.map((c) => `'${c}'`).join(', ')})`
    ].filter(Boolean).join('\n              ');

    // ---------- Entry point ----------

    const execute = () => {
        const script = runtime.getCurrentScript();
        const p = (k) => script.getParameter({ name: PARAMS[k] });

        const asOf = normaliseAsOf(p('asOf')) || melbourneToday();
        const dow = parseYmd(asOf).getUTCDay();
        if (!p('asOf') && (dow === 0 || dow === 6)) {
            log.audit('Skipped', `${asOf} is a weekend`);
            return;
        }
        const monthStart = asOf.slice(0, 8) + '01';
        const month = asOf.slice(0, 7);

        const warnings = [];
        const calendars = {
            AU: workingDays(asOf, splitList(p('holAU'))),
            NZ: workingDays(asOf, splitList(p('holNZ')))
        };
        if (!splitList(p('holAU')).some((d) => d.slice(0, 4) === asOf.slice(0, 4))) warnings.push(`No AU public holidays listed for ${asOf.slice(0, 4)} (parameter custscript_stp_hol_au).`);
        if (!splitList(p('holNZ')).some((d) => d.slice(0, 4) === asOf.slice(0, 4))) warnings.push(`No NZ public holidays listed for ${asOf.slice(0, 4)} (parameter custscript_stp_hol_nz).`);
        const excl = exclusionsApply(asOf);
        const actuals = getActuals(monthStart, asOf, excl).concat(getJournals(monthStart, asOf, excl));
        const budgets = getBudgets(month);
        const data = buildData(asOf, month, actuals, budgets, calendars, warnings);

        const baseName = `STP_Report_${asOf}`;
        const json = buildJson(data, baseName);
        const recipients = splitList(p('recipients'));
        email.send({
            author: Number(p('author')),
            recipients,
            subject: `STP Report Data - ${displayDate(asOf)}`,
            body: `<p style="font-family:Arial,sans-serif;font-size:12px">STP data for ${displayDate(asOf)} is attached `
                + `for the STP Publish Report task.${warnings.length ? '<br><br><b>Check:</b><br>' + warnings.map(esc).join('<br>') : ''}</p>`,
            attachments: [json]
        });
        log.audit('Sent', `${asOf} to ${recipients.join(', ')}; warnings: ${warnings.length}`);
    };

    // ---------- Data ----------

    const getActuals = (from, to, excl) => query.runSuiteQL({
        query: `
            SELECT tl.subsidiary AS sub,
                   BUILTIN.DF(t.cseg_f5_territory) AS territory,
                   SUM(-tl.netamount) AS sales,
                   SUM(CASE WHEN t.type = 'CustCred' THEN -tl.estgrossprofit ELSE tl.estgrossprofit END) AS gp
            FROM transaction t
            JOIN transactionline tl ON tl.transaction = t.id
            WHERE t.type IN ('CustInvc', 'CustCred')
              AND t.posting = 'T'
              AND tl.mainline = 'F'
              AND tl.taxline = 'F'
              AND tl.itemtype IN ('InvtPart', 'Assembly', 'Kit')
              AND NVL(BUILTIN.DF(tl.class), '(none)') NOT IN ('Complimentary Items', 'Miscellaneous')
              AND tl.subsidiary IN (${SUBSIDIARY.AU}, ${SUBSIDIARY.NZ})
              AND t.trandate BETWEEN TO_DATE(?, 'YYYY-MM-DD') AND TO_DATE(?, 'YYYY-MM-DD')
              ${excl ? exclusionSql('BUILTIN.DF(t.cseg_f5_territory)', true) : ''}
            GROUP BY tl.subsidiary, BUILTIN.DF(t.cseg_f5_territory)`,
        params: [from, to]
    }).asMappedResults();

    // Same journal rule as the Daily Sales Report: journals with a 40000 Sales line count; their 40000 lines are
    // sales, GP is those lines less the same journal's 45000 COGS lines. Territory from the line, else the header.
    const getJournals = (from, to, excl) => query.runSuiteQL({
        query: `
            SELECT tl.subsidiary AS sub,
                   NVL(BUILTIN.DF(tl.cseg_f5_territory), BUILTIN.DF(t.cseg_f5_territory)) AS territory,
                   SUM(CASE WHEN a.acctnumber = '${SALES_ACCOUNT}' THEN NVL(tal.credit, 0) - NVL(tal.debit, 0) ELSE 0 END) AS sales,
                   SUM(NVL(tal.credit, 0) - NVL(tal.debit, 0)) AS gp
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
                           JOIN account a2 ON a2.id = tal2.account WHERE a2.acctnumber = '${SALES_ACCOUNT}')
              AND tl.subsidiary IN (${SUBSIDIARY.AU}, ${SUBSIDIARY.NZ})
              ${excl ? exclusionSql('NVL(BUILTIN.DF(tl.cseg_f5_territory), BUILTIN.DF(t.cseg_f5_territory))', false) : ''}
            GROUP BY tl.subsidiary, NVL(BUILTIN.DF(tl.cseg_f5_territory), BUILTIN.DF(t.cseg_f5_territory))`,
        params: [from, to]
    }).asMappedResults();

    const getBudgets = (month) => {
        const out = {};
        query.runSuiteQL({
            query: `
                SELECT custrecord_itb_country AS country, custrecord_itb_row AS rowname,
                       custrecord_itb_sales AS sales, custrecord_itb_gp AS gp
                FROM customrecord_intex_terr_budget
                WHERE custrecord_itb_month = ? AND isinactive = 'F'`,
            params: [month]
        }).asMappedResults().forEach((r) => {
            out[`${String(r.country).trim()}|${String(r.rowname).trim()}`] = { sales: Number(r.sales) || 0, gp: Number(r.gp) || 0 };
        });
        return out;
    };

    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const ratio = (a, b) => (b ? Math.round(a / b * 1e6) / 1e6 : null); // 6 decimals, e.g. 1.156012
    const atLeast = (r, t) => r !== null && r >= t;

    // Percentages and test results for one set of figures (a branch, or Intex AU / Intex NZ).
    const measure = (sales, gp, salesBudget, gpBudget, frac) => {
        const m = {
            sales: round2(sales), gp: round2(gp),
            salesBudget: round2(salesBudget), gpBudget: round2(gpBudget),
            salesBudgetMtd: round2(salesBudget * frac), gpBudgetMtd: round2(gpBudget * frac)
        };
        m.salesMtdPct = ratio(sales, salesBudget * frac);
        m.gpMtdPct = ratio(gp, gpBudget * frac);
        m.salesMonthPct = ratio(sales, salesBudget);
        m.gpMonthPct = ratio(gp, gpBudget);
        m.salesOnTrack = atLeast(m.salesMtdPct, SALES_TARGET);
        m.gpOnTrack = atLeast(m.gpMtdPct, GP_TARGET);
        m.salesMet = atLeast(m.salesMonthPct, SALES_TARGET);
        m.gpMet = atLeast(m.gpMonthPct, GP_TARGET);
        // "met" (full month) takes precedence over "on track" (MTD). Sales lead: GP alone earns no status.
        m.status = m.salesMet ? (m.gpMet ? 'SALES_GP_MET' : 'SALES_MET')
            : m.salesOnTrack ? (m.gpOnTrack ? 'SALES_GP_ON_TRACK' : 'SALES_ON_TRACK') : null;
        return m;
    };

    const intexStatusFor = (b, ix) => {
        if (!b.status) return null;
        if (ix.salesMet && ix.gpMet && b.salesMet && b.gpMet) return 'INTEX_ACHIEVED';
        if (ix.salesOnTrack && ix.gpOnTrack) return 'INTEX_SALES_GP_ON_TRACK';
        if (ix.salesOnTrack) return 'INTEX_SALES_ON_TRACK';
        return null;
    };

    const buildData = (asOf, month, actuals, budgets, calendars, warnings) => {
        const codeOf = { [SUBSIDIARY.AU]: 'AU', [SUBSIDIARY.NZ]: 'NZ' };
        const acc = {};
        BRANCHES.forEach((b) => { acc[b.name] = { sales: 0, gp: 0 }; });

        actuals.forEach((a) => {
            const code = codeOf[Number(a.sub)];
            if (!code) return;
            const terr = a.territory || '(no territory)';
            let branch = TERRITORY_TO_BRANCH[code][terr];
            if (!branch) {
                if (NOT_IN_STP[code].includes(terr)) return;
                // Match the Daily Sales Report: an unmapped NZ territory lands in NZ OTHER (part of the NZ branch);
                // an unmapped AU territory lands in AU OTHER (not in any branch).
                if (code === 'NZ') {
                    branch = 'NZ';
                    warnings.push(`NZ territory "${terr}" is not mapped; counted in NZ (MTD sales ${Math.round(a.sales)}).`);
                } else {
                    warnings.push(`AU territory "${terr}" is not mapped; not counted in any branch (MTD sales ${Math.round(a.sales)}).`);
                    return;
                }
            }
            acc[branch].sales += Number(a.sales) || 0;
            acc[branch].gp += Number(a.gp) || 0;
        });

        const budgetOf = (b, key) => {
            let v = 0;
            b.rows.forEach((r) => {
                const x = budgets[`${b.country}|${r}`];
                if (!x) warnings.push(`No ${b.country} budget row "${r}" for ${month} (${b.name} target incomplete).`);
                else v += x[key];
            });
            (b.minus || []).forEach((r) => {
                const x = budgets[`${b.country}|${r}`];
                if (!x) warnings.push(`No ${b.country} budget row "${r}" for ${month}; ${b.name} target still includes it.`);
                else v -= x[key];
            });
            return v;
        };

        const frac = {};
        ['AU', 'NZ'].forEach((c) => { const cal = calendars[c]; frac[c] = cal.total ? cal.elapsed / cal.total : 0; });

        const raw = BRANCHES.map((b) => ({
            def: b, sales: acc[b.name].sales, gp: acc[b.name].gp,
            salesBudget: budgetOf(b, 'sales'), gpBudget: budgetOf(b, 'gp')
        }));
        const seen = {};
        const unique = warnings.filter((x) => (seen[x] ? false : (seen[x] = true)));
        warnings.length = 0; unique.forEach((x) => warnings.push(x));

        const intex = {};
        ['AU', 'NZ'].forEach((c) => {
            const rs = raw.filter((r) => r.def.country === c);
            const sum = (k) => rs.reduce((t, r) => t + r[k], 0);
            intex[c] = Object.assign({ currency: c === 'NZ' ? 'NZD' : 'AUD', branches: rs.map((r) => r.def.name) },
                measure(sum('sales'), sum('gp'), sum('salesBudget'), sum('gpBudget'), frac[c]));
        });

        const branches = raw.map((r) => {
            const c = r.def.country;
            const b = Object.assign({ name: r.def.name, country: c, currency: c === 'NZ' ? 'NZD' : 'AUD' },
                measure(r.sales, r.gp, r.salesBudget, r.gpBudget, frac[c]));
            b.intexStatus = intexStatusFor(b, intex[c]);
            return b;
        });

        return {
            schema: 'intex-stp/2',
            asOf,
            month,
            generatedAt: new Date().toISOString(),
            workingDays: { AU: calendars.AU, NZ: calendars.NZ },
            rules: {
                salesTarget: SALES_TARGET, gpTarget: GP_TARGET,
                mtdBudget: 'monthly budget x working days elapsed / working days in month (today counts)',
                excluded: exclusionsApply(asOf) ? 'NT; Indent (item code ID...) and International (territory International or currency not AUD/NZD)' : 'NT', intex: 'AU = six AU branches (AUD); NZ = NZ (NZD)'
            },
            intex,
            branches,
            warnings: warnings.slice()
        };
    };

    // Signed like the Daily Sales Report: HMAC-SHA256 of the compact JSON (API Secret custsecret_stp_report_signing_key),
    // then a SHA-256 checksum of the compact JSON including the signature.
    const buildJson = (data, baseName) => {
        let key;
        try {
            key = crypto.createSecretKey({ secret: SIGNING_SECRET_ID, encoding: encode.Encoding.UTF_8 });
        } catch (e) {
            throw new Error(`Signing key ${SIGNING_SECRET_ID} is missing or not available to this script (API Secrets): ${e.message}`);
        }
        const hmac = crypto.createHmac({ algorithm: crypto.HashAlg.SHA256, key });
        hmac.update({ input: JSON.stringify(data), inputEncoding: encode.Encoding.UTF_8 });
        data.signature = hmac.digest({ outputEncoding: encode.Encoding.HEX }).toLowerCase();
        const hash = crypto.createHash({ algorithm: crypto.HashAlg.SHA256 });
        hash.update({ input: JSON.stringify(data), inputEncoding: encode.Encoding.UTF_8 });
        data.checksum = hash.digest({ outputEncoding: encode.Encoding.HEX }).toLowerCase();
        return file.create({ name: `${baseName}.json`, fileType: file.Type.JSON, contents: JSON.stringify(data, null, 1) });
    };

    // ---------- Helpers ----------

    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const splitList = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
    const parseYmd = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
    const displayDate = (s) => `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`;

    const ymd = (d) => d.toISOString().slice(0, 10);

    // Working days in the report month (Mon-Fri minus holidays) and how many have elapsed (today counts).
    const workingDays = (asOf, holidays) => {
        const today = parseYmd(asOf);
        const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
        let total = 0, elapsed = 0;
        while (d.getUTCMonth() === today.getUTCMonth()) {
            const dow = d.getUTCDay();
            if (dow !== 0 && dow !== 6 && !holidays.includes(ymd(d))) {
                total++;
                if (d.getTime() <= today.getTime()) elapsed++;
            }
            d.setUTCDate(d.getUTCDate() + 1);
        }
        return { total, elapsed };
    };

    const melbourneToday = () => {
        try {
            const s = new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Melbourne' });
            if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
        } catch (e) { /* fall through */ }
        log.error('Timezone fallback', 'Intl timezone support unavailable; using UTC+10');
        return new Date(Date.now() + 10 * 3600 * 1000).toISOString().slice(0, 10);
    };

    const normaliseAsOf = (raw) => {
        const s = String(raw || '').trim();
        if (!s) return '';
        let y, mo, d;
        let mt = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
        if (mt) { [y, mo, d] = [mt[1], mt[2], mt[3]]; } else {
            mt = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
            if (!mt) throw new Error(`Test date (custscript_stp_asof) must look like 2026-11-27 or 27/11/2026; got "${s}".`);
            [d, mo, y] = [mt[1], mt[2], mt[3]];
        }
        const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        const chk = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
        if (chk.toISOString().slice(0, 10) !== iso) throw new Error(`Test date (custscript_stp_asof) "${s}" is not a real date.`);
        return iso;
    };

    return { execute, _test: { buildData, workingDays, getActuals, getJournals, exclusionsApply } };
});
