# Team board

The chief of staff (`/chief`, running as `/loop /chief`) is the only writer of this file, except
`## Settings`, `## Owner goals` and answers under `## Needs owner`, which the owner edits. Work that
needs the owner waits; everything else keeps moving.

## Settings

- paused: no
- max_agents: 10
- merge: after-review  <!-- after-review = chief merges any PR with green CI after PM review (+ Fable for high-risk); off = PRs only -->
- fable_review: high-risk  <!-- high-risk = Fable 5.2 on ledger/tax/money/migration/tenancy/RBAC/auth; off = no Fable -->
- base_branch: origin/main
- goal: launch - fix launch blockers first (P0), then P1, then polish

## Departments

| Department | PM            | Covers                                                                 |
| ---------- | ------------- | ---------------------------------------------------------------------- |
| ledger     | `pm-ledger`   | ledger, invoices/bills, payments, bank rec, FX, assets, inventory, payroll |
| tax        | `pm-tax`      | VAT 201, corporate tax, compliance calendar, e-invoicing               |
| reporting  | `pm-reporting`| statements, dashboards, report render/delivery, Reports page            |
| firm       | `pm-firm`     | firm product, document chasing, WhatsApp, client portal, growth        |
| ai         | `pm-ai`       | AI GL, OCR/receipts, email intake, anomalies, auto-reconcile           |
| frontend   | `pm-frontend` | app shell, i18n/RTL, a11y, public site, bundle                         |
| platform   | `pm-platform` | auth, RBAC, tenancy, schema/migrations, billing, CI, deploy, security  |

## Owner goals

<!-- Owner: add goals here in plain words; the chief hands them to the right PM. -->

## Needs owner

<!-- Questions only the owner can answer. The ticket waits; nothing else does. Answer under the question. -->

## Running

<!-- agent id | kind (pm-audit / pm-plan / pm-review / builder / reviewer) | department | ticket | started -->

## Backlog

<!-- Per department. id | status (ready / in_progress / pm_review / fable_review / ci / done / blocked)
     | priority | title | files | depends_on | branch | PR, then the brief indented. -->

### ledger

### tax

### reporting

### firm

### ai

### frontend

### platform

## PR pipeline

<!-- PRs adopted as merge-ready or waiting on CI: #n | department | status | note -->

## Log
