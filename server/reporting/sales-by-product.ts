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
import { accounts, invoiceLines, invoices, products } from "../../shared/schema";
import type { Invoice, InvoiceLine } from "../../shared/schema";
import { allocate, filsToNumber, mulRate, sumFils, toFils } from "../../shared/money";
import {
  computeSalesDocument,
  readStoredInvoiceLineAmounts,
  storedLineToTotalsInput,
} from "../services/document-totals.service";
import {
  REVENUE_ACCOUNT_CODES,
  revenueRoleForCode,
  type RevenueAccountRole,
  type SupplyClassification,
} from "../../shared/vat-classification";
import { documentCurrency, loadBaseCurrency } from "../ledger/currency";
import { revenueLineHints } from "../services/invoice-posting.service";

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

export interface DocLine {
  line: InvoiceLine;
  netFils: number;
  vatFils: number;
  classification: SupplyClassification;
  marginFils: number | null;
  /** Income account the line posts to ("" = the role's default), from `revenueLineHints`. */
  accountId?: string;
  /**
   * The income account the stored line names (4010 read as the default, ""), which is all credit
   * posting sees: it does not resolve hints, so an unnamed credit line spreads over every leg.
   */
  namedAccountId?: string;
  /** Base-currency net still uncredited (set on an original invoice's lines). */
  baseNet?: number;
}

/** Effective income account per invoice-line id (absent = the role's default account). */
interface LineAccounts {
  byLine: Map<string, string>;
  namedByLine: Map<string, string>;
}

/** The company's default sales account (4010), looked up once per report. */
async function standardAccountId(companyId: string): Promise<string | null> {
  const [standard] = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(
      and(
        eq(accounts.companyId, companyId),
        eq(accounts.code, REVENUE_ACCOUNT_CODES.standard_sales)
      )
    );
  return standard?.id ?? null;
}

/**
 * The account each line posts to, resolved by posting's own `revenueLineHints` (explicit active
 * income account, else Service Revenue for service/unlinked lines, else the default). This is what
 * invoice posting uses (it buckets and rounds per account). Credit posting reads the stored
 * `revenueAccountId` instead, so `namedByLine` keeps that for credit lines.
 */
async function lineAccounts(
  companyId: string,
  rows: InvoiceLine[],
  standardId: string | null
): Promise<LineAccounts> {
  const out: LineAccounts = { byLine: new Map(), namedByLine: new Map() };
  if (!rows.length) return out;
  const hints = await revenueLineHints(db, companyId, rows);
  rows.forEach((r, i) => {
    const id = hints[i]?.revenueAccountId;
    if (id) out.byLine.set(r.id, id);
    if (r.revenueAccountId && r.revenueAccountId !== standardId) {
      out.namedByLine.set(r.id, r.revenueAccountId);
    }
  });
  return out;
}

