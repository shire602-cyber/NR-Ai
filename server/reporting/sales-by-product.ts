/**
 * Sales by Product/Service (T-121). Net sales per product/service, tied to the ledger:
 *  - amount = the line's stored net_amount (after line and document discounts), integer fils; a
 *    legacy line without net_amount is repriced by computeSalesDocument (as posting does);
 *  - VAT per document equals the header invoices.vat_amount that computeVat201 and
 *    totalsForStoredDocument use: line VAT comes from readStoredInvoiceLineAmounts (classifySupply
 *    rates, margin-scheme rules) and any residual lands on the ordinary standard-rated line;
 *  - AED: each document converts per revenue bucket (supply role, cost centre, revenue account)
 *    exactly as buildRevenueLines posts it, then spreads to lines by largest remainder, so the
 *    total ties to P&L revenue; VAT converts once per document;
 *  - credit notes net against the same product (group key = product id, else the description
 *    without its "[Credit] " prefix; the label is the product's current name). A remaining-balance
 *    credit ("Remaining balance of <no>") is allocated across the original invoice's lines of the
 *    same tax treatment by their still-uncredited net (largest remainder); one that matches no
 *    line goes to the explicit "Unallocated credits" row (`unallocated: true`);
 *  - draft, void and cancelled documents are excluded, like the ledger.
 * Documents are read in keyset chunks and only the per-product totals are kept.
 */
import { and, asc, eq, gt, gte, inArray, lte, notInArray } from "drizzle-orm";
import { db, pool } from "../db";
import { invoiceLines, invoices, products } from "../../shared/schema";
import type { Invoice, InvoiceLine } from "../../shared/schema";
import { allocate, filsToNumber, mulRate, sumFils, toFils } from "../../shared/money";
import {
  computeSalesDocument,
  readStoredInvoiceLineAmounts,
  storedLineToTotalsInput,
} from "../services/document-totals.service";
import type { SupplyClassification } from "../../shared/vat-classification";
import { documentCurrency, loadBaseCurrency } from "../ledger/currency";

export interface SalesByProductRow {
  productService: string;
  /** True for the row that holds credits matching no product line. */
  unallocated?: boolean;
  invoiceCount: number;
  lineCount: number;
  quantity: number;
  amountAed: number;
  vatAed: number;
  averageUnitPriceAed: number;
  supplyTypes: string[];
}

export interface SalesByProductReport {
  rows: SalesByProductRow[];
  totals: {
    productServiceCount: number;
    invoiceCount: number;
    creditNoteCount: number;
    /** Foreign documents left out because their exchange rate is missing or not positive. */
    unconvertedDocumentCount: number;
    lineCount: number;
    quantity: number;
    amountAed: number;
    vatAed: number;
    topProductServiceShare: number;
  };
}

export const UNALLOCATED_CREDITS_LABEL = "Unallocated credits";
const UNALLOCATED_KEY = "unallocated";
const REMAINING_CREDIT_SOURCE = "remaining_credit";
const EXCLUDED_STATUSES = ["draft", "void", "cancelled"];
const CHUNK = 500;
const round2 = (n: number) => Math.round(n * 100) / 100;

interface Acc {
  label: string;
  productId: string | null;
  invoiceIds: Set<string>;
  lineCount: number;
  quantity: number;
  netFils: number;
  vatFils: number;
  supplyTypes: Set<string>;
}

interface DocLine {
  line: InvoiceLine;
  netFils: number;
  vatFils: number;
  classification: SupplyClassification;
  marginFils: number | null;
  /** Base-currency net still uncredited (set on an original invoice's lines). */
  baseNet?: number;
}

/** Per-line net/VAT (document currency, magnitudes) with the header VAT put back on the line. */
function documentLines(doc: Invoice, lines: InvoiceLine[]): DocLine[] {
  const stored = readStoredInvoiceLineAmounts(doc, lines);
  const legacy = stored.some((s) => s === null)
    ? computeSalesDocument(
        lines.map((l) =>
          storedLineToTotalsInput({
            ...l,
            quantity: Math.abs(Number(l.quantity)),
            unitPrice: Math.abs(Number(l.unitPrice)),
          })
        ),
        doc
      )
    : null;
  const out: DocLine[] = lines.map((line, i) => {
    const s = stored[i];
    if (s) return { line, ...s };
    const l = legacy!.lines[i];
    return {
      line,
      netFils: l.netFils,
      vatFils: l.vatFils,
      classification: l.classification,
      marginFils: l.marginFils,
    };
  });
  const residual = Math.abs(toFils(doc.vatAmount)) - sumFils(out.map((l) => l.vatFils));
  if (residual !== 0) {
    const target =
      out.find((l) => l.classification.chargedVatRate > 0 && l.marginFils === null) ??
      out.find((l) => l.classification.chargedVatRate > 0) ??
      // No taxable line: keep the header tie on the largest line rather than dropping it.
      out.reduce<DocLine | undefined>((m, l) => (!m || l.netFils > m.netFils ? l : m), undefined);
    if (target) target.vatFils += residual;
  }
  return out;
}

