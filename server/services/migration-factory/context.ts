/**
 * B3 migration factory: row state against the company's books.
 *
 * `loadRefContext` reads the lookups once (accounts, parties, existing document numbers, products,
 * keys the company already posted); `deriveRowStates` is a pure function of those lookups and the
 * stored rows. A row with an error is `unresolved` until the customer resolves or excludes it; a
 * row whose import key was already posted by an earlier batch is a `duplicate` and is skipped.
 */
import { pq, type Queryable } from "../connectors/pq";
import { controlAccountsAmong } from "../../ledger/control-accounts";
import type {
  MigrationResolutionAction,
  MigrationRowStatus,
} from "../../../shared/migration-factory";
import { importKeyOf, type RowIssue } from "./csv";
import type { ControlKind } from "./controls";

export interface RefContext {
  companyId: string;
  cutOverDate: string;
  today: string;
  accounts: Map<string, { id: string; active: boolean; subType: string | null }>;
  customers: Set<string>;
  vendors: Set<string>;
  invoiceNumbers: Set<string>;
  billNumbers: Set<string>;
  products: Map<string, { id: string; stocked: boolean; hasStock: boolean }>;
  /** Import keys of rows another batch (or this one, once posted) already posted. */
  postedKeys: ReadonlySet<string>;
  /** Control ledger of each account code (A/R, A/P, inventory). */
  kindOfCode: Map<string, ControlKind>;
}

export interface WorkRow {
  id: string;
  fileType: string;
  rowNo: number;
  importKey: string;
  naturalKey: string;
  status: MigrationRowStatus;
  data: Record<string, unknown>;
  errors: RowIssue[];
  resolution: { choice: MigrationResolutionAction; accountCode?: string; auto?: string } | null;
}

