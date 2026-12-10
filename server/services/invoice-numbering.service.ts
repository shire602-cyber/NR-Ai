import { sql } from "drizzle-orm";
import { db } from "../db";
import { DomainError } from "../errors";
import { calendarParts, uaeToday } from "@shared/uae-date";

export type InvoiceDocType = "invoice" | "cash_sale" | "credit_note" | "debit_note" | "quote";

export const NUMBERED_DOC_TYPES: readonly InvoiceDocType[] = [
  "invoice",
  "cash_sale",
  "credit_note",
  "debit_note",
  "quote",
];

const PREFIX: Record<InvoiceDocType, string> = {
  invoice: "INV",
  // CASH-SERIES (owner decision 2026-11-18): cash sales are tax invoices with their own
  // gap-free series (own prefix and counter per company), never shared with "invoice".
  // The cash-sale migrations assign an alternative where "CS" is already occupied.
  cash_sale: "CS",
  credit_note: "CN",
  // W3-A: debit notes (additional charges on an issued invoice) are tax
  // documents with their own gap-free sequence.
  debit_note: "DN",
  // Quotes are not tax documents, so FTA gap-free numbering does not apply to
  // them — but they still need a unique, sequential, server-allocated number.
  // `quotes.number` is NOT NULL, and the create route used to leave it unset,
  // which made every API-created quote fail with a 500.
  quote: "QT",
};

/**
 * Numbering settings per document type (WQ7, Settings › Numbering). The allocator below stays the
 * single writer of invoice_number_sequences, so numbers stay gap-free and unique whatever the
 * settings say: a prefix or padding change only changes how the next number is written, never
 * the counter, and "next number" can only move the counter forward.
 */
export interface NumberingSettings {
  docType: InvoiceDocType;
  prefix: string;
  padding: number;
  /** true: the year is part of the number and the counter restarts each year. */
  yearlyReset: boolean;
}

export function defaultNumberingSettings(docType: InvoiceDocType): NumberingSettings {
  return { docType, prefix: PREFIX[docType], padding: 5, yearlyReset: true };
}

/**
 * Clock default for the document date: the Dubai day at UTC midnight (a date-only value), so the
 * year is exact even in the last second of 31 Dec UTC (calendarParts reads a 23:59:59Z instant
 * as an end-of-day date-only value and would stay on the old year).
 */
function dubaiDayDefault(): Date {
  return new Date(`${uaeToday()}T00:00:00.000Z`);
}

/** Year key of the sequence row: the calendar year, or 0 for one continuous sequence. */
function sequenceYear(s: NumberingSettings, date: Date): number {
  return s.yearlyReset ? numberingYear(date) : 0;
}

/**
 * Calendar year a document date numbers in. A date-only value (UTC midnight) keeps its own day;
 * an ordinary instant such as the default `new Date()` is read on the Dubai calendar, so a
 * document issued at 21:30Z on 31 Dec already numbers in the new year.
 */
function numberingYear(date: Date): number {
  return calendarParts(date)?.year ?? date.getUTCFullYear();
}

export function formatDocumentNumber(s: NumberingSettings, year: number, n: number): string {
  const digits = String(n).padStart(s.padding, "0");
  return s.yearlyReset ? `${s.prefix}-${year}-${digits}` : `${s.prefix}-${digits}`;
}

function numberingSeriesOverlap(first: NumberingSettings, second: NumberingSettings): boolean {
  if (first.prefix === second.prefix) return true;
  if (first.yearlyReset === second.yearlyReset) return false;
  const [yearly, continuous] = first.yearlyReset ? [first, second] : [second, first];
  const stem = `${yearly.prefix}-`;
  // Padding is a minimum width. Counters eventually have enough digits to overlap.
  return (
    continuous.prefix.startsWith(stem) &&
    /^(0|[1-9][0-9]{0,3})$/.test(continuous.prefix.slice(stem.length))
  );
}

/** Default format (INV-2026-00001); kept for callers and tests that format without settings. */
export function formatInvoiceNumber(docType: InvoiceDocType, year: number, n: number): string {
  return formatDocumentNumber(defaultNumberingSettings(docType), year, n);
}

// Drizzle executor type — accepts the global db handle or any nested tx so that
// callers can include allocation in a wider transaction. Using `typeof db`
// matches the convention already in use in storage.ts (createJournalEntry,
// recordInvoicePayment, etc.).
type Executor = typeof db;

