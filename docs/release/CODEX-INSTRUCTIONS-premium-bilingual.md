# Codex instructions: finish `codex/premium-bilingual-experience` and open a PR

Audience: Codex, working on branch `codex/premium-bilingual-experience` in the NR-Ai repo.
Read `AGENTS.md` first; its hard rules apply. This file is self-contained.

## Where your branch stands (audit of 2026-11-30)

- 10 commits ahead of, and 18 behind, the integration branch `claude/eloquent-maxwell-kjxxjc`.
- 74 files changed: client, tests, docs and the CI workflow only. No server, shared, migrations, money, ledger or tax files are touched. Keep it that way.
- `git merge-tree` against the integration branch is clean, and the fixes merged there today survive: T-108 `data-ds-select`, T-102 alert animation, T-103/T-106 44px brand targets, T-116 portal KPIs, T-125 firm A/R, T-128 delivery titles.
- No price changed. `shared/plans.ts` is untouched, and the yearly/monthly figures in the UI come from `planPrice()`.
- i18n, RTL (logical properties), the light-only public theme and the single public design system are respected. The accessibility gains are good: Radix Sheet for the mobile "More" menu, aria-expanded/controls/current, scrollable regions with labels, focus-visible and forced-colors styles.

Verdict: mergeable after the fixes below.

## Do these, in order

1. **Fix the unit test you did not update (likely CI blocker).**
   `tests/unit/wp-a-primitives.test.ts`, test "the mobile More sheet lists grouped 44px rows...":
   - `MobileNav` now renders only when `useIsMobile()` is true (`window.innerWidth < 768`; jsdom defaults to 1024), and the sheet is portalled to `document.body`.
   - In that test, add `vi.stubGlobal("innerWidth", 390)` and a `matchMedia` stub whose `matches` is true for `(max-width: 767px)`, as you did in `tests/unit/launch-fix-x1-client.test.ts`.
   - Query `[role="dialog"]` on `document`, not `container`, for the headings, rows and `details`.
   - Select the trigger with `.mobile-nav-tab[aria-haspopup="dialog"]`, and close the sheet with Escape, not a second click.
   - Grep `tests/` for every other test that renders `MobileNav` or the More sheet, and fix any with the same pattern.
   - Run `npx vitest run tests/unit/wp-a-primitives.test.ts tests/unit/launch-fix-x1-client.test.ts tests/unit/firm-first-screen-keys.test.ts`.

2. **Remove palette drift in the header.**
   `client/src/components/marketing/phase/site-header.css` hard-codes `#f7f8f4` and `#dce6df`, while `phase.css` now sets `--phase-paper` to `#f8f9f6`. Use `var(--phase-paper)` and `var(--phase-line)`, or add named tokens in `phase.css`, so the header matches the page paper. Do not add a second palette.

3. **Do not pin prices as literals in tests.**
   `tests/unit/phase-pricing.test.ts` pins `49/129/299` and `468/1,188/2,988`. Import `planPrice` and `PAID_PLAN_IDS` from `@shared/plans` and build the expected strings from them. Plan prices live only in `shared/plans.ts`.

4. **Check the touch targets.**
   Make sure `.phase-menu-toggle` and the drawer close button (`.phase-drawer-head button`) are at least 44 by 44 px. If `phase.css` does not already set this, add `min-inline-size: 44px; min-block-size: 44px;` in `site-header.css`.

5. **Hero copy: wait for the owner.**
   The branch changes the homepage hero and meta description in `client/src/locales/{en,ar}/marketingMeta.json`:
   - the H1 "Your books. Your VAT. Your e-invoices. Done." becomes "From daily receipts to reviewed books." (AR "من الإيصالات اليومية إلى دفاتر مُراجعة.");
   - the eyebrow drops "UAE e-invoicing included on every plan";
   - the "from AED {price} a month" line leaves the hero sub and the home meta description.

   This is a positioning change and needs the owner's approval. Leave the copy as it is on your branch, make no further wording changes, and do not edit `docs/rebuild/REBUILD-BRIEF.md`. The chief will tell you whether to keep the new copy or restore the old strings and test assertions (`marketing-polish`, `marketing-hero`, `marketing-home-foundation`, `public-boot`, `public-site-design`, `tests/e2e/customer-launch-crawl.mjs`). Put the question in the PR description.

6. **Optional cleanup.**
   In `client/src/pages/firm/StaffManagement.tsx` (~284-297), the row keeps `cursor-pointer`, but only the name button toggles it now (stretched `after:inset-0`). Drop `cursor-pointer` from the row, or make it explicit that the name button is the control.

7. **Bring the branch up to date and verify.**
   - `git fetch origin`, then `git merge origin/claude/eloquent-maxwell-kjxxjc` into your branch (a merge, not a rebase; never force-push).
   - Run `npm run check` and `npm run lint` (0 warnings), and `npx prettier --check` on only the files you changed. Do not format the whole tree; its baseline is not clean.
   - Run these unit suites: `public-site-design`, `public-launch-surface`, `command-palette-a11y`, `sidebar-nav-behaviour`, `marketing-hero`, `marketing-home-foundation`, `marketing-polish`, `phase-pricing`, `phase-corporate-tax`, `query-read-states`, `bank-reconciliation-search-states`, `wp-a-primitives`, `launch-fix-x1-client`.
   - Leave `e2e:arabic-runtime`, `e2e:marketing` and the browser crawls to CI.

8. **Open the PR.**
   - Base: `claude/eloquent-maxwell-kjxxjc`. Not `main`: never push to or target `main`.
   - Title: "Premium bilingual experience: marketing, mobile navigation, dashboard hierarchy".
   - Body: a summary, the list above with what you did for each, the hero-copy question for the owner, and the commands you ran with their results.
   - Do not merge it. The chief reviews it and merges once all 8 CI checks are green and the owner has decided on the copy.

## Rules that apply (from AGENTS.md)

- One public design system (the homepage's `phase/` files). Public pages are light only.
- UI copy goes in `client/src/locales/{en,ar}/*.json`, or the inline `tr([en, ar])` tuples on marketing. Use logical CSS properties.
- Prefer behaviour tests over source-text assertions. Do not delete or relax a test to make it pass.
- Do not edit `dist/`, `node_modules/`, `migrations/meta/`, or anything under `server/` or `shared/` on this branch.
- Never use `git stash`, never force-push, never push to `main`.
- The GitHub API rate limit is shared with other agents on this machine: do not poll CI in a loop.