const lower = (v: unknown) =>
  String(v ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");

export async function loadRefContext(
  companyId: string,
  cutOverDate: string,
  today: string,
  postedKeys: ReadonlySet<string>,
  q?: Queryable
): Promise<RefContext> {
  const [accts, customers, vendors, invoices, bills, products] = await Promise.all([
    pq<{
      id: string;
      code: string;
      is_active: boolean;
      is_archived: boolean;
      sub_type: string | null;
    }>(
      `SELECT id, code, is_active, is_archived, sub_type FROM accounts WHERE company_id = $1`,
      [companyId],
      q
    ),
    pq<{ n: string }>(
      `SELECT lower(trim(name)) AS n FROM customer_contacts WHERE company_id = $1`,
      [companyId],
      q
    ),
    pq<{ n: string }>(
      `SELECT lower(trim(name)) AS n FROM vendors WHERE company_id = $1`,
      [companyId],
      q
    ),
    pq<{ n: string }>(
      `SELECT lower(trim(number)) AS n FROM invoices WHERE company_id = $1`,
      [companyId],
      q
    ),
    pq<{ n: string }>(
      `SELECT lower(trim(COALESCE(origin_ref, bill_number))) AS n FROM vendor_bills
        WHERE company_id = $1 AND NOT (status = 'void' AND origin = 'import')`,
      [companyId],
      q
    ),
    pq<{
      id: string;
      sku: string | null;
      product_type: string;
      track_inventory: boolean | null;
      current_stock: number;
      stock_value: string | null;
    }>(
      `SELECT id, sku, product_type, track_inventory, current_stock, stock_value
         FROM products WHERE company_id = $1 AND sku IS NOT NULL`,
      [companyId],
      q
    ),
  ]);
  const accounts = new Map(
    accts.rows.map((a) => [
      a.code,
      { id: a.id, active: a.is_active && !a.is_archived, subType: a.sub_type },
    ])
  );
  const hits = await controlAccountsAmong(
    companyId,
    accts.rows.map((a) => a.id)
  );
  const idToCode = new Map(accts.rows.map((a) => [a.id, a.code]));
  const kindOfCode = new Map<string, ControlKind>();
  for (const h of hits) {
    const code = idToCode.get(h.accountId);
    if (code && (h.ledger === "receivables" || h.ledger === "payables" || h.ledger === "inventory"))
      kindOfCode.set(code, h.ledger);
  }
  return {
    companyId,
    cutOverDate,
    today,
    accounts,
    customers: new Set(customers.rows.map((r) => r.n)),
    vendors: new Set(vendors.rows.map((r) => r.n)),
    invoiceNumbers: new Set(invoices.rows.map((r) => r.n)),
    billNumbers: new Set(bills.rows.map((r) => r.n)),
    products: new Map(
      products.rows.map((p) => [
        lower(p.sku),
        {
          id: p.id,
          stocked: p.product_type === "inventory" && p.track_inventory !== false,
          hasStock:
            Number(p.current_stock) !== 0 || Math.round(Number(p.stock_value ?? 0) * 100) !== 0,
        },
      ])
    ),
    postedKeys,
    kindOfCode,
  };
}

export interface DerivedState {
  id: string;
  status: MigrationRowStatus;
  errors: RowIssue[];
}

/** The account code a trial balance row posts to (a resolution may remap it). */
export const effectiveAccountCode = (r: Pick<WorkRow, "data" | "resolution">): string =>
  r.resolution?.choice === "map_account" && r.resolution.accountCode
    ? r.resolution.accountCode
    : String(r.data.accountCode ?? "");

/**
 * Status and errors of every row that has not been posted. Parse errors (stage "parse") are kept;
 * context errors are recomputed. Pure: the same rows and lookups always give the same answer.
 */
export function deriveRowStates(ctx: RefContext, rows: readonly WorkRow[]): DerivedState[] {
  const out: DerivedState[] = [];
  const live = (r: WorkRow) => r.status !== "excluded" && r.resolution?.choice !== "exclude";

  // Invoices of this batch by number, for the payments file.
  const invoiceRows = new Map<string, WorkRow>();
  for (const r of rows) {
    if (r.fileType === "open_invoices" && live(r)) invoiceRows.set(lower(r.data.invoiceNumber), r);
  }
  const postedInvoice = (number: string) =>
    ctx.postedKeys.has(importKeyOf(ctx.companyId, "open_invoices", lower(number)));
  const prePaid = new Map<string, number>();
  const postPaid = new Map<string, number>();
  for (const r of rows) {
    if (r.fileType !== "invoice_payments" || !live(r)) continue;
    const n = lower(r.data.invoiceNumber);
    const map = String(r.data.paymentDate ?? "") > ctx.cutOverDate ? postPaid : prePaid;
    map.set(n, (map.get(n) ?? 0) + Number(r.data.amountFils ?? 0));
  }

  for (const r of rows) {
    if (r.status === "posted" || r.status === "reversed") continue;
    if (r.resolution?.choice === "exclude" || r.status === "excluded") {
      out.push({ id: r.id, status: "excluded", errors: r.errors });
      continue;
    }
    const errors: RowIssue[] = r.errors.filter((e) => e.stage === "parse");
    const hasParseError = errors.length > 0;
    if (!hasParseError && ctx.postedKeys.has(r.importKey)) {
      out.push({ id: r.id, status: "duplicate", errors: [] });
      continue;
    }
    const ctxErr = (code: string, message: string, field?: string) =>
      errors.push({ code, message, field, stage: "context" });
    const d = r.data;
    switch (r.fileType) {
      case "trial_balance": {
        const code = effectiveAccountCode(r);
        const acct = ctx.accounts.get(code);
        if (!acct)
          ctxErr(
            "UNKNOWN_ACCOUNT",
            `Account ${code} is not in the chart of accounts`,
            "account_code"
          );
        else if (!acct.active)
          ctxErr("ACCOUNT_NOT_POSTABLE", `Account ${code} is inactive`, "account_code");
        break;
      }
      case "open_invoices": {
        const n = lower(d.invoiceNumber);
        if (!hasParseError) {
          if (!ctx.customers.has(lower(d.customerName)) && r.resolution?.choice !== "create_party")
            ctxErr("UNKNOWN_CUSTOMER", `No customer named ${d.customerName}`, "customer_name");
          if (ctx.invoiceNumbers.has(n))
            ctxErr(
              "DOCUMENT_EXISTS",
              `Invoice ${d.invoiceNumber} already exists`,
              "invoice_number"
            );
          if (String(d.invoiceDate ?? "") > ctx.cutOverDate)
            ctxErr(
              "DOCUMENT_AFTER_CUT_OVER",
              "The invoice is dated after the cut-over date",
              "invoice_date"
            );
          const pre = prePaid.get(n) ?? 0;
          const hasPayments = prePaid.has(n);
          if (hasPayments && Number(d.totalFils) - pre !== Number(d.outstandingFils))
            ctxErr(
              "PAYMENTS_DO_NOT_MATCH_TOTAL",
              "The total less the payments received by the cut-over date is not the outstanding amount",
              "amount_outstanding"
            );
        }
        break;
      }
      case "open_bills": {
        if (!hasParseError) {
          if (!ctx.vendors.has(lower(d.vendorName)) && r.resolution?.choice !== "create_party")
            ctxErr("UNKNOWN_VENDOR", `No vendor named ${d.vendorName}`, "vendor_name");
          if (ctx.billNumbers.has(lower(d.billNumber)))
            ctxErr("DOCUMENT_EXISTS", `Bill ${d.billNumber} already exists`, "bill_number");
          if (String(d.billDate ?? "") > ctx.cutOverDate)
            ctxErr(
              "DOCUMENT_AFTER_CUT_OVER",
              "The bill is dated after the cut-over date",
              "bill_date"
            );
        }
        break;
      }
      case "invoice_payments": {
        if (hasParseError) break;
        const n = lower(d.invoiceNumber);
        const inv = invoiceRows.get(n);
        if (!inv && !postedInvoice(String(d.invoiceNumber))) {
          ctxErr(
            "UNKNOWN_INVOICE",
            `No open invoice ${d.invoiceNumber} in this migration`,
            "invoice_number"
          );
        }
        const date = String(d.paymentDate ?? "");
        if (date > ctx.today)
          ctxErr("INVALID_DATE", "The payment date is in the future", "payment_date");
        if (inv && date < String(inv.data.invoiceDate ?? ""))
          ctxErr(
            "PAYMENT_BEFORE_INVOICE_DATE",
            "The payment is dated before the invoice",
            "payment_date"
          );
        if (d.paymentAccountCode) {
          const a = ctx.accounts.get(String(d.paymentAccountCode));
          if (!a || !a.active || (a.subType !== "cash" && a.subType !== "bank"))
            ctxErr(
              "PAYMENT_ACCOUNT_INVALID",
              `${d.paymentAccountCode} is not an active cash or bank account`,
              "payment_account_code"
            );
        }
        if (
          inv &&
          date > ctx.cutOverDate &&
          (postPaid.get(n) ?? 0) > Number(inv.data.outstandingFils ?? 0)
        )
          ctxErr(
            "PAYMENT_EXCEEDS_OUTSTANDING",
            "Payments after the cut-over exceed the outstanding amount",
            "amount"
          );
        break;
      }
      case "opening_stock": {
        if (hasParseError) break;
        const p = ctx.products.get(lower(d.sku));
        if (p && !p.stocked)
          ctxErr("PRODUCT_NOT_STOCKED", `${d.sku} is not a stocked product`, "item_sku");
        else if (p?.hasStock)
          ctxErr("PRODUCT_HAS_STOCK", `${d.sku} already has stock on hand`, "item_sku");
        break;
      }
    }
    out.push({ id: r.id, status: errors.length ? "unresolved" : "valid", errors });
  }
  return out;
}

/** Resolution actions a row's current errors allow (exclude is always allowed). */
export function allowedResolutions(errors: readonly RowIssue[]): MigrationResolutionAction[] {
  const codes = new Set(errors.map((e) => e.code));
  const out: MigrationResolutionAction[] = ["exclude"];
  const only = (...allowed: string[]) => [...codes].every((c) => allowed.includes(c));
  if (codes.size && only("UNKNOWN_CUSTOMER", "UNKNOWN_VENDOR")) out.unshift("create_party");
  if (codes.size && only("UNKNOWN_ACCOUNT")) out.unshift("map_account");
  return out;
}