/** Spread `total` over `weights` (largest remainder); all-zero weights give zeros. */
function spread(total: number, weights: number[]): number[] {
  if (total === 0 || weights.every((w) => w === 0)) return weights.map(() => 0);
  return allocate(total, weights);
}

/** Base-currency net and VAT per line: per revenue bucket as posted, VAT once per document. */
function toBase(
  lines: DocLine[],
  rate: string,
  posted?: Map<string, number>
): Array<{ net: number; vat: number }> {
  if (rate === "1") return lines.map((l) => ({ net: l.netFils, vat: l.vatFils }));
  const net = lines.map(() => 0);
  const ccOf = (l: DocLine) => l.line.costCenterId ?? "";
  if (posted && [...posted.keys()].every((cc) => lines.some((l) => ccOf(l) === cc))) {
    // A credit note: the ledger converted it per revenue role (and a final credit clears each
    // leg's remaining base), so take the revenue base actually posted per cost centre.
    for (const [cc, fils] of posted) {
      const idx = lines.flatMap((l, i) => (ccOf(l) === cc ? [i] : []));
      const parts = spread(
        fils,
        idx.map((i) => lines[i].netFils)
      );
      idx.forEach((i, k) => (net[i] = parts[k]));
    }
  } else {
    convertByBucket(lines, rate, net);
  }
  const totalVat = sumFils(lines.map((l) => l.vatFils));
  const vat = spread(
    totalVat === 0 ? 0 : mulRate(totalVat, rate),
    lines.map((l) => l.vatFils)
  );
  return lines.map((_, i) => ({ net: net[i], vat: vat[i] }));
}

/** Invoices: convert per revenue bucket (role, cost centre, account) exactly as posted. */
function convertByBucket(lines: DocLine[], rate: string, net: number[]) {
  const buckets = new Map<string, number[]>();
  lines.forEach((l, i) => {
    const role = l.classification.revenueAccountRole;
    const account = role === "standard_sales" ? (l.line.revenueAccountId ?? "") : "";
    const key = `${role}|${l.line.costCenterId ?? ""}|${account}`;
    buckets.set(key, [...(buckets.get(key) ?? []), i]);
  });
  for (const idx of buckets.values()) {
    const sum = sumFils(idx.map((i) => lines[i].netFils));
    if (sum <= 0) continue;
    const parts = spread(
      mulRate(sum, rate),
      idx.map((i) => lines[i].netFils)
    );
    idx.forEach((i, k) => (net[i] = parts[k]));
  }
}

function normalise(description: string, credit: boolean): string {
  let text = description;
  if (credit) text = text.replace(/^\s*\[Credit\]\s*/, "");
  return text.trim().replace(/\s+/g, " ") || "Unlabeled item";
}

const lineKey = (line: InvoiceLine, credit: boolean) =>
  line.productId ? `p:${line.productId}` : `d:${normalise(line.description, credit)}`;

/** "1" for a base-currency document, its stored rate, or null when a foreign one has none. */
function docRate(doc: Invoice, baseCurrency: string): string | null {
  if (documentCurrency(doc.currency, baseCurrency) === baseCurrency) return "1";
  return Number(doc.exchangeRate) > 0 ? String(doc.exchangeRate) : null;
}

/** Foreign credit notes: the revenue base the ledger actually posted, per cost centre (fils). */
async function postedRevenue(companyId: string, ids: string[]) {
  const out = new Map<string, Map<string, number>>();
  if (!ids.length) return out;
  const res = await pool.query(
    `SELECT je.source_id::text AS id, COALESCE(jl.cost_center_id::text, '') AS cc,
            ROUND(SUM(jl.debit - jl.credit) * 100)::text AS fils
       FROM journal_entries je
       JOIN journal_lines jl ON jl.entry_id = je.id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.source = 'invoice' AND je.status = 'posted'
        AND je.source_id = ANY($2::uuid[]) AND a.type = 'income'
      GROUP BY 1, 2`,
    [companyId, ids]
  );
  for (const r of res.rows as Array<{ id: string; cc: string; fils: string }>) {
    if (Number(r.fils) === 0) continue;
    const m = out.get(r.id) ?? new Map<string, number>();
    m.set(r.cc, Number(r.fils));
    out.set(r.id, m);
  }
  return out;
}

