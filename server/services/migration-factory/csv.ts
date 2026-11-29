/**
 * B3 migration factory: pure CSV parse, column mapping, row validation and import keys.
 *
 * No database and no I/O, so every function is unit-tested directly
 * (tests/unit/b3-migration-factory.test.ts). Money is parsed to integer fils through
 * shared/money.ts; nothing here logs or returns more than the row it was given.
 *
 * Row numbers are spreadsheet rows (the header is row 1, the first data row is row 2).
 */
import { createHash } from "node:crypto";
import { parse } from "csv-parse/sync";
import { mulRate, tryToFils } from "../../../shared/money";
import {
  MIGRATION_FILE_SPECS,
  requiredFields,
  type ColumnSpec,
  type MigrationFileType,
} from "../../../shared/migration-factory";

export const MIGRATION_MAX_ROWS = 5000;
export const MIGRATION_MAX_CHARS = 900_000;

export interface RowIssue {
  code: string;
  field?: string;
  message: string;
  /** parse = found reading the file; context = found checking it against the books. */
  stage?: "parse" | "context";
}

export interface ParsedTable {
  headers: string[];
  rows: string[][];
  /** Set when the text could not be read as CSV at all (unclosed quote, ...). */
  error?: string;
}

/** Parse CSV text into a header row and data rows. Blank lines are dropped. */
export function parseCsvTable(text: string): ParsedTable {
  let all: string[][];
  try {
    all = parse(text, {
      bom: true,
      skip_empty_lines: true,
      relax_column_count: true,
      trim: true,
    }) as string[][];
  } catch {
    return { headers: [], rows: [], error: "The file is not valid CSV" };
  }
  const headerIdx = all.findIndex((r) => r.some((c) => c !== ""));
  if (headerIdx < 0) return { headers: [], rows: [], error: "The file is empty" };
  const rows = all.slice(headerIdx + 1).filter((r) => r.some((c) => c !== ""));
  return { headers: all[headerIdx], rows };
}

export const normHeader = (h: string): string => h.toLowerCase().replace(/[^a-z0-9]/g, "");

export interface MappingResult {
  /** Canonical field -> header used (absent when the field is unmapped). */
  mapping: Record<string, string>;
  /** Required canonical fields that no header matched. */
  missing: string[];
  /** Explicit mapping entries naming a header the file does not have. */
  invalid: string[];
  /** Headers of the file that no field uses. */
  unmapped: string[];
}

/**
 * Map the file's headers onto the canonical fields. An explicit mapping (saved template or the
 * request) wins; other fields match a header equal to the field name or one of its aliases once
 * both are lower-cased and stripped of punctuation.
 */
export function resolveMapping(
  type: MigrationFileType,
  headers: readonly string[],
  explicit: Record<string, string> = {}
): MappingResult {
  const spec = MIGRATION_FILE_SPECS[type];
  const mapping: Record<string, string> = {};
  const invalid: string[] = [];
  const used = new Set<string>();
  for (const c of spec.columns) {
    const wanted = explicit[c.field];
    if (wanted === undefined || wanted === "") continue;
    if (headers.includes(wanted)) {
      mapping[c.field] = wanted;
      used.add(wanted);
    } else invalid.push(c.field);
  }
  for (const c of spec.columns) {
    if (mapping[c.field] || invalid.includes(c.field)) continue;
    const names = new Set([normHeader(c.field), ...c.aliases.map(normHeader)]);
    const hit = headers.find((h) => !used.has(h) && names.has(normHeader(h)));
    if (hit) {
      mapping[c.field] = hit;
      used.add(hit);
    }
  }
  const missing = requiredFields(type).filter((f) => !mapping[f]);
  const unmapped = headers.filter((h) => !used.has(h));
  return { mapping, missing, invalid, unmapped };
}

// ─── Field parsers ───────────────────────────────────────────────────────────

const MONEY_TEXT = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;

