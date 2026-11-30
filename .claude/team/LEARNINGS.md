# Team learnings

What the agent team has learned about working on this repo. Every agent reads this before it starts;
only the chief of staff edits it, from the `Lessons:` lines in agent reports. One line per lesson,
dated, under 150 lines in total. AGENTS.md stays the source of truth for rules; this file holds the
practical, non-obvious things that rules don't say.

## Build and checks

- 2026-11-29: node_modules junction: PowerShell `New-Item -ItemType Junction -Path <wt>\node_modules -Target C:\Users\arahm\Projects\NR-Ai\node_modules`; `mklink /J` from Git Bash fails.
- 2026-11-29: `git worktree remove --force` on a worktree whose node_modules is a junction empties the shared install; `cmd /c rmdir <wt>\node_modules` first. `npx tsc` printing "not the tsc command" means typescript is missing, not a clean typecheck.
- 2026-11-29: Never run npm ci over the node_modules junction or in the owner checkout, and never kill processes by a name filter (kill only your own task id); if the shared install looks broken, stop and tell the chief. Check node_modules/.bin and vitest exist before relying on the junction.
- 2026-11-29: GitHub API often 504s/TLS-times-out; `gh pr create`/push may have succeeded anyway, so check `gh pr list --head <branch>` before retrying.
- 2026-11-29: `git push` can take >2 min (pre-push hook); run it in the background and verify with `git ls-remote`. If `git worktree add -b` leaves only a branch, run `git worktree add <path> <branch>`.
- 2026-11-29: server/app.ts (not server/index.ts) owns /api/version (VERCEL_GIT_COMMIT_SHA first) and /health/live, /health/ready (/readyz), /health. Railway settings are not in the repo.
- 2026-11-29: Prettier reflows the big tables in docs/release/*.md; insert text there without running prettier on the file.
- 2026-11-29: `npm run check` needs ~6 GB of heap (it sets `--max-old-space-size=6144`); don't run
  several in parallel worktrees on a small machine.
- 2026-11-29: Format only the files you changed (`npx prettier --write <files>`); the repo-wide
  baseline is not clean.
- 2026-11-29: Branch flow: feature PRs merge into the integration branch `claude/eloquent-maxwell-kjxxjc`;
  release PRs (like #285) merge it into `main`, and `main` deploys to Railway. Branch from, read and
  target `origin/claude/eloquent-maxwell-kjxxjc`, never the owner's local checkout (500+ commits behind).
- 2026-11-29: PRs merge with merge commits (`gh pr merge --merge`). CI checks: Typecheck/Lint/Unit/
  Audit/Build/Bundle, DB harness, Browser E2E crawl, Boot gate, Self-hosting gate, GitGuardian.
- 2026-11-29: To read or run scripts against the integration branch without a worktree: `git archive <ref> <paths> | tar -x -C <scratchpad>`. Frontend static checks are clean; audit onboarding fields against CompanySettings for data the wizard never collects.
- 2026-11-29: In Git Bash, `git show <ref>:.github/...` fails on path conversion; use
  `git grep -n <pat> <ref> -- .github/workflows/ci.yml` or read the file in a worktree.

## Tests

- 2026-11-30: E2E in CI: actions/upload-artifact skips hidden dirs (tests/e2e/.artifacts needs include-hidden-files: true); a second dev server on another port needs its origin in CORS_ORIGIN (dev allowlist is 5000/5173/3000); a fresh company has no applicable VAT period (backdate companies.created_at) and portal invites need a verified inviter. The RTL crawl's Latin allow-list (tests/e2e/lib/latin-text.mjs) takes only all-caps tokens of 2-6 letters: map raw machine ids (GENERIC, EMIRATESNBD) to a display label in the app; the flagged lines are in arabic-rtl-polish-last-run.json under untranslated. The broken-path sweep runs for hours by default: in CI narrow it (SWEEP_PERSONAS etc.) in its own job; firm client lists page at 25, so search by name.
- 2026-11-29: With 9 builders on one machine (~25 node processes, CPU 100%), the PGlite DB harness
  `beforeAll` timed out at 300s every time. Builders run focused unit tests, eslint and prettier
  locally and leave `test:db`, full `npm run check` and e2e to CI (real Postgres).
- 2026-11-29: `scanDueReportDeliveries` scans every tenant in the shared test DB, and a tenant's address also gets account/notification mail on the same tick; count mock-transport sends by `outboxId`, not by recipient.
- 2026-11-29: A tests/db file that imports a server module at top level can load the DB pool before useHarness sets DATABASE_URL (ECONNREFUSED 127.0.0.1:1, whole file fails); import services inside the test with `await import(...)` after useHarness().
- 2026-11-29: `public-launch-surface` has a slow source-scan test that can pass 5s on a busy machine; rerun with `--testTimeout=120000` before calling it a failure. A jsdom test can drive the real TurnstileWidget by mocking `@/lib/securityApi` and stubbing `window.turnstile.render`.
- 2026-11-29: Many client files are CRLF in the working tree but LF in the index; a node rewrite gives a whole-file diff, so check `git diff --stat`. report-page-split can time out alongside other suites; rerun it alone. tests/unit/schema-storage-split.test.ts fails locally on Windows (CRLF in shared/schema.ts); trust CI for it.
- 2026-11-29: strictBody throws at registration when a schema declares a server-owned field (companyId, status, createdBy) without allowServerOwned, which breaks every test that registers the routes. Never run prettier --write on a directory; pass only changed files.
- 2026-11-29: TurnstileWidget effect depends on `onToken`; pass a stable callback (the useState setter). `node -e` in Git Bash mangles nested quotes in JS: use the Edit tool.
- 2026-11-29: tests/unit/report-catalog-arabic.test.ts parses comparisons/*Metrics.ts by indentation; never nest or re-indent makeComparisonMetric calls. Export cell Arabic comes from client/src/lib/export-ar.ts, not the locale catalogs.
- 2026-11-29: reportCatalog `dataBasis` values are pinned in tests/unit/report-page-split.test.ts; correcting one means editing that pin.
- 2026-11-29: form-harness query mocks record apiRequest calls only, not useQuery fetches; to test paging, key a fixture by the full URL (`?limit=50&offset=50`) and assert on rendered rows.
- 2026-11-29: `gh pr create --body` with a multi-line PowerShell here-string containing quotes breaks; use `--body-file`.
- 2026-11-29: The PGlite harness sets DB_POOL_MAX=1, so `pool.query` inside withLedgerTx self-deadlocks (10s connect timeout -> 500); use txRows(tx, ...) in tx code; a helper that takes tx must do every read through it (also pool starvation on real Postgres). When a storage precision widens, move fixtures so they still discriminate (non-zero VAT, still reaching the service check). A route DB test needs at least one real HTTP call, not only the service.
- 2026-11-29: Run DB tests with `npm run test:db -- <files>` (config is tests/db/vitest.config.ts); PGlite takes about 110s for 2 files.
- 2026-11-29: Query keys are often one URL string with the query string, so exact-key invalidation misses period variants; use a prefix predicate. Under load use `vitest --pool=threads` if forks time out. Switch locale in jsdom with `useI18n.getState().setLocale("ar")` inside act.
- 2026-11-29: `prettier --check` can flag every file (e.g. phase.css) in a worktree because of CRLF; compare with the base or use `--end-of-line auto` before reformatting.
- 2026-11-29: `createUser` lower-cases emails; assert stored emails against the lower-cased value.
- 2026-11-29: A guard behind an early return (e.g. register with an existing email) is never reached through the route; test it by calling the service directly.
- 2026-11-29: The local DB harness silently falls back to PGlite when Postgres refuses; tests then skip or crawl. A cold `receipt-ocr-routes` run can hit the 5s timeout; rerun with `--testTimeout=30000` before calling it a failure.
- 2026-11-29: Run `npx tsc --noEmit` and vitest one after the other; together on a loaded machine the vitest worker pool times out.
- 2026-11-29: `npm run check` prints nothing on success; redirect to a file and echo the exit code.
- 2026-11-29: Avoid `python -` heredocs in shell commands on this Windows machine; they hang or
  break on quoting. Use the Write/Edit tools or node instead.

## Ledger and tax

- 2026-11-30: A per-company VAT check derives periods from vatPeriodStartMonth + vatFilingFrequency (currentVatPeriodForCompany, vatPeriods) and the frozen group scope; a calendar quarter is not a VAT period for most UAE registrants. vat_returns has no void status: superseded = status amended + amends_return_id chain, so test that chain.
- 2026-11-30: A new reserved invoice_payments.method (write_off*, payment_reversal) must join the recordInvoicePayment reserved-method guard in the same PR (the validator accepts any text); every "does a receipt exist" reader of invoice_payments uses liveReceiptSql (settlement.ts).
- 2026-11-29: Credit-note reserve errors on shared legs show up as cost-centre drift inside one account, which account-level residue checks miss; assert per cost centre.
- 2026-11-29: Payroll accrual lines are pushed only for amounts > 0, so an all-zero run reaches postJournal with no lines unless guarded; guard on what buildAccrualLines returns, because gratuity accrues on full basic even with zero pay (full-month unpaid leave).
- 2026-11-29: `docs/release/RELEASE-REGISTER-2026-11-25.md` is the best index of open tax and
  e-invoice items (S04, O01, F07...); read it before auditing.
- 2026-11-29: Credit notes mixing standard and own-type lines are split by `ownTypeReserves` (invoice-posting.service.ts), rebuilt from stored lines and approximate; keep the "final credit still clears" test on any credit-note change.

## Reporting

- 2026-11-29: The A/R and A/P aging cards (SalesTab.tsx, BalancesTab.tsx) share StatementDownloads, the header export menu and AgeingView; grep for the shared component in every tab before ticketing a missing shell.
- 2026-11-29: `docs/audit/report-quality-review-2026-06-19.md` lists known report gaps, but many
  are fixed; verify each against the code before ticketing.

## Firm

- 2026-11-29: The whole referral router (incl. `/validate/:code`) is behind authMiddleware; anonymous signup flows must validate codes server-side at registration. (2026-11-30) Firm routes: 'not in listAccessibleClientIds' is not 'not your tenant'. Unassigned own-firm staff get 403, a company outside the firm 404: use denyClientAccess / isFirmClient (server/routes/firm/shared.ts). Before changing an existing 403 expectation to 404, check who the fixture's actor is.
- 2026-11-29: With Turnstile configured, any anonymous public form must send `captchaToken`; `verifyCaptcha` fails closed.
- 2026-11-30: Making an A/R figure nullable at the source is half the job: every `?? 0` reader (sorts, filters, alert text, labels) and every total built from it must carry null and say the total is partial.

## AI

- 2026-11-29: The AI GL idempotency key is per (item, mode, account), not per item; "one entry per queue item" needs a row claim on ai_gl_queue. The kernel already enforces period locks, so a test cannot tell a service-level lock guard from the kernel check.
- 2026-11-30: An RBAC rule on one route does not close a posting path: grep the service function's other callers (receipt upload shares the autopilot engine) and jobs that post as a stored user id. Before counting a 403 test as proof, check that the default documents.write/reports.read rule did not already deny that role on the base. requirePermission and the global policy let isAdmin and every NR firm role through with no company check: pair it with hasCompanyAccess / requireReportCompanyScope (server/reporting/http.ts).

## Frontend and i18n

- 2026-11-29: Bare marketing paths (/pricing) redirect to /en/... via bareMarketingRedirect; Arabic crawls must start from /ar/... URLs.
- 2026-11-29: A failing E2E step skips every later step in the job; a new mid-job step can hide four others. (2026-11-30) An intermittent first-load chunk failure can be data-dependent, not timing: a shell component (notification bell) lazily importing a heavy module only when some row exists. Grep `import(` in client/src/lib.
- 2026-11-29: The marketing site has no JSON catalogs; copy is inline bilingual tuples `tr([en, ar])`.
- 2026-11-29: The Reports `["/api/companies", id, "journal"]` query key is shared as a plain array by Journal.tsx and dashboards; change data shape only under a distinct key.
- 2026-11-30: axe color-contrast is measured at scan time: text inside an entrance animation (`stagger-in`/`rise-in`) can fail mid-fade while its resting colours pass. Check for animation before changing tokens; repro locally with vite + Playwright `page.route` mocks (no DB).
- 2026-11-30: Kernel dates into raw-SQL `timestamp` columns: pass toISOString() text with `::timestamp`, never a Date, and compare days with settlement's +4h localDateSql. Lock periods in DB tests with lockPeriod(..., { lockType: "hard" }) from month-end.service.

## Platform and migrations

- 2026-11-29: postJournal and applyMatch replay on an idempotency-key hit without comparing mode or account; a caller that widens a key must check `replayed` and the entry status. For stacked PRs, diff with three dots and merge the parent head into the child whenever the parent gains a commit.
- 2026-11-29: This machine has no Docker or Postgres; the scripted rehearsal needs Docker. CI DB harness runs `npm run test:migration-rehearsal` on Postgres 16: take rehearsal evidence from that job log.
- 2026-11-29: `git stash` is shared by every worktree; concurrent builders pop each other changes. Never stash; compare with `git show <base>:<file>`.
- 2026-11-29: A migration that rewrites rows needs its DEPLOY-RUNBOOK entry (pre-flight count of changed rows, lock note) and the head bump in the same PR; `real` -> numeric goes through the text form, not a direct cast. Add `SET LOCAL lock_timeout` (drizzle runs the whole batch in one transaction, so it holds for later migrations too). `SET LOCAL` is a no-op under autocommit psql. The list in scripts/rehearsal/run.mjs `stageReleaseSchema` is a bank-repair baseline, not migration coverage (coverage comes from the journal).
- 2026-11-29: The migrations journal is hand-maintained (0110-0166 added by hand, synthetic `when`, only 0000/0001 snapshots); never run `db:generate` to renumber. Renumbering = rename the file, fix its header, add a journal entry at idx = last + 1.
- 2026-11-29: $TEMP is shared between builders; use unique log names. `git checkout --theirs .` overwrites unresolved edits in every unmerged file; `git add` resolved files first.
- 2026-11-29: `tests/unit/locale-duplicate-keys.test.ts` fails to load on the base (SyntaxError); not caused by your change.

## Briefing (how to write tickets that come back right the first time)

- 2026-11-29: A withheld money figure must be null/absent, never 0; trace every consumer (comparison rows, automation queue, exports, workspace pack) and relabel every header when rows change currency.
- 2026-11-29: Read docs/release/GROWTH-RELEASE-LEDGER.md "Known gaps" before planning growth tickets. When auditing money rules, grep `sum(invoices.vatAmount)` across server/routes, not only server/tax; firm bulk tests pin status codes, not figures.
- 2026-11-29: companyRolePolicy answers first on any route that names a companyId (403 named, 404 row id); a handler-level tenancy change is invisible to customers there. Tenancy tickets need a tests/db case on the real app. Arabic copy writes tanween as fathatan + alif (أولًا, not أولاً); tests/unit/step4-plan-states.test.ts enforces it. A useState initialiser that reads async data (company settings) freezes the fallback: use `override ?? computed(data)`.
- 2026-11-29: companyRolePolicy skips the membership check for isAdmin and NRA firm roles (and in RBAC report/off), so handler hasCompanyAccess checks are the real gate for them; never call them unreachable or delete them.
- 2026-11-29: server/services/socket.service.ts has its own JWT path; when auth changes, grep `jwt.verify` outside server/middleware/auth.ts. New operator signals go in the authenticated /health detail, never the anonymous body or readiness.
- 2026-11-29: A status-code change must grep all of tests/db and tests/unit for the route path; older sweep tests (W1A-*, R20-*) pin the same behaviour.
- 2026-11-29: A new customer-reachable error code needs en/ar copy in serverErrors.json (tests/unit/server-error-copy.test.ts [G3]); put it in the brief. Derive rounding tolerances (VAT x 21 is within 10 fils) instead of letting builders pick a round number.
- 2026-11-29: Check both sides before sizing a gap (T-004 said the query takes no period; the server did, the client did not pass it). A basis caption is only as true as the catalog `dataBasis`: check it against the endpoint. Grep locale catalogs for a near-duplicate key before adding copy. `allowServerOwned: ["companyId"]` only lets the field through: confirm the handler checks access itself.
- 2026-11-29: In briefs, say: reuse `pages.eyebrowAdmin` and similar keys (titles/eyebrows get hard-coded in English); any list over a paged API shows `total` and pages (default limit 50); a formatter that must match server output goes in `shared/` and is imported by both sides.
- 2026-11-29: Check the PR file list (`gh pr view <n> --json files`) before trusting a builder summary; a PR with only a new test is a red flag. Builders can write into another builder worktree: brief them to use absolute paths in their own worktree and to `git status` and stage only the ticket paths before commit. Diff against origin/<base>, never a stale local base ref. A string literal starting /api/ (even a base-path const) counts as an API reference in the R20-04 coverage test: write full paths.
- 2026-11-29: Before briefing, `git grep <component> origin/<integration>` for anything the ticket names (T-053 named a component that only existed in an open PR) and check the premise (T-057: export builders write English on purpose; `exportToExcel` localises via localizeExportSheets + export-ar.ts).
- 2026-11-29: Vitest only picks up `*.test.ts` (no .tsx); render pages in en/ar with tests/unit/helpers/form-harness.ts and loadLocale/useI18n.setLocale. Radix Tabs switch on mousedown, not click. Helpers exported from a page file trip react-refresh/only-export-components: put them in their own file.
- 2026-11-29: Boot-time registrations (jobs registered from route setup) fail only at server start; brief a unit test that imports the real module, since local builders skip the full typecheck and CI Boot gate is the first to see it.
- 2026-11-29: A PR GitHub marks CONFLICTING gets no Actions run; "checks pass" can mean GitGuardian only. Check `mergeable` before trusting a green rollup.
- 2026-11-29: The e-invoice readiness `done === total` drives the dashboard getting-started step and the success badge; a new checklist item is a requirement, not a warning. A fix hint must point to a screen that exists.
- 2026-11-29: A test that reads a source file as text needs the AGENTS.md "why not a behaviour test" comment; put it in the brief, builders skip it.
- 2026-11-29: Growth env vars (GROWTH_*) are documented in `.env.example` and docs/release/GROWTH-RELEASE-LEDGER.md; a ticket adding one must update both.
- 2026-11-29: A builder reusing a branch whose PR already merged leaves commits in no open PR, and the old PR shows stale green CI. Before briefing "finish PR #n", check `gh pr view <n> --json state,headRefOid`.
- 2026-11-29: AI GL queue routes return 400 (not 404) for another tenant's item; check the real status before asserting the tenancy rule in a test.
- 2026-11-29: A flag like "verified" comes from the acting account or a server event, never from an email the caller typed; an idempotent "return existing row" must check the caller owns it. users.email_verified is set in verify-email, markOAuthLogin and portal-invite accept; derive from the column rather than hooking one path.
- 2026-11-29: Referral conversion matches by `lower(referee_email)`; any path writing a referral for an unverified email is a reward-attribution vector.
- 2026-11-29: Round 1 wasted 6 of 12 tickets on bugs already fixed: the codex audit PRs (#80-#88)
  and the launch/phase PRs were "failing" when written but fixed later (e.g. commit fbcb9e3c fixed
  tax-point, partial exemption, bad-debt recovery and foreign A/R with the same test names). A PM
  must grep the base for the fix and a test of the same scenario before ticketing; a builder must
  prove the bug on the base before coding.
- 2026-11-29: Check which endpoint a UI screen really calls before trusting a server-side flag
  reaches it (the Reports Ledger tab reads `/journal`, capped at 1000 entries via `X-Next-Cursor`,
  not `reports/general-ledger`).
- 2026-11-29: Before adopting an old PR, check its `baseRefName` and whether the base already has
  its test file names; four "open" PRs had merged under other numbers.
- 2026-11-29: An e2e script with no package.json or CI reference is not a gate; check ci.yml.
- 2026-11-29: An idempotency-key hit is not proof of identity: an adopt path must find the item's live entry by source/source_id (every key generation, e.g. ai-gl:<id>:replaces:<draft>) and compare status and account; inject the failure after every ledger commit, not only the first. Reversal entries share source/source_id; filter entry_kind = 'reversal'.
- 2026-11-29: A merged PR number does not prove its last commits are on the base (pushed after merge); check `git merge-base --is-ancestor <commit> origin/<base>` before building on it.
- 2026-11-29: A figure that could not be computed is null and shown as "-", never 0, and stays out of totals (grep `?? 0` aggregates too); Reports 'amount at risk' sums assume AED, so a non-AED item carries no amount; type it `number | null` first so the compiler finds every use. VAT box 8/11 amounts include reverse charge and imports, so they are not sales/purchases; do arithmetic on `boxesFils`, `boxes` is display-only. VAT: a field named box14 is not proof of an engine figure (workpaper totals compute their own); trace it to computeVat201. A return's raw status is not its display status (the original turns `amended` when an amendment draft exists): use effectiveVatFilingStatus/activeVatReturnFilter (server/tax/vat-filing-filter.ts). Group filing is the frozen scope (vat-return-attribution.ts), never today's vat_group_members; a firm handler reading a company outside targetIds must run firmMfaRequirement on it. computeVat201 accepts any range and does not check stagger: derive the period with loadVatCompany + periodContaining; move sibling boxes (12/13/14) to the engine together. The period containing today is not the period being filed (that one ended before today, filing window 28 days): reminders, scores and 'missing' issues follow the newest workpaper/return, not the current period. Evidence Center exports pick columns explicitly, so a new proof-line field must be added to each export. includeGroup for a closed period must use the filed scope (resolveFilingVatGroup as computeVat201's 3rd arg), and both inclusion (representative) and exclusion (members) must use that same scope; the 3rd arg bypasses the memberAuthority gate, so check memberAuthority === 'settings.company' yourself. computeVat201 checks no TRN, stagger alignment or period end: any caller that stores a return runs validateReturnPeriod first. An expectation inside a concurrencySupported-gated test is unverified until the real-Postgres CI job passes.
- 2026-11-29: A new App.tsx route goes in shared/spa-paths.ts, tests/e2e/launch-routes.mjs (route group or skip list), client/src/lib/route-config.ts and the nav config. Arabic values need Arabic script even for brand names (transliterate).
- 2026-11-29: Referral rewards need a "new customer" bound at the payout query (referral predates first paid invoice); recordReferralConversion runs on every paid invoice. Derive eligibility from source columns (users.email_verified), hooks only for counters.
- 2026-11-29: Socket auth is handshake-only and production cookies are SameSite=None: the socket.io cors origin callback is the only CSWSH defence (pin with a test), and revoke flows must disconnectSockets explicitly.
- 2026-11-29: The DB harness job also runs npm run test:migration-rehearsal after the DB tests; grep its log for "not ok". A column widening migration needs trim_scale in scripts/rehearsal/snapshot.sql. test:coverage fails on any unhandled error (radix toast timer in bank-import-dialog.test.ts is a known flake).
- 2026-11-29: tests/db gives one database per file, not per test: never assert whole-table counts, filter by the ids the test created. In Postgres ORDER BY <bool> DESC puts NULL first; use IS NOT NULL or NULLS LAST. In tests/db `res.headers` is a Headers object: use `res.headers.get("location")` (property access is undefined, so not.toContain passes vacuously). OAuth sign-up side effects (referral, notification) run after linkAuthIdentity + markOAuthLogin, never inside createOAuthCustomer.
- 2026-11-29: withLedgerTx(fn, outerTx) is not enough: when a service accepts an optional tx, thread it through every pre-read helper (requireApAccount, ensureAccountByCode, storage.get*, assertRefsOwned). Regression test: call it inside withLedgerTx(tx => svc({tx})); it hangs under the PGlite harness if any read is on the pool. CI runs real Postgres with DB_POOL_MAX=10, so pin DB_POOL_MAX=1 in that test file.
- 2026-11-29: scripts/rehearsal/run.mjs stageReleaseSchema is a hand-maintained list: every schema-changing migration must be added or the bank/invoice audits fail with "changed schema" ("changed these tables" means data).
- 2026-11-29: serverErrors.issue.<slug> keys are slugs of the validator message text: changing a validator message means renaming the key in en and ar.
- 2026-11-29: Chief board edits: never put regexes with \| in inline `node -e` from Git Bash (backslashes get eaten, `|` becomes alternation and matches empty at index 0, corrupting the file); use a script file and startsWith line matching.
- 2026-11-29: A new DomainError code needs en and ar entries in client/src/locales/{en,ar}/serverErrors.json, or tests/unit/server-error-copy.test.ts fails in CI. socket.io-client never auto-reconnects after a server-side disconnect.