/** Per-line net/VAT (document currency, magnitudes) with the header VAT put back on the line. */
function documentLines(doc: Invoice, lines: InvoiceLine[], acct: LineAccounts): DocLine[] {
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
    const account = {
      accountId: acct.byLine.get(line.id) ?? "",
      namedAccountId: acct.namedByLine.get(line.id) ?? "",
    };
    if (s) return { line, ...s, ...account };
    const l = legacy!.lines[i];
    return {
      line,
      netFils: l.netFils,
      vatFils: l.vatFils,
      classification: l.classification,
      marginFils: l.marginFils,
      ...account,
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

/**
 * Posted revenue of a credit note: base fils per revenue role, then per bucket (cost centre and
 * income account, see `bucketKey`). A posted credit that booked no income is an empty map.
 */
export type PostedRevenue = Map<RevenueAccountRole, Map<string, number>>;

/** Cost centre ("" = none) and income account ("" = the role's default) of a revenue bucket. */
export const bucketKey = (costCenterId: string, accountId: string) =>
  `${costCenterId}|${accountId}`;

/**
 * The income account a line posts to, as posting resolves it (`revenueLineHints`): only standard
 * sales can name one, and "" is the role's default account (goods).
 */
const lineAccount = (l: DocLine) =>
  l.classification.revenueAccountRole === "standard_sales" ? (l.accountId ?? "") : "";

/** The bucket posting books a line in (invoice side: one journal line, one rounding). */
const lineBucket = (l: DocLine) => bucketKey(l.line.costCenterId ?? "", lineAccount(l));

const centreOf = (key: string) => key.slice(0, key.indexOf("|"));

/**
 * Spread a credit note's posted revenue base over its lines. Credit posting reads the stored lines
 * (not the invoice's resolved hints) and unnamed lines draw on every same-role leg in their centre
 * (all legs when they have none), so placement is conservative (`placeShares`): a named line takes
 * its account's bucket only when no unnamed line shares its centre, unnamed lines share their
 * centre's posted total only when no unnamed line lacks a centre and no named bucket there was
 * skipped. Per revenue role; otherwise (and when a line or bucket cannot be placed: a
 * remaining-balance credit has no centres, the ledger's role differs from the line's) the role's
 * posted total goes over all its lines by net. A posted entry is never replaced by a
 * recomputed conversion; one that booked no income leaves every line at zero.
 */
export function spreadPosted(lines: DocLine[], posted: PostedRevenue, net: number[]) {
  const roleOf = (l: DocLine) => l.classification.revenueAccountRole;
  const lineRoles = new Set(lines.filter((l) => l.netFils > 0).map(roleOf));
  const postedRoles = new Set([...posted.keys()]);
  const aligned =
    [...postedRoles].every((r) => lineRoles.has(r)) &&
    [...lineRoles].every((r) => postedRoles.has(r));
  const groups: Array<{ idx: number[]; byBucket: Map<string, number> | null; total: number }> =
    aligned
      ? [...posted].map(([role, byBucket]) => ({
          idx: lines.flatMap((l, i) => (roleOf(l) === role ? [i] : [])),
          byBucket,
          total: sumFils([...byBucket.values()]),
        }))
      : [
          {
            idx: lines.map((_, i) => i),
            byBucket: null,
            total: sumFils([...posted.values()].flatMap((m) => [...m.values()])),
          },
        ];
  const centre = (i: number) => lines[i].line.costCenterId ?? "";
  for (const { idx, byBucket, total } of groups) {
    const shares = byBucket ? placeShares(lines, idx, byBucket, centre) : null;
    if (shares) {
      for (const { fils, members } of shares) {
        const parts = spread(
          fils,
          members.map((i) => lines[i].netFils)
        );
        members.forEach((i, k) => (net[i] = parts[k]));
      }
    } else {
      const parts = spread(
        total,
        idx.map((i) => lines[i].netFils)
      );
      idx.forEach((i, k) => (net[i] = parts[k]));
    }
  }
}

/**
 * Posted fils with the lines that share them, or null when the role's posted total must be spread
 * over all its lines by net. Credit posting lets an unnamed line draw on every same-role leg in its
 * cost centre (or every leg when it has none), including legs named lines also claimed, so a
 * placement is only trusted when no draw can overlap: a named line claims its account's bucket only
 * if no unnamed line shares its centre, and unnamed lines share a centre's pool only if none of the
 * role's unnamed lines has no centre and no named bucket there was skipped. A named line with no
 * centre draws its account's legs in every centre, so it is never claimed when its account also
 * appears in a centre (on a line or a posted bucket). Anything else is null.
 */
function placeShares(
  lines: DocLine[],
  idx: number[],
  byBucket: Map<string, number>,
  centre: (i: number) => string
): Array<{ fils: number; members: number[] }> | null {
  const live = idx.filter((i) => lines[i].netFils > 0);
  const unclaimed = new Map(byBucket);
  const shares: Array<{ fils: number; members: number[] }> = [];
  const named = new Map<string, number[]>();
  const withCentre = new Map<string, number[]>();
  for (const i of live) {
    const account =
      lines[i].classification.revenueAccountRole === "standard_sales"
        ? (lines[i].namedAccountId ?? "")
        : "";
    if (account) {
      const key = bucketKey(centre(i), account);
      named.set(key, [...(named.get(key) ?? []), i]);
    } else if (centre(i) === "") {
      // An unnamed line with no centre draws on every leg: nothing can be placed safely.
      return null;
    } else {
      withCentre.set(centre(i), [...(withCentre.get(centre(i)) ?? []), i]);
    }
  }
  for (const [key, members] of named) {
    // Rule 1: an unnamed line in the same centre could also draw on this leg.
    if (!byBucket.has(key) || withCentre.has(centreOf(key))) return null;
    // A named no-centre line also draws its account's legs in every centre: when one account is
    // posted both with and without a centre, none of its buckets can be told apart.
    const account = key.slice(key.indexOf("|") + 1);
    const scopes = new Set(
      [...byBucket.keys(), ...named.keys()]
        .filter((k) => k.slice(k.indexOf("|") + 1) === account)
        .map((k) => centreOf(k) === "")
    );
    if (scopes.size > 1) return null;
    shares.push({ fils: byBucket.get(key) ?? 0, members });
    unclaimed.delete(key);
  }
  for (const [cc, members] of withCentre) {
    const keys = [...unclaimed.keys()].filter((k) => centreOf(k) === cc);
    if (!keys.length) return null;
    shares.push({ fils: sumFils(keys.map((k) => unclaimed.get(k) ?? 0)), members });
    for (const k of keys) unclaimed.delete(k);
  }
  return unclaimed.size ? null : shares;
}

/** Base-currency net and VAT per line: as posted for a credit note, else per revenue bucket. */
function toBase(
  lines: DocLine[],
  rate: string,
  posted?: PostedRevenue
): Array<{ net: number; vat: number }> {
  if (rate === "1") return lines.map((l) => ({ net: l.netFils, vat: l.vatFils }));
  const net = lines.map(() => 0);
  if (posted) spreadPosted(lines, posted, net);
  else convertByBucket(lines, rate, net);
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
    const key = `${l.classification.revenueAccountRole}|${lineBucket(l)}`;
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

/**
 * Foreign credit notes: the revenue base the ledger actually posted, per role, cost centre and
 * income account. Every credit with a posted entry is in the result, so one that booked no income
 * is an empty map (it must not fall back to a recomputed conversion).
 */
export async function postedRevenue(companyId: string, ids: string[]) {
  const out = new Map<string, PostedRevenue>();
  if (!ids.length) return out;
  const res = await pool.query(
    `SELECT je.source_id::text AS id, a.id::text AS account_id, a.code AS code, a.is_system_account AS sys,
            COALESCE(jl.cost_center_id::text, '') AS cc,
            ROUND(SUM(jl.debit - jl.credit) * 100)::text AS fils
       FROM journal_entries je
       LEFT JOIN (journal_lines jl JOIN accounts a ON a.id = jl.account_id AND a.type = 'income'
                                                AND jl.line_key IS DISTINCT FROM 'realisedFxGain')
              ON jl.entry_id = je.id
      WHERE je.company_id = $1 AND je.source = 'invoice' AND je.status = 'posted'
        AND je.entry_kind <> 'reversal' AND je.reversed_by_entry_id IS NULL
        AND je.source_id = ANY($2::uuid[])
      GROUP BY 1, 2, 3, 4, 5`,
    [companyId, ids]
  );
  for (const r of res.rows as Array<{
    id: string;
    account_id: string | null;
    code: string | null;
    sys: boolean | null;
    cc: string;
    fils: string | null;
  }>) {
    const byRole = out.get(r.id) ?? new Map<RevenueAccountRole, Map<string, number>>();
    out.set(r.id, byRole);
    const fils = Number(r.fils ?? 0);
    if (r.code === null || r.account_id === null || fils === 0) continue;
    const role = revenueRoleForCode(r.code, r.sys === true);
    // The default standard account is the line's unnamed one ("" in lineAccount).
    const account =
      role === "standard_sales" && r.code !== REVENUE_ACCOUNT_CODES.standard_sales
        ? r.account_id
        : "";
    const key = bucketKey(r.cc, account);
    const byBucket = byRole.get(role) ?? new Map<string, number>();
    byBucket.set(key, (byBucket.get(key) ?? 0) + fils);
    byRole.set(role, byBucket);
  }
  return out;
}

export async function salesByProductService(
  companyId: string,
  range: { from?: Date; to?: Date }
): Promise<SalesByProductReport> {
  const baseCurrency = await loadBaseCurrency(companyId);
  const standardId = await standardAccountId(companyId);
  // Issued foreign documents with no usable rate (any date: their credits are excluded too).
  const unratedRows = await pool.query(
    `SELECT id::text AS id FROM invoices
      WHERE company_id = $1 AND status NOT IN ('draft', 'void', 'cancelled')
        AND upper(btrim(COALESCE(NULLIF(btrim(currency), ''), $2))) <> $2
        AND NOT (exchange_rate > 0)`,
    [companyId, baseCurrency]
  );
  const unrated = new Set((unratedRows.rows as Array<{ id: string }>).map((r) => r.id));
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
    const credits = (
      await db
        .select()
        .from(invoices)
        .where(
          and(
            eq(invoices.companyId, companyId),
            eq(invoices.invoiceType, "credit_note"),
            inArray(invoices.originalInvoiceId, originalIds),
            notInArray(invoices.status, EXCLUDED_STATUSES)
          )
        )
    )
      // A credit with no usable rate is left out of the report, so it takes nothing off the lines.
      .filter((c) => docRate(c, baseCurrency) !== null);
    const lineModeIds = credits
      .filter((c) => c.source !== REMAINING_CREDIT_SOURCE)
      .map((c) => c.id);
    const creditLines = lineModeIds.length
      ? await db.select().from(invoiceLines).where(inArray(invoiceLines.invoiceId, lineModeIds))
      : [];
    const acct = await lineAccounts(companyId, [...origLines, ...creditLines], standardId);
    const out = new Map<string, DocLine[]>();
    const foreignCreditIds = credits
      .filter((c) => c.source !== REMAINING_CREDIT_SOURCE)
      .filter((c) => (docRate(c, baseCurrency) ?? "1") !== "1")
      .map((c) => c.id);
    const posted = await postedRevenue(companyId, foreignCreditIds);
    for (const doc of originals) {
      const lines = documentLines(
        doc,
        origLines.filter((l) => l.invoiceId === doc.id),
        acct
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
        creditLines.filter((l) => l.invoiceId === credit.id),
        acct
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
    const acct = await lineAccounts(companyId, lineRows, standardId);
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
      if (
        rate === null ||
        (credit && doc.originalInvoiceId && unrated.has(doc.originalInvoiceId))
      ) {
        // No usable rate (or a credit of such a document): never report it 1:1; leave it out and
        // count it, so no credit produces a negative row for sales the report does not show.
        unconvertedCount += 1;
        continue;
      }
      const sign = credit ? -1 : 1;
      const lines = documentLines(
        doc,
        lineRows.filter((l) => l.invoiceId === doc.id),
        acct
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