export async function salesByProductService(
  companyId: string,
  range: { from?: Date; to?: Date }
): Promise<SalesByProductReport> {
  const baseCurrency = await loadBaseCurrency(companyId);
  const groups = new Map<string, Acc>();
  const productNames = new Map<string, string>();
  let invoiceCount = 0;
  let creditNoteCount = 0;
  let lineCount = 0;
  let unconvertedCount = 0;

  const acc = (key: string, label: string, productId: string | null): Acc => {
    let a = groups.get(key);
    if (!a) {
      a = {
        label,
        productId,
        invoiceIds: new Set(),
        lineCount: 0,
        quantity: 0,
        netFils: 0,
        vatFils: 0,
        supplyTypes: new Set(),
      };
      groups.set(key, a);
    }
    return a;
  };

  /** Net and VAT of an original invoice's lines still uncredited by lines-mode credit notes. */
  async function remainingTargets(originalIds: string[]) {
    const originals = await db
      .select()
      .from(invoices)
      .where(and(eq(invoices.companyId, companyId), inArray(invoices.id, originalIds)));
    const origLines = await db
      .select()
      .from(invoiceLines)
      .where(inArray(invoiceLines.invoiceId, originalIds));
    const credits = await db
      .select()
      .from(invoices)
      .where(
        and(
          eq(invoices.companyId, companyId),
          eq(invoices.invoiceType, "credit_note"),
          inArray(invoices.originalInvoiceId, originalIds),
          notInArray(invoices.status, EXCLUDED_STATUSES)
        )
      );
    const lineModeIds = credits
      .filter((c) => c.source !== REMAINING_CREDIT_SOURCE)
      .map((c) => c.id);
    const creditLines = lineModeIds.length
      ? await db.select().from(invoiceLines).where(inArray(invoiceLines.invoiceId, lineModeIds))
      : [];
    const out = new Map<string, DocLine[]>();
    const foreignCreditIds = credits
      .filter((c) => c.source !== REMAINING_CREDIT_SOURCE)
      .filter((c) => (docRate(c, baseCurrency) ?? "1") !== "1")
      .map((c) => c.id);
    const posted = await postedRevenue(companyId, foreignCreditIds);
    for (const doc of originals) {
      const lines = documentLines(
        doc,
        origLines.filter((l) => l.invoiceId === doc.id)
      );
      const base = toBase(lines, docRate(doc, baseCurrency) ?? "1");
      lines.forEach((l, i) => (l.baseNet = base[i].net));
      out.set(doc.id, lines);
    }
    for (const credit of credits) {
      if (credit.source === REMAINING_CREDIT_SOURCE) continue;
      const targets = out.get(credit.originalInvoiceId ?? "");
      if (!targets) continue;
      const mine = documentLines(
        credit,
        creditLines.filter((l) => l.invoiceId === credit.id)
      );
      const creditBase = toBase(mine, docRate(credit, baseCurrency) ?? "1", posted.get(credit.id));
      mine.forEach((c, ci) => {
        let left = c.netFils;
        for (const t of targets) {
          if (left <= 0) break;
          if (lineKey(t.line, false) !== lineKey(c.line, true)) continue;
          const take = Math.min(left, t.netFils);
          const baseTake =
            take === c.netFils
              ? creditBase[ci].net
              : Math.round((creditBase[ci].net * take) / c.netFils);
          t.netFils -= take;
          t.baseNet = Math.max(0, (t.baseNet ?? 0) - baseTake);
          left -= take;
        }
      });
    }
    return out;
  }

  let cursor = "";
  for (;;) {
    const docs: Invoice[] = await db
      .select()
      .from(invoices)
      .where(
        and(
          eq(invoices.companyId, companyId),
          notInArray(invoices.status, EXCLUDED_STATUSES),
          range.from ? gte(invoices.date, range.from) : undefined,
          range.to ? lte(invoices.date, range.to) : undefined,
          cursor ? gt(invoices.id, cursor) : undefined
        )
      )
      .orderBy(asc(invoices.id))
      .limit(CHUNK);
    if (!docs.length) break;
    cursor = docs[docs.length - 1].id;
    const lineRows = await db
      .select()
      .from(invoiceLines)
      .where(
        inArray(
          invoiceLines.invoiceId,
          docs.map((d) => d.id)
        )
      );
    const productIds = [...new Set(lineRows.map((l) => l.productId).filter(Boolean) as string[])];
    const missing = productIds.filter((id) => !productNames.has(id));
    if (missing.length) {
      const named = await db
        .select({ id: products.id, name: products.name })
        .from(products)
        .where(and(eq(products.companyId, companyId), inArray(products.id, missing)));
      for (const p of named) productNames.set(p.id, p.name);
    }

    // Remaining-balance credits need their originals' lines (also outside this period).
    const remaining = docs.filter(
      (d) => d.source === REMAINING_CREDIT_SOURCE && d.originalInvoiceId
    );
    const targets = remaining.length
      ? await remainingTargets([...new Set(remaining.map((d) => d.originalInvoiceId as string))])
      : new Map<string, DocLine[]>();

    const postedByCredit = await postedRevenue(
      companyId,
      docs
        .filter((d) => d.invoiceType === "credit_note" && (docRate(d, baseCurrency) ?? "1") !== "1")
        .map((d) => d.id)
    );

    for (const doc of docs) {
      const credit = doc.invoiceType === "credit_note";
      const rate = docRate(doc, baseCurrency);
      if (rate === null) {
        // No usable rate: never report it 1:1; leave it out and count it.
        unconvertedCount += 1;
        continue;
      }
      const sign = credit ? -1 : 1;
      const lines = documentLines(
        doc,
        lineRows.filter((l) => l.invoiceId === doc.id)
      );
      lineCount += lines.length;
      if (credit) creditNoteCount += 1;
      else invoiceCount += 1;
      const base = toBase(lines, rate, postedByCredit.get(doc.id));
      const isRemaining = doc.source === REMAINING_CREDIT_SOURCE;
      const originalLines = isRemaining ? (targets.get(doc.originalInvoiceId ?? "") ?? []) : [];

      lines.forEach((l, i) => {
        const supply = l.classification.supplyType;
        if (isRemaining) {
          const treatment = (x: DocLine) =>
            x.classification.supplyType === supply &&
            (x.marginFils !== null) === (l.marginFils !== null);
          const candidates = originalLines.filter(treatment);
          const weights = candidates.map((c) => (rate !== "1" ? (c.baseNet ?? 0) : c.netFils));
          const fallback = weights.every((w) => w === 0) ? candidates.map(() => 1) : weights;
          if (!candidates.length) {
            const a = acc(UNALLOCATED_KEY, UNALLOCATED_CREDITS_LABEL, null);
            a.netFils -= base[i].net;
            a.vatFils -= base[i].vat;
            a.supplyTypes.add(supply);
            return;
          }
          const nets = spread(base[i].net, fallback);
          const vats = spread(base[i].vat, fallback);
          candidates.forEach((c, k) => {
            const key = lineKey(c.line, false);
            const label = c.line.productId
              ? (productNames.get(c.line.productId) ?? normalise(c.line.description, false))
              : normalise(c.line.description, false);
            const a = acc(key, label, c.line.productId);
            a.netFils -= nets[k];
            a.vatFils -= vats[k];
            a.supplyTypes.add(supply);
          });
          return;
        }
        const key = lineKey(l.line, credit);
        const label = l.line.productId
          ? (productNames.get(l.line.productId) ?? normalise(l.line.description, credit))
          : normalise(l.line.description, credit);
        const a = acc(key, label, l.line.productId);
        if (!credit) a.invoiceIds.add(doc.id);
        a.lineCount += 1;
        a.quantity += sign * Math.abs(Number(l.line.quantity) || 0);
        a.netFils += sign * base[i].net;
        a.vatFils += sign * base[i].vat;
        a.supplyTypes.add(l.line.vatSupplyType ?? supply);
      });
    }
    if (docs.length < CHUNK) break;
  }

  const rows: SalesByProductRow[] = [...groups.entries()]
    .map(([key, a]) => {
      const amount = filsToNumber(a.netFils);
      return {
        productService: a.label,
        ...(key === UNALLOCATED_KEY ? { unallocated: true } : {}),
        invoiceCount: a.invoiceIds.size,
        lineCount: a.lineCount,
        quantity: round2(a.quantity),
        amountAed: amount,
        vatAed: filsToNumber(a.vatFils),
        averageUnitPriceAed: a.quantity > 0 ? round2(amount / a.quantity) : 0,
        supplyTypes: [...a.supplyTypes].sort(),
      };
    })
    .sort((a, b) => b.amountAed - a.amountAed || a.productService.localeCompare(b.productService));

  const totalFils = sumFils([...groups.values()].map((a) => a.netFils));
  const totalAmount = filsToNumber(totalFils);
  return {
    rows,
    totals: {
      productServiceCount: rows.length,
      invoiceCount,
      creditNoteCount,
      lineCount,
      unconvertedDocumentCount: unconvertedCount,
      quantity: round2(rows.reduce((s, r) => s + r.quantity, 0)),
      amountAed: totalAmount,
      vatAed: filsToNumber(sumFils([...groups.values()].map((a) => a.vatFils))),
      topProductServiceShare:
        totalAmount > 0 && rows[0] ? round2((rows[0].amountAed / totalAmount) * 100) : 0,
    },
  };
}
