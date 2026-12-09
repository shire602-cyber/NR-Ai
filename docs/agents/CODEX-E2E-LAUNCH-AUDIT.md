# Codex prompt: end-to-end launch-readiness audit (2 Dec 2026)

Paste everything below the line into Codex on `shire602-cyber/NR-Ai`. One run, not a loop.

---

You are auditing Muhasib (UAE accounting SaaS for SMEs and accounting firms) end to end to answer
one question for the owner: **are we ready to launch, and what exactly is left?**

Production runs `main` at `25a952b3` (Release 5) on `https://nr-ai-production.up.railway.app`.
The integration branch is `claude/eloquent-maxwell-kjxxjc`. Read `AGENTS.md` first; its rules bind
you. Your e-invoicing loop limits (`docs/agents/CODEX-EINVOICING-LOOP.md`, "Hard limits") apply:
no product code changes, no pushes to `main` or integration, no secrets or real TRNs anywhere.
On production, read-only checks only: no sign-up, no sign-in, no form submissions.

## Cover every area, not only e-invoicing

1. Sign-up, sign-in, MFA, password reset, sessions, CSRF.
2. Company setup, chart of accounts, opening balances.
3. Sales: customers, quotes, invoices, credit notes, payments, customer portal.
4. Purchases: suppliers, bills, payments, expenses, receipts/OCR.
5. Banking: connections, statement import, reconciliation.
6. Ledger: journals, period close, reversals, FX.
7. Inventory and COGS; payroll/WPS.
8. Tax: VAT 201, corporate tax, e-invoicing (PINT AE 1.0.5, A-Cube), FAF export.
9. Reports: statements, aging, cash flow, dashboard, exports (PDF/XLSX), scheduled delivery.
10. Firm (accounting-practice) screens, staff, document chasing, client portfolio.
11. AI features and automation.
12. Public site in English and Arabic: copy accuracy, prices (only from `shared/plans.ts`), RTL,
    accessibility, legal pages, 404s.
13. Platform: tenancy isolation, RBAC, rate limits, outbox email, backups, monitoring, deploy and
    rollback runbook (`docs/release/DEPLOY-RUNBOOK.md`).

For each area: run the relevant tests where you can (`npm test`, `npm run test:db`, focused suites
in `docs/testing-runtime.md`), read the code paths, and try the flows against a local build.

## Report

1. One GitHub issue per real defect, labelled `codex` plus `P0` (launch blocker: wrong money/tax
   figures, data leak between tenants, broken core flow, legal/regulatory miss), `P1` (fix in the
   first week) or `P2`. Each issue: the steps or test that prove it on the current integration
   branch, expected vs actual, and the files involved. Do not re-file anything already open.
2. One summary issue titled "Codex launch audit 2026-12-02: verdict", labelled `codex`, with:
   - the verdict: ready / ready with conditions / not ready;
   - a table of the 13 areas: status, evidence, linked issues;
   - the full list of P0s;
   - anything only the owner can do (credentials, legal sign-off, provider contracts).

Be specific and prove every claim. "Looks fine" without evidence is not a finding.