function rowsOf<T>(result: unknown): T[] {
  return ((result as { rows?: T[] }).rows ?? (result as T[])) as T[];
}

export async function getNumberingSettings(
  companyId: string,
  docType: InvoiceDocType,
  executor: Executor = db
): Promise<NumberingSettings> {
  const result = await executor.execute(sql`
    SELECT prefix, padding, yearly_reset FROM document_numbering_settings
     WHERE company_id = ${companyId} AND doc_type = ${docType}
  `);
  const row = rowsOf<{ prefix: string; padding: number; yearly_reset: boolean }>(result)[0];
  if (!row) return defaultNumberingSettings(docType);
  return {
    docType,
    prefix: row.prefix,
    padding: Number(row.padding),
    yearlyReset: row.yearly_reset === true,
  };
}

// Atomically allocate the next number in a (company, docType, year) sequence.
// The INSERT ... ON CONFLICT DO UPDATE ... RETURNING pattern is single-statement
// and serialised by Postgres row locking, so concurrent calls cannot collide
// and cannot produce gaps. Returns a fully formatted number like INV-2026-00001
// (or the company's own prefix / padding / reset from Settings › Numbering).
//
// Pass `executor` (a Drizzle tx) to enroll the allocation in a wider
// transaction — required by FTA-compliance to ensure that if the surrounding
// invoice insert fails, the sequence rollback also fires (otherwise the number
// is burned and the next allocation produces a gap).
export async function allocateInvoiceNumber(
  companyId: string,
  docType: InvoiceDocType,
  date: Date = dubaiDayDefault(),
  executor: Executor = db
): Promise<string> {
  // Take the same company key-share lock as the invoice FK before writing the
  // sequence, so a clone can't wait on a sequence row held by a blocked writer.
  await executor.execute(sql`SELECT id FROM companies WHERE id = ${companyId} FOR KEY SHARE`);
  await executor.execute(sql`
    SELECT pg_advisory_xact_lock_shared(hashtextextended('document-numbering:' || ${companyId}, 0))
  `);
  const settings = await getNumberingSettings(companyId, docType, executor);
  const year = sequenceYear(settings, date);
  const result = await executor.execute(sql`
    INSERT INTO invoice_number_sequences (company_id, doc_type, year, last_value, updated_at)
      VALUES (${companyId}, ${docType}, ${year}, 1, now())
    ON CONFLICT (company_id, doc_type, year)
      DO UPDATE SET last_value = invoice_number_sequences.last_value + 1,
                    updated_at = now()
    RETURNING last_value
  `);
  let allocated = Number(rowsOf<{ last_value: string | number }>(result)[0]?.last_value);
  // Defence: documents created outside the allocator (imports, legacy rows) may already hold
  // this number. Skip past them inside the caller's tx (the upsert holds the sequence row lock),
  // so a number is never issued twice and nothing below an issued number is left open.
  for (let i = 0; i < MAX_COLLISION_SKIPS; i++) {
    const candidate = formatDocumentNumber(settings, numberingYear(date), allocated);
    if (!(await numberExists(companyId, docType, candidate, executor))) return candidate;
    const bumped = await executor.execute(sql`
      UPDATE invoice_number_sequences SET last_value = last_value + 1, updated_at = now()
       WHERE company_id = ${companyId} AND doc_type = ${docType} AND year = ${year}
      RETURNING last_value
    `);
    allocated = Number(rowsOf<{ last_value: string | number }>(bumped)[0]?.last_value);
  }
  throw new DomainError(
    "NUMBERING_COLLISION",
    409,
    { docType },
    "Could not find a free document number; check the numbering settings"
  );
}

const MAX_COLLISION_SKIPS = 1000;

async function numberExists(
  companyId: string,
  docType: InvoiceDocType,
  number: string,
  executor: Executor
): Promise<boolean> {
  // Credit notes are rows of `invoices` (unique per company and number), so a number printed on
  // any invoice document is taken; the legacy credit_notes table is checked as well.
  const query =
    docType === "quote"
      ? sql`SELECT 1 AS hit FROM quotes WHERE company_id = ${companyId} AND number = ${number} LIMIT 1`
      : docType === "credit_note"
        ? sql`SELECT 1 AS hit FROM invoices WHERE company_id = ${companyId} AND number = ${number}
              UNION ALL
              SELECT 1 FROM credit_notes WHERE company_id = ${companyId} AND number = ${number}
              LIMIT 1`
        : sql`SELECT 1 AS hit FROM invoices WHERE company_id = ${companyId} AND number = ${number} LIMIT 1`;
  const result = await executor.execute(query);
  return rowsOf<unknown>(result).length > 0;
}

