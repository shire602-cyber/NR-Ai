## Staging verification of the remediation + F02 fix

### What changed
- **F02 fix** (`shared/vat-effective-returns.ts`): `amendVatReturn` marks the original return `amended` as soon as the amendment *draft* is created, and the effective-return selector skipped `amended` rows, so during a pending amendment the VAT filing card counted **no** return for that period. `amended` rows are now candidates ranked by `submittedAt`, so the original keeps counting until a later version is submitted/filed. Drafts never count.
  - `tests/unit/vat-effective-returns.test.ts`: new case using the status the server actually stores (failed on the old selector: `expected +0 to be 10000`).
  - `tests/db/f02-amend-filed-return.test.ts`: file → amend → credit note → refile on a real DB; amend returns 201 locally.
- **Diagnostics** (`server/middleware/errorHandler.ts`): mapped Postgres errors (e.g. 409 `DUPLICATE_VALUE`) now log constraint, table and detail with the request id **server-side only**; the response body is unchanged (asserted in `tests/unit/middleware.test.ts`).
- **Release register + evidence**: `docs/release/RELEASE-REGISTER-2026-11-25.md`, new `docs/release/STAGING-VERIFY-2026-11-26.md`. 21 of 32 items verified on staging `448dcac1`/`9e5fa726` with a demo tenant (API checks, forced-failure UI checks EN/AR, 88-page public sweep, headers).

### Why
Staging verification of the merged remediation (#169, #180) found F02's pending-amendment gap. Separately, `POST /api/vat-returns/:id/amend` returns 409 `DUPLICATE_VALUE` on staging but not on a fresh DB; the new logging will name the constraint on the next attempt.

### Reviewer notes
- Behaviour change is limited to the client-side VAT card selection; `amendVatReturn` and VAT period-lock semantics are unchanged.
- Staging amend 409 remains open (likely staging DB drift/state). After deploy, retry the amend and check logs for `postgres error mapped to client response`.
- Local checks: unit 54/54 on the touched suites, `tsc --noEmit` 0, ESLint 0 warnings on changed files; DB test ran on the PGlite fallback.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
