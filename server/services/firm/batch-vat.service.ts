/**
 * Firm command-center batch VAT: one VAT 201 row per client, every figure from `computeVat201`
 * for the client's own VAT period (the most recent one that has ended, unless the caller passes
 * a period). Arithmetic stays on `boxesFils`; each amount is converted to AED once with
 * `filsToAed` (`boxes` is display-only). Box 14 is signed: a negative value is a refund
 * position and is never floored or netted into a payable total.
 */
import { createLogger } from "../../config/logger";
import { errorMessage } from "../../errors";
import { computeVat201, type ComputeVatInput, type VatComputation } from "../../tax/vat-engine";
import { filsToAed } from "../../tax/vat-boxes";
import {
  currentVatPeriodForCompany,
  resolveNrClientVatPeriodStartMonth,
} from "../firm-clients.service";

const log = createLogger("firm-batch-vat");

export const BATCH_VAT_CONCURRENCY = 5;

export interface BatchVatCompany {
  id: string;
  name: string;
  trnVatNumber: string | null;
  companyType?: string | null;
  vatFilingFrequency?: string | null;
  vatPeriodStartMonth?: number | null;
  /** Another firm (not NR) manages this client: NR's VAT-group name table does not apply. */
  managedByOtherFirm?: boolean;
}

export interface BatchVatRow {
  companyId: string;
  companyName: string;
  trn: string | null;
  period: { from: string; to: string };
  /** Box 12 (total due tax), AED. null = the engine could not compute it: never shown as 0. */
  outputVat: number | null;
  /** Box 13 (recoverable input VAT), AED, or null. */
  inputVat: number | null;
  /** Box 14 (net VAT), AED, signed (negative = refundable), or null. */
  netPayable: number | null;
  complete: boolean;
  issues: string[];
}

export type VatEngine = (input: ComputeVatInput) => Promise<VatComputation>;

/** Maps `items` with at most `limit` workers in flight, keeping input order. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** The period a company is computed for: the caller's, else its own most recent ended period. */
export function batchVatPeriod(
  company: BatchVatCompany,
  now: Date,
  requested?: { from: string; to: string }
): { from: string; to: string } {
  if (requested) return { from: requested.from, to: requested.to };
  const startMonth = resolveNrClientVatPeriodStartMonth(
    company.name,
    company.vatPeriodStartMonth,
    company.companyType,
    company.managedByOtherFirm === true
  );
  const w = currentVatPeriodForCompany(now, startMonth, company.vatFilingFrequency);
  return { from: isoDay(w.periodStart), to: isoDay(w.periodEnd) };
}

/** One row. An engine failure never throws: the figures stay null and the row is flagged. */
export async function buildBatchVatRow(
  company: BatchVatCompany,
  period: { from: string; to: string },
  engine: VatEngine = computeVat201
): Promise<BatchVatRow> {
  const row: BatchVatRow = {
    companyId: company.id,
    companyName: company.name,
    trn: company.trnVatNumber,
    period,
    outputVat: null,
    inputVat: null,
    netPayable: null,
    complete: false,
    issues: [],
  };
  try {
    const vat = await engine({
      companyId: company.id,
      from: period.from,
      to: period.to,
      allowIncomplete: true,
      includeGroup: false,
    });
    row.outputVat = filsToAed(vat.boxesFils.box12TotalDueTax);
    row.inputVat = filsToAed(vat.boxesFils.box13RecoverableTax);
    row.netPayable = filsToAed(vat.boxesFils.box14PayableTax);
    row.complete = vat.complete;
    row.issues = vat.issues.map((i) => i.code);
  } catch (err) {
    log.error(
      { companyId: company.id, err: errorMessage(err) },
      "batch vat-calculate: VAT 201 computation failed"
    );
    row.issues = ["VAT_COMPUTE_FAILED"];
  }
  return row;
}

export async function computeBatchVatRows(
  companies: readonly BatchVatCompany[],
  opts: {
    now?: Date;
    period?: { from: string; to: string };
    engine?: VatEngine;
    concurrency?: number;
  } = {}
): Promise<BatchVatRow[]> {
  const now = opts.now ?? new Date();
  return mapWithConcurrency(companies, opts.concurrency ?? BATCH_VAT_CONCURRENCY, (c) =>
    buildBatchVatRow(c, batchVatPeriod(c, now, opts.period), opts.engine)
  );
}
