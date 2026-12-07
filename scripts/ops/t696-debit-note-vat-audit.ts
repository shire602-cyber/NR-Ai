#!/usr/bin/env -S npx tsx
// T-696 / T-697. Debit notes posted before T-615 by a company that is NOT VAT registered credited
// Input VAT 1050 instead of the cost lines. DEFAULT MODE IS READ ONLY.
//
// Usage:
//   DATABASE_URL=... npx tsx scripts/ops/t696-debit-note-vat-audit.ts [--company <id>] [--json-only]
//   DATABASE_URL=... npx tsx scripts/ops/t696-debit-note-vat-audit.ts --plan [--company <id>]
//   DATABASE_URL=... npx tsx scripts/ops/t696-debit-note-vat-audit.ts --apply --confirm-t696 \
//       --company <id> --actor <user-id> [--zero-recoverable]
//
// Read-only and --plan run inside a READ ONLY transaction that is rolled back. --apply writes only
// through the ledger kernel (one correcting entry per note, idempotent), needs --confirm-t696 and
// an explicit --company, and is for after the owner / tax adviser has agreed the plan. Section 2
// (T-697, "date-aware") only lists: a now-registered company's notes dated before its
// tax_registration_date are never applied by this script, nor are notes whose linked bill did
// recover VAT (section "bill_recovered"), reverse-charge notes or notes crediting a control /
// fixed-asset account; those print a plan for the adviser but are skipped by --apply.
// --zero-recoverable (opt-in) also sets vendor_debit_notes.recoverable_vat_amount = 0. See docs/release/T696-DEBIT-NOTE-VAT.md.
import { fromFils } from "../../shared/money";
import {
  AUDIT_SQL,
  findAffectedNotes,
  groupByCompany,
  planCorrection,
  type AuditNote,
  type Q,
} from "./t696-queries";

const args = process.argv.slice(2);
const has = (name: string) => args.includes(name);
const val = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] ?? null) : null;
};
const company = val("--company");
const actorArg = val("--actor");
const zeroRecoverable = has("--zero-recoverable");
const apply = has("--apply");
const plan = has("--plan");
const jsonOnly = has("--json-only");

if (has("--company") && (!company || company.startsWith("--"))) {
  console.error("--company needs a company id");
  process.exit(2);
}
if (apply && (!has("--confirm-t696") || !company)) {
  console.error("--apply needs --confirm-t696 and an explicit --company <id>");
  process.exit(2);
}
if (apply && plan) {
  console.error("choose one of --plan or --apply");
  process.exit(2);
}
const actor = actorArg ?? process.env.T696_ACTOR_ID ?? null;
if (apply && (!actor || actor.startsWith("--"))) {
  console.error("--apply needs --actor <user id> (or T696_ACTOR_ID): the user the entries post as");
  process.exit(2);
}
if (zeroRecoverable && !apply) {
  console.error("--zero-recoverable only applies together with --apply");
  process.exit(2);
}
if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required");
  process.exit(2);
}

const { pool, closePool } = await import("../../server/db");

const describe = (n: AuditNote) => ({
  noteId: n.noteId,
  billId: n.billId,
  number: n.number,
  noteDate: n.noteDate,
  entryId: n.entryId,
  vat1050Fils: n.vat1050Fils,
  vat1050Aed: fromFils(n.vat1050Fils),
  shouldHaveGoneTo: n.costLines.map((l) => `${l.code} ${l.name}`),
  reviewReason: n.reviewReason,
  vatAccounts: n.vatLines.map((l) => l.code),
});

const section = (notes: AuditNote[]) =>
  groupByCompany(notes).map((g) => ({
    companyId: g.companyId,
    companyName: g.companyName,
    noteCount: g.noteCount,
    total1050Fils: g.totalFils,
    total1050Aed: g.totalAed,
    notes: g.notes.map(describe),
  }));

try {
  if (!jsonOnly) {
    console.error(
      "-- SQL ($1 = company id or NULL, $2 = 'unregistered', 'bill_recovered' or 'dated'):"
    );
    console.error(AUDIT_SQL);
  }
  const client = await pool.connect();
  let unregistered: AuditNote[] = [];
  let dated: AuditNote[] = [];
  let billRecovered: AuditNote[] = [];
  try {
    await client.query("BEGIN READ ONLY");
    const q: Q = { query: (text, params) => client.query(text, params) };
    unregistered = await findAffectedNotes(q, "unregistered", company);
    billRecovered = await findAffectedNotes(q, "bill_recovered", company);
    dated = await findAffectedNotes(q, "dated", company);
    if (apply) {
      const member = await client.query(
        `SELECT 1 FROM company_users WHERE user_id = $1 AND company_id = $2 LIMIT 1`,
        [actor, company]
      );
      if (member.rows.length === 0) {
        console.error("--actor is not a member of --company (company_users): refusing to post");
        process.exitCode = 2;
        unregistered = [];
      }
    }
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }

  console.log(
    JSON.stringify(
      {
        t696NotRegistered: section(unregistered),
        billRecoveredVatReview: section(billRecovered),
        t697DateAware: section(dated),
        plans: plan || apply ? unregistered.map((n) => planCorrection(n)) : undefined,
      },
      null,
      2
    )
  );

  if (apply && process.exitCode !== 2) {
    const { applyCorrections } = await import("./t696-apply");
    const results = await applyCorrections(
      unregistered.map((n) => ({ note: n, plan: planCorrection(n) })),
      actor!,
      { zeroRecoverable }
    );
    console.log(JSON.stringify({ applied: results }, null, 2));
    if (results.some((r) => r.status === "failed")) process.exitCode = 1;
  } else if (!jsonOnly) {
    console.error("Nothing was written.");
  }
} finally {
  await closePool();
}