/**
 * Move the sequence for `docType` past every number already printed in the company's current
 * format (imported or legacy documents). Run inside the writer's tx after inserting documents
 * outside the allocator; takes the exclusive numbering lock so in-flight allocations finish first.
 */
export async function reserveIssuedNumbers(
  companyId: string,
  docType: InvoiceDocType,
  executor: Executor = db
): Promise<void> {
  await executor.execute(sql`SELECT id FROM companies WHERE id = ${companyId} FOR KEY SHARE`);
  await executor.execute(sql`
    SELECT pg_advisory_xact_lock(hashtextextended('document-numbering:' || ${companyId}, 0))
  `);
  const settings = await getNumberingSettings(companyId, docType, executor);
  await reservePrintedNumbers(companyId, settings, executor);
}

/** Last number issued in the sequence the settings point at for `date` (0 = none yet). */
async function lastIssued(
  companyId: string,
  docType: InvoiceDocType,
  year: number,
  executor: Executor
): Promise<number> {
  const result = await executor.execute(sql`
    SELECT last_value FROM invoice_number_sequences
    WHERE company_id = ${companyId} AND doc_type = ${docType} AND year = ${year}
  `);
  const rows = rowsOf<{ last_value: string | number }>(result);
  return rows.length === 0 ? 0 : Number(rows[0].last_value);
}

// Peek the next number without allocating it (for UI display before save).
export async function peekNextInvoiceNumber(
  companyId: string,
  docType: InvoiceDocType,
  date: Date = dubaiDayDefault(),
  executor: Executor = db
): Promise<string> {
  const settings = await getNumberingSettings(companyId, docType, executor);
  const next = (await lastIssued(companyId, docType, sequenceYear(settings, date), executor)) + 1;
  return formatDocumentNumber(settings, numberingYear(date), next);
}

export interface NumberingView extends NumberingSettings {
  /** Next counter value and how it will be written. */
  nextNumber: number;
  nextFormatted: string;
  /** Highest counter value already issued in this sequence (0 = none). */
  lastIssued: number;
}

export async function numberingView(
  companyId: string,
  docType: InvoiceDocType,
  date: Date = dubaiDayDefault()
): Promise<NumberingView> {
  const settings = await getNumberingSettings(companyId, docType);
  const last = await lastIssued(companyId, docType, sequenceYear(settings, date), db);
  return {
    ...settings,
    lastIssued: last,
    nextNumber: last + 1,
    nextFormatted: formatDocumentNumber(settings, numberingYear(date), last + 1),
  };
}

/**
 * Reserve numbers already printed in the new format, including in years that can still
 * receive backdated documents.
 */
async function reservePrintedNumbers(
  companyId: string,
  settings: NumberingSettings,
  executor: Executor
): Promise<void> {
  // The prefix validator allows only letters, digits, "-" and "/".
  const pattern = settings.yearlyReset
    ? `^${settings.prefix}-([0-9]{4})-([0-9]+)$`
    : `^${settings.prefix}-([0-9]+)$`;
  await executor.execute(sql`
    WITH docs AS (
      SELECT number FROM invoices WHERE company_id = ${companyId}
      UNION ALL SELECT number FROM credit_notes WHERE company_id = ${companyId}
      UNION ALL SELECT number FROM quotes WHERE company_id = ${companyId}
    ), hits AS (
      SELECT regexp_match(number, ${pattern}) AS parts FROM docs WHERE number ~ ${pattern}
    )
    INSERT INTO invoice_number_sequences (company_id, doc_type, year, last_value, updated_at)
    SELECT ${companyId}, ${settings.docType},
           ${settings.yearlyReset ? sql`parts[1]::int` : sql`0`} AS year,
           MAX(${settings.yearlyReset ? sql`parts[2]::bigint` : sql`parts[1]::bigint`}), now()
      FROM hits GROUP BY 3
    ON CONFLICT (company_id, doc_type, year)
      DO UPDATE SET last_value = EXCLUDED.last_value, updated_at = now()
      WHERE invoice_number_sequences.last_value < EXCLUDED.last_value
  `);
}

