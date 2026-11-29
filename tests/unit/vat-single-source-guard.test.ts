// T-060: guard that no VAT figure is computed outside server/tax/.
//
// Why this is a source-inspection test and not a behaviour test (AGENTS.md): the rule is
// "VAT 201 comes only from computeVat201". A behaviour test can prove that one known caller
// returns the engine's number; it cannot prove that no future file in server/ re-derives a
// payable or VAT-due figure by summing header VAT columns (as the two removed in #325 and #332
// did, with max(0)). Only scanning the code finds a NEW violation, so the scan is the test.
//
// Two patterns are looked for in every server/**/*.ts file outside server/tax/:
//   1. SUM( / .reduce( / sumFils( applied to a VAT column (vat_amount, vatAmount, vatFils, ...).
//   2. A "net VAT / VAT payable / VAT due / net payable" identifier assigned from arithmetic
//      (a subtraction, Math.max, sum, reduce) or accumulated with += / -=.
// Matching is by pattern, not by line number. A file that legitimately matches goes in
// ALLOWED with a reason; a file that is a real violation goes in KNOWN_FINDINGS (it must shrink,
// never grow). A listed file that no longer matches fails the test, so stale entries are removed.
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const repo = resolve(__dirname, "../..");
const serverDir = join(repo, "server");

const VAT_COLUMN = String.raw`(?<![A-Za-z0-9])(?:vat_amount|vatAmount|vat_fils|vatFils|vat_total|vatTotal)\b`;
const AGGREGATE_VAT = new RegExp(
  String.raw`(?:\bsum\s*\(|\.reduce\s*\(|\bsumFils\s*\()[^;]{0,160}?${VAT_COLUMN}`,
  "gi"
);
const PAYABLE_NAME = String.raw`\b(?:netPayable|net_payable|vatNet\w*|netVat\w*|net_vat\w*|vatPayable|vat_payable|vatDue)\b`;
const PAYABLE_COMPUTED = new RegExp(
  String.raw`${PAYABLE_NAME}\s*(?:[-+]=|[:=]\s*[^;\n]*?(?:\s-\s|Math\.max|\.reduce\(|\bsum\())`,
  "i"
);

