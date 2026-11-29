# Team board

The chief of staff (`/chief`) is the only writer of this file, except `## Inbox`, `## Settings`
and `## Needs owner` answers, which the owner edits. Run one pass with `/chief`, or keep it going
with `/loop /chief`.

## Settings

- paused: no
- max_builders_per_pass: 3
- push: no
- fable_review: high-risk  <!-- high-risk = Fable 5.2 reviewer on ledger/tax/money/migration/tenancy/RBAC tickets; off = chief reviews alone -->

- base_branch: main

## Project managers

| Area      | Agent          | Covers                                                          |
| --------- | -------------- | --------------------------------------------------------------- |
| ledger    | `pm-ledger`    | ledger, VAT/CT, settlement, bank rec, FX, payroll, inventory    |
| reporting | `pm-reporting` | `server/reporting`, report render/delivery, Reports page        |
| frontend  | `pm-frontend`  | `client/` UI, en/ar i18n and RTL, public site, firm bundle      |
| platform  | `pm-platform`  | routes, RBAC, tenancy, schema/migrations, tests, CI, deploy     |

## Inbox

<!-- Owner: add one goal per line, plain words. Example:
- Bank reconciliation should suggest matches by amount and date within 3 days.
-->

## Needs owner

## Tickets

<!-- id | status (ready / in_progress / done / blocked) | area | title | files | depends_on | branch
     followed by the brief, indented. -->

## Log