/**
 * Save the numbering settings and, optionally, move the next number forward. One transaction:
 *   - the settings row is upserted;
 *   - switching between yearly and continuous numbering seeds the new sequence with the highest
 *     number already issued, so the counter never repeats;
 *   - `nextNumber` must be above the highest number issued (409 NUMBERING_BELOW_ISSUED): the
 *     sequence row is locked (FOR UPDATE) so a concurrent issue cannot slip under it.
 */
export async function saveNumberingSettings(
  companyId: string,
  docType: InvoiceDocType,
  input: { prefix: string; padding: number; yearlyReset: boolean; nextNumber?: number },
  userId: string,
  date: Date = dubaiDayDefault()
): Promise<NumberingView> {
  await db.transaction(async (tx: Executor) => {
    await tx.execute(sql`SELECT id FROM companies WHERE id = ${companyId} FOR KEY SHARE`);
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(hashtextextended('document-numbering:' || ${companyId}, 0))
    `);
    const before = await getNumberingSettings(companyId, docType, tx);
    const settings: NumberingSettings = {
      docType,
      prefix: input.prefix.trim().toUpperCase(),
      padding: input.padding,
      yearlyReset: input.yearlyReset,
    };
    for (const other of NUMBERED_DOC_TYPES) {
      if (other === docType) continue;
      if (numberingSeriesOverlap(settings, await getNumberingSettings(companyId, other, tx))) {
        throw new DomainError(
          "NUMBERING_PREFIX_IN_USE",
          409,
          { prefix: settings.prefix, docType: other },
          "This prefix overlaps with another document numbering series"
        );
      }
    }
    const year = sequenceYear(settings, date);
    if (before.yearlyReset !== settings.yearlyReset || before.prefix !== settings.prefix) {
      await reservePrintedNumbers(companyId, settings, tx);
    }
    if (before.yearlyReset !== settings.yearlyReset) {
      const prevLast = await lastIssued(companyId, docType, sequenceYear(before, date), tx);
      await tx.execute(sql`
        INSERT INTO invoice_number_sequences (company_id, doc_type, year, last_value, updated_at)
          VALUES (${companyId}, ${docType}, ${year}, ${prevLast}, now())
        ON CONFLICT (company_id, doc_type, year)
          DO UPDATE SET last_value = GREATEST(invoice_number_sequences.last_value, ${prevLast}),
                        updated_at = now()
      `);
    }
    if (input.nextNumber !== undefined) {
      await tx.execute(sql`
        INSERT INTO invoice_number_sequences (company_id, doc_type, year, last_value, updated_at)
          VALUES (${companyId}, ${docType}, ${year}, 0, now())
        ON CONFLICT (company_id, doc_type, year) DO NOTHING
      `);
      const locked = await tx.execute(sql`
        SELECT last_value FROM invoice_number_sequences
         WHERE company_id = ${companyId} AND doc_type = ${docType} AND year = ${year}
         FOR UPDATE
      `);
      const last = Number(rowsOf<{ last_value: string | number }>(locked)[0]?.last_value ?? 0);
      if (input.nextNumber <= last) {
        throw new DomainError(
          "NUMBERING_BELOW_ISSUED",
          409,
          { lastIssued: last, requested: input.nextNumber },
          `The next number must be above ${last}, the highest number already issued`
        );
      }
      await tx.execute(sql`
        UPDATE invoice_number_sequences SET last_value = ${input.nextNumber - 1}, updated_at = now()
         WHERE company_id = ${companyId} AND doc_type = ${docType} AND year = ${year}
      `);
    }
    await tx.execute(sql`
      INSERT INTO document_numbering_settings (company_id, doc_type, prefix, padding, yearly_reset, updated_by, updated_at)
        VALUES (${companyId}, ${docType}, ${settings.prefix}, ${settings.padding}, ${settings.yearlyReset}, ${userId}, now())
      ON CONFLICT (company_id, doc_type) DO UPDATE SET
        prefix = EXCLUDED.prefix, padding = EXCLUDED.padding, yearly_reset = EXCLUDED.yearly_reset,
        updated_by = EXCLUDED.updated_by, updated_at = now()
    `);
  });
  return numberingView(companyId, docType, date);
}