/** Drop full-line and block comments so prose about VAT payable never matches. */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .split("\n")
    .map((l) => (/^\s*\/\//.test(l) ? "" : l))
    .join("\n");
}

function scanSource(src: string): string[] {
  const code = stripComments(src);
  const hits: string[] = [];
  for (const m of code.matchAll(AGGREGATE_VAT))
    hits.push(`aggregate: ${m[0].replace(/\s+/g, " ")}`);
  for (const line of code.split("\n")) {
    if (PAYABLE_COMPUTED.test(line)) hits.push(`payable: ${line.trim()}`);
  }
  return hits;
}

function listTs(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...listTs(p));
    else if (e.name.endsWith(".ts") && !e.name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

function scanServer(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const file of listTs(serverDir)) {
    const rel = relative(repo, file).split("\\").join("/");
    if (rel.startsWith("server/tax/")) continue;
    const hits = scanSource(readFileSync(file, "utf8"));
    if (hits.length) found.set(rel, hits);
  }
  return found;
}

/** Legitimate matches: the figure is not a VAT payable / VAT due. File plus reason. */
const ALLOWED: Record<string, string> = {
  "server/services/bill-posting.service.ts":
    "Sums a bill's line VAT to build the posting legs and the vendor payable (subtotal only); no VAT-due figure.",
  "server/services/invoice-posting.service.ts":
    "Sums an invoice's line VAT (and a credit note's against its original) to build posting legs; no VAT-due figure.",
  "server/services/debit-note-vat.ts":
    "Splits one debit note's own line VAT into recoverable and non-recoverable shares; a document split, not a return.",
  "server/services/firm-value-ops.service.ts":
    "Evidence-pack counts and gross spend (output/input VAT 'represented'); the payable it shows is the stored vat_returns.payableTax.",
  "server/routes/analytics.routes.ts":
    "Gross spend per category (amount + VAT) for the analytics chart; not a VAT figure.",
  "server/services/customer-deposits.service.ts":
    "Sums VAT already reversed on one customer credit's allocations to split a deposit; ledger-side deposit accounting.",
  "server/services/document-totals.service.ts":
    "Computes an invoice/bill/receipt document's own header VAT from its lines; the engine reads these documents, not the reverse.",
  "server/services/receipt-posting.service.ts":
    "Validates that a receipt's VAT components add up to its header VAT before posting; no payable figure.",
  "server/routes/receipts.routes.ts":
    "Receipt header totals from the receipt's own lines on save; no payable figure.",
  "server/services/pdf-receipt.service.ts":
    "Footer totals of the exported receipts list (subtotal, VAT, amount); a list total, not a VAT due.",
  "server/services/vat-workpaper-export.service.ts":
    "Totals row of the workpaper export over approved rows, the same rows that feed the engine; not the Box 14 figure.",
  "server/services/dashboard-stats.service.ts":
    "Ledger widget: nets the VAT control-account balances (source 'ledger'); a balance read, not the VAT 201 return. PM to decide whether it should read the engine.",
  "server/services/cashflow-forecast.service.ts":
    "Cash forecast item from the current VAT account balance in the ledger; a balance read, not a return figure.",
};

/** Real violations found by T-060. Fix each one and delete the entry; never add to this list. */
const KNOWN_FINDINGS: Record<string, string> = {
  "server/services/evidence-center.service.ts":
    "FINDING: vatNetPayable falls back to vatOutputVat - vatInputVat when the engine's box14PayableTax is absent, and refundExposure re-derives a refund from output/input. Read the engine figure only (pm-tax).",
};

describe("VAT single source guard (T-060)", () => {
  const found = scanServer();

  it("finds no VAT sum or payable computation outside server/tax/ beyond the lists", () => {
    const unexpected = [...found.entries()]
      .filter(([file]) => !(file in ALLOWED) && !(file in KNOWN_FINDINGS))
      .map(([file, hits]) => `${file}\n    ${hits.join("\n    ")}`);
    expect(
      unexpected,
      "VAT 201 comes only from computeVat201 (server/tax/vat-engine.ts). Read the engine, or " +
        "add the file to ALLOWED with a reason if it is not a payable or VAT-due figure."
    ).toEqual([]);
  });

  it("has no stale entries in ALLOWED or KNOWN_FINDINGS", () => {
    const stale = [...Object.keys(ALLOWED), ...Object.keys(KNOWN_FINDINGS)].filter(
      (file) => !found.has(file)
    );
    expect(stale, "these files no longer match; remove them from the lists").toEqual([]);
  });

  describe("the scanner bites", () => {
    it("flags a SUM of header VAT", () => {
      expect(scanSource("SELECT SUM(vat_amount) AS due FROM invoices")).not.toEqual([]);
      expect(scanSource("rows.reduce((s, r) => s + r.vatAmount, 0)")).not.toEqual([]);
      expect(scanSource("sum(\n  invoices.vatAmount\n)")).not.toEqual([]);
    });
    it("flags a computed VAT payable", () => {
      expect(scanSource("const vatPayable = Math.max(output - input, 0);")).not.toEqual([]);
      expect(scanSource("const netVat = outputVat - inputVat;")).not.toEqual([]);
      expect(scanSource("vatNet += balance;")).not.toEqual([]);
    });
    it("ignores comments and plain reads of the engine figure", () => {
      expect(
        scanSource("// VAT payable is output minus input\nrow.vatPayable = b.box14PayableTax;")
      ).toEqual([]);
      expect(scanSource("/* sum(vat_amount) */ const x = 1;")).toEqual([]);
      expect(scanSource("const vatDueDate = periodEnd;")).toEqual([]);
    });
  });
});
