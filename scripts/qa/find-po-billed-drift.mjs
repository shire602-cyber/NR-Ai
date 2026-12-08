#!/usr/bin/env node
// Read-only drift report for purchase_order_lines.quantity_billed (T-629).
//
// quantity_billed must equal the sum of the quantities of every bill line linked to the PO line
// whose bill is not rejected or void. Older code only incremented it, so rejected, voided, edited
// and manually linked bills left it wrong. Rows self-correct the next time a linked bill is
// touched (recomputePoBilledQuantity); this script lists the rows that differ today and never
// writes (READ ONLY transaction).
// Usage: DATABASE_URL=postgres://... node scripts/qa/find-po-billed-drift.mjs [--json] [--fail-on-findings]

import pg from "pg";
import { findingsExitCode } from "./fail-on-findings.mjs";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(2);
}
const asJson = process.argv.includes("--json");

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query("BEGIN READ ONLY");
  const drift = (
    await client.query(`
      SELECT po.company_id, po.id AS purchase_order_id, po.number, pol.id AS line_id,
             pol.quantity::text AS ordered, pol.quantity_billed::text AS stored,
             COALESCE(s.q, 0)::text AS recomputed
        FROM purchase_order_lines pol
        JOIN purchase_orders po ON po.id = pol.purchase_order_id
        LEFT JOIN (
          SELECT bli.purchase_order_line_id AS id, SUM(bli.quantity) AS q
            FROM bill_line_items bli
            JOIN vendor_bills vb ON vb.id = bli.bill_id
           WHERE bli.purchase_order_line_id IS NOT NULL AND vb.status NOT IN ('rejected', 'void')
           GROUP BY bli.purchase_order_line_id
        ) s ON s.id = pol.id
       WHERE pol.quantity_billed <> COALESCE(s.q, 0)
       ORDER BY po.company_id, po.number, pol.id`)
  ).rows;
  const report = {
    drift,
    note: "Dry run only. Nothing was changed. A row is corrected the next time a bill linked to the line is edited, submitted, voided, rejected or deleted, or the PO is converted to a bill (T-707).",
  };
  process.exitCode = findingsExitCode(process.argv, { drift }, "find-po-billed-drift");
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`PO lines with quantity_billed drift: ${drift.length}`);
    for (const r of drift)
      console.log(
        `- ${r.number} line ${r.line_id}: stored ${r.stored}, recomputed ${r.recomputed}`
      );
    console.log(report.note);
  }
  await client.query("ROLLBACK");
} finally {
  await client.end();
}