/** Result of parsing an AED decimal string. */
export type MoneyParse = { fils: number } | { error: "INVALID_AMOUNT" | "NEGATIVE_AMOUNT" };

/** "1,234.50" / "1234.5" -> fils. More than 2 decimals, text or a sign other than none: error. */
export function parseMoneyFils(raw: string): MoneyParse {
  const s = raw.trim();
  if (/^-\s*\d/.test(s) || /^\(.*\)$/.test(s)) return { error: "NEGATIVE_AMOUNT" };
  if (!MONEY_TEXT.test(s)) return { error: "INVALID_AMOUNT" };
  const fils = tryToFils(s.replace(/,/g, ""));
  return fils === null ? { error: "INVALID_AMOUNT" } : { fils };
}

/** YYYY-MM-DD that is a real calendar date, else null. */
export function parseIsoDate(raw: string): string | null {
  const s = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00.000Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? null : s;
}

// ─── Row normalisation ───────────────────────────────────────────────────────

export interface NormalisedRow {
  rowNo: number;
  naturalKey: string;
  data: Record<string, unknown>;
  errors: RowIssue[];
  /** A row with nothing to import (a zero balance): excluded without needing a decision. */
  autoExcluded?: "ZERO_BALANCE";
}

const keyPart = (v: unknown): string =>
  String(v ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");

/** The normalised natural key text of a row (the part that identifies it across files). */
export function naturalKeyOf(type: MigrationFileType, data: Record<string, unknown>): string {
  switch (type) {
    case "trial_balance":
      return keyPart(data.accountCode);
    case "open_invoices":
      return keyPart(data.invoiceNumber);
    case "open_bills":
      return keyPart(data.billNumber);
    case "invoice_payments":
      return [
        keyPart(data.invoiceNumber),
        keyPart(data.paymentDate),
        String(data.amountFils ?? ""),
        keyPart(data.reference),
      ].join("|");
    case "opening_stock":
      return keyPart(data.sku);
  }
}

/** Deterministic import key: sha256 of company id, file type and natural key. */
export function importKeyOf(companyId: string, type: MigrationFileType, naturalKey: string) {
  return createHash("sha256").update(`${companyId}\u001f${type}\u001f${naturalKey}`).digest("hex");
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function cell(record: Record<string, string>, field: string): string {
  return (record[field] ?? "").trim();
}

function normaliseOne(
  type: MigrationFileType,
  record: Record<string, string>,
  rowNo: number
): NormalisedRow {
  const errors: RowIssue[] = [];
  const need = (field: string): string => {
    const v = cell(record, field);
    if (!v) errors.push({ code: "REQUIRED_VALUE_MISSING", field, message: `${field} is required` });
    return v;
  };
  const money = (field: string, required: boolean): number => {
    const v = required ? need(field) : cell(record, field);
    if (!v) return 0;
    const r = parseMoneyFils(v);
    if ("error" in r) {
      errors.push({ code: r.error, field, message: `${field} must be an AED amount like 1250.00` });
      return 0;
    }
    return r.fils;
  };
  const date = (field: string, required: boolean): string | null => {
    const v = required ? need(field) : cell(record, field);
    if (!v) return null;
    const d = parseIsoDate(v);
    if (!d) errors.push({ code: "INVALID_DATE", field, message: `${field} must be YYYY-MM-DD` });
    return d;
  };
  let data: Record<string, unknown>;
  let autoExcluded: NormalisedRow["autoExcluded"];
  switch (type) {
    case "trial_balance": {
      const debitFils = money("debit", false);
      const creditFils = money("credit", false);
      data = {
        accountCode: need("account_code"),
        accountName: cell(record, "account_name") || null,
        debitFils,
        creditFils,
      };
      if (debitFils > 0 && creditFils > 0) {
        errors.push({
          code: "DEBIT_AND_CREDIT",
          field: "debit",
          message: "A line has either a debit or a credit, not both",
        });
      }
      if (debitFils === 0 && creditFils === 0 && !errors.length) autoExcluded = "ZERO_BALANCE";
      break;
    }
    case "open_invoices":
    case "open_bills": {
      const isInvoice = type === "open_invoices";
      const number = need(isInvoice ? "invoice_number" : "bill_number");
      const party = need(isInvoice ? "customer_name" : "vendor_name");
      const docDate = date(isInvoice ? "invoice_date" : "bill_date", true);
      const dueDate = date("due_date", false);
      const totalFils = money("total", true);
      const outstandingFils = money("amount_outstanding", true);
      if (totalFils === 0 && !errors.some((e) => e.field === "total")) {
        errors.push({
          code: "INVALID_AMOUNT",
          field: "total",
          message: "The total must be more than zero",
        });
      }
      if (totalFils > 0 && outstandingFils > totalFils) {
        errors.push({
          code: "OUTSTANDING_EXCEEDS_TOTAL",
          field: "amount_outstanding",
          message: "The outstanding amount is more than the total",
        });
      }
      data = isInvoice
        ? { invoiceNumber: number, customerName: party, invoiceDate: docDate, dueDate }
        : { billNumber: number, vendorName: party, billDate: docDate, dueDate };
      Object.assign(data, { totalFils, outstandingFils });
      if (outstandingFils === 0 && !errors.length) autoExcluded = "ZERO_BALANCE";
      break;
    }
    case "invoice_payments": {
      const amountFils = money("amount", true);
      if (amountFils === 0 && !errors.some((e) => e.field === "amount")) {
        errors.push({
          code: "INVALID_AMOUNT",
          field: "amount",
          message: "The payment amount must be more than zero",
        });
      }
      data = {
        invoiceNumber: need("invoice_number"),
        paymentDate: date("payment_date", true),
        amountFils,
        paymentAccountCode: cell(record, "payment_account_code") || null,
        reference: cell(record, "reference") || null,
      };
      break;
    }
    case "opening_stock": {
      const qtyText = need("quantity");
      let quantity = 0;
      if (qtyText) {
        if (/^\d+$/.test(qtyText) && Number(qtyText) > 0) quantity = Number(qtyText);
        else
          errors.push({
            code: "INVALID_QUANTITY",
            field: "quantity",
            message: "Quantity must be a whole number above zero",
          });
      }
      const unitCostFils = money("unit_cost", true);
      data = {
        sku: need("item_sku"),
        name: need("item_name"),
        quantity,
        unitCostFils,
        valueFils: quantity > 0 ? mulRate(unitCostFils, quantity) : 0,
      };
      break;
    }
  }
  const row: NormalisedRow = { rowNo, naturalKey: naturalKeyOf(type, data), data, errors };
  if (autoExcluded) row.autoExcluded = autoExcluded;
  return row;
}

/**
 * Map every data row onto the canonical fields and validate it in isolation. A natural key
 * that appears twice in the file marks the later rows `DUPLICATE_KEY`.
 */
export function normaliseRows(
  type: MigrationFileType,
  headers: readonly string[],
  rows: readonly string[][],
  mapping: Record<string, string>
): NormalisedRow[] {
  const index = new Map(headers.map((h, i) => [h, i]));
  const spec = MIGRATION_FILE_SPECS[type];
  const out: NormalisedRow[] = [];
  const seen = new Set<string>();
  rows.forEach((raw, i) => {
    const record: Record<string, string> = {};
    for (const c of spec.columns as readonly ColumnSpec[]) {
      const h = mapping[c.field];
      record[c.field] = h !== undefined ? (raw[index.get(h)!] ?? "") : "";
    }
    const row = normaliseOne(type, record, i + 2);
    row.errors = row.errors.map((e) => ({ ...e, stage: "parse" as const }));
    if (row.naturalKey) {
      if (seen.has(row.naturalKey)) {
        row.errors.push({
          code: "DUPLICATE_KEY",
          message: "This row repeats an earlier row of the same file",
          stage: "parse",
        });
      }
      seen.add(row.naturalKey);
    }
    out.push(row);
  });
  return out;
}
