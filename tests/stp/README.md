# STP report tests

Made-up figures only — never put real sales data in this repo (it's public).

```
npm install playwright@1.56.1     # once
node tests/stp/status_tests.js    # status rules in netsuite/intex_stp_report_ss.js
node tests/stp/render_check.js    # render_stp.js: labels, one-page PDF, refuses bad data
node tests/stp/exclusion_tests.js # Indent / International exclusion from 2027-01-01 (SuiteQL built by the script)
```

Run all three before every release of `netsuite/intex_stp_report_ss.js` or `render_stp.js`, then open
`tests/stp/out/render/` and look at the HTML and PDF. `netsuite/intex_stp_report_ss.js` is a copy of the script
in NetSuite (SuiteScripts) — keep the two the same.
