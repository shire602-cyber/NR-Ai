/**
 * Cross-client bulk operations (W5-D, R15-07 / R15-16).
 *
 * One request contract for every /api/firm/bulk/* endpoint (docs/api/firm-bulk.md):
 *
 *   { companyIds?: uuid[1..500], period?: "YYYY-MM" | "YYYY-Qn" | "Qn YYYY" }
 *
 * - companyIds omitted → every client the caller may access (read endpoints);
 *   endpoints that create documents require it.
 * - any listed company outside the caller's scope → 403 BULK_COMPANY_FORBIDDEN
 *   with `rejectedCompanyIds`.
 * - period omitted → the current quarter.
 *
 * Bulk journal import: one CSV for many clients, validated per client, posted
 * through server/ledger (postJournal) with an idempotency key per entry, and
 * reported per row. Cross-client report pack: a zip of trial-balance workbooks.
 */
import ExcelJS from "exceljs";
import { zipSync, strToU8 } from "fflate";
import { and, asc, eq, gte, inArray, lt } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db";
import { DomainError } from "../../errors";
import { postJournal } from "../../ledger";
import { trialBalance } from "../../reporting";
import { toFils, tryToFils } from "../../../shared/money";
import { csvQuotedCell } from "../../../shared/csv";
import {
  accounts,
  companies,
  vatGroupMembers,
  vatGroups,
  vatReturns,
} from "../../../shared/schema";
import { resolveFilingVatGroup, UNVERIFIED_VAT_GROUP } from "../../ledger/vat-group-scope";
import { listVatClosures } from "../../ledger/vat-lock";
import type { VerifiedVatGroup } from "../../ledger/vat-group-scope";
import { activeVatReturnFilter, effectiveVatFilingStatus } from "../../tax/vat-filing-filter";
import { computeVat201 } from "../../tax/vat-engine";
import { attributeDatesToReturnsDetailed } from "../../tax/vat-return-attribution";
import { filsToAed } from "../../tax/vat-boxes";
import {
  currentVatPeriodForCompany,
  resolveNrClientVatPeriodStartMonth,
} from "../firm-clients.service";
import { zUuid } from "../../../shared/validators/primitives";
import {
  accessibleClientCondition,
  assertFirmLinkAllowsWrite,
  listAccessibleClientIds,
  type FirmContext,
} from "./scope";
import type { Permission } from "../../../shared/permissions";

const PERIOD_RE = /^(\d{4})-(0[1-9]|1[0-2])$|^(\d{4})-Q([1-4])$|^Q([1-4]) (\d{4})$/;

export const zBulkPeriod = z
  .string()
  .trim()
  .regex(PERIOD_RE, 'period must be "YYYY-MM", "YYYY-Qn" or "Qn YYYY"');

export const zBulkCompanyIds = z
  .array(z.string().guid("companyIds must contain client ids (uuid)"))
  .min(1, "companyIds must list at least one client")
  .max(500, "companyIds is limited to 500 clients per request");

/** The shared contract. Endpoints extend it with their own fields. */
export const bulkScopeSchema = z.object({
  companyIds: zBulkCompanyIds.optional(),
  period: zBulkPeriod.optional(),
});
export type BulkScope = z.output<typeof bulkScopeSchema>;

export interface ResolvedPeriod {
  label: string;
  start: string;
  end: string;
}

function lastDay(y: number, m1: number): string {
  return new Date(Date.UTC(y, m1, 0)).toISOString().slice(0, 10);
}

/** Normalise a contract period (default: current quarter). */
export function resolveBulkPeriod(period?: string, now: Date = new Date()): ResolvedPeriod {
  if (!period) {
    const q = Math.floor(now.getUTCMonth() / 3) + 1;
    return resolveBulkPeriod(`Q${q} ${now.getUTCFullYear()}`);
  }
  const m = PERIOD_RE.exec(period.trim());
  if (!m) throw new DomainError("BULK_VALIDATION_ERROR", 400, { period: ["invalid"] });
  if (m[1]) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    return { label: `${m[1]}-${m[2]}`, start: `${m[1]}-${m[2]}-01`, end: lastDay(y, mo) };
  }
  const y = Number(m[3] ?? m[6]);
  const q = Number(m[4] ?? m[5]);
  const startMonth = (q - 1) * 3 + 1;
  return {
    label: `Q${q} ${y}`,
    start: `${y}-${String(startMonth).padStart(2, "0")}-01`,
    end: lastDay(y, startMonth + 2),
  };
}

/** Resolve the target clients of a bulk request against the caller's scope. */
export async function resolveBulkTargets(
  ctx: FirmContext,
  requested: string[] | undefined,
  opts: { required?: boolean; write?: Permission } = {}
): Promise<string[]> {
  const accessible = await listAccessibleClientIds(ctx);
  if (!requested || requested.length === 0) {
    if (opts.required) {
      throw new DomainError("BULK_VALIDATION_ERROR", 400, {
        companyIds: ["companyIds must list at least one client"],
      });
    }
    if (opts.write) await assertFirmLinkAllowsWrite(ctx, accessible, opts.write);
    return accessible;
  }
  const allowed = new Set(accessible);
  const rejected = requested.filter((id) => !allowed.has(id));
  if (rejected.length > 0) {
    throw new DomainError(
      "BULK_COMPANY_FORBIDDEN",
      403,
      { rejectedCompanyIds: rejected },
      `Access denied to company ${rejected[0]}`
    );
  }
  const targets = [...new Set(requested)];
  // T-617: a write needs the client owner's link level to allow it (view-only links are refused).
  if (opts.write) await assertFirmLinkAllowsWrite(ctx, targets, opts.write);
  return targets;
}

// ─── CSV ─────────────────────────────────────────────────────────────────────

/** Minimal RFC 4180 CSV parser (quoted fields, escaped quotes, CRLF). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

const HEADER_ALIASES: Record<string, string> = {
  company: "company",
  company_id: "company",
  client: "company",
  client_id: "company",
  entry: "entry",
  entry_ref: "entry",
  reference: "entry",
  ref: "entry",
  date: "date",
  account: "account",
  account_code: "account",
  description: "description",
  memo: "description",
  debit: "debit",
  credit: "credit",
};

export interface JournalImportRowError {
  row: number;
  field?: string;
  message: string;
}

export interface JournalImportEntryResult {
  companyId: string | null;
  company: string;
  entryRef: string;
  status: "posted" | "replayed" | "invalid" | "failed" | "validated";
  entryId?: string;
  entryNumber?: string;
  rows: number[];
  errors: JournalImportRowError[];
}

interface ParsedLine {
  row: number;
  company: string;
  entry: string;
  date: string;
  account: string;
  description: string;
  debitFils: number;
  creditFils: number;
}

interface JournalImportClient {
  id: string;
  name: string;
}

interface JournalImportGroup {
  lines: ParsedLine[];
  company: JournalImportClient | null;
  companyError?: string;
}

interface JournalImportPlan {
  groups: JournalImportGroup[];
  companyIds: string[];
  rowErrors: JournalImportRowError[];
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Resolve the clients referred to in a journal CSV. Columns (header row,
 * case-insensitive): company (UUID or unambiguous exact client name), entry_ref,
 * date (YYYY-MM-DD), account_code, description, debit, credit.
 */
export async function prepareJournalImport(
  ctx: FirmContext,
  csv: string
): Promise<JournalImportPlan> {
  const table = parseCsv(csv);
  if (table.length < 2) {
    throw new DomainError("BULK_VALIDATION_ERROR", 400, {
      csv: ["CSV needs a header row and at least one line"],
    });
  }
  if (table.length > 5001) {
    throw new DomainError("BULK_VALIDATION_ERROR", 400, { csv: ["CSV is limited to 5,000 lines"] });
  }
  const header = table[0].map(
    (h) => HEADER_ALIASES[h.trim().toLowerCase().replace(/\s+/g, "_")] ?? ""
  );
  for (const required of ["company", "entry", "date", "account", "debit", "credit"]) {
    if (!header.includes(required)) {
      throw new DomainError("BULK_VALIDATION_ERROR", 400, {
        csv: [`Missing column "${required}"`],
      });
    }
  }
  const col = (r: string[], name: string) => (r[header.indexOf(name)] ?? "").trim();

  const rowErrors: JournalImportRowError[] = [];
  const lines: ParsedLine[] = [];
  table.slice(1).forEach((r, i) => {
    const row = i + 2; // spreadsheet row number (header is row 1)
    const debitRaw = col(r, "debit");
    const creditRaw = col(r, "credit");
    const debitFils = debitRaw === "" ? 0 : tryToFils(debitRaw.replace(/,/g, ""));
    const creditFils = creditRaw === "" ? 0 : tryToFils(creditRaw.replace(/,/g, ""));
    const errs: JournalImportRowError[] = [];
    if (!col(r, "company")) errs.push({ row, field: "company", message: "Company is required" });
    if (!col(r, "entry"))
      errs.push({ row, field: "entry_ref", message: "Entry reference is required" });
    if (!DATE_RE.test(col(r, "date")))
      errs.push({ row, field: "date", message: "Date must be YYYY-MM-DD" });
    if (!col(r, "account"))
      errs.push({ row, field: "account_code", message: "Account code is required" });
    if (debitFils === null || debitFils < 0)
      errs.push({
        row,
        field: "debit",
        message: "Debit must be a positive amount with at most 2 decimals",
      });
    if (creditFils === null || creditFils < 0)
      errs.push({
        row,
        field: "credit",
        message: "Credit must be a positive amount with at most 2 decimals",
      });
    if (debitFils !== null && creditFils !== null && debitFils > 0 === creditFils > 0) {
      errs.push({ row, field: "debit", message: "Each line needs exactly one of debit or credit" });
    }
    lines.push({
      row,
      company: col(r, "company"),
      entry: col(r, "entry"),
      date: col(r, "date"),
      account: col(r, "account"),
      description: col(r, "description"),
      debitFils: debitFils ?? 0,
      creditFils: creditFils ?? 0,
    });
    rowErrors.push(...errs);
  });

  // Resolve companies within scope: by id, or by exact (case-insensitive) client name.
  const clientRows = await db
    .select({ id: companies.id, name: companies.name })
    .from(companies)
    .where(accessibleClientCondition(ctx));
  const byId = new Map(clientRows.map((c) => [c.id.toLowerCase(), c]));
  // A null name match is ambiguous and remains so if more clients share the name.
  const byName = new Map<string, JournalImportClient | null>();
  for (const client of clientRows) {
    const name = client.name.trim().toLowerCase();
    byName.set(name, byName.has(name) ? null : client);
  }

  const byEntry = new Map<string, JournalImportGroup>();
  for (const line of lines) {
    const reference = line.company.toLowerCase();
    const uuid = zUuid.safeParse(reference);
    // A UUID can identify only that company, even if another client uses it as a name.
    const company = uuid.success ? byId.get(uuid.data) : byName.get(reference);
    const key = JSON.stringify([company?.id ?? null, company ? null : reference, line.entry]);
    const existing = byEntry.get(key);
    if (existing) {
      existing.lines.push(line);
      continue;
    }
    byEntry.set(key, {
      lines: [line],
      company: company ?? null,
      companyError: company
        ? undefined
        : company === null
          ? "More than one client has this name. Use the company UUID."
          : "Client not found in your firm",
    });
  }
  const groups = [...byEntry.values()];
  const companyIds = [...new Set(groups.flatMap(({ company }) => (company ? [company.id] : [])))];
  return { groups, companyIds, rowErrors };
}

/**
 * Validate the resolved entries and post balanced journals through the kernel.
 * Invalid entries are reported and skipped. Re-running the same file replays
 * using the same firm, client and entry reference.
 */
export async function importJournalsAcrossClients(
  ctx: FirmContext,
  { groups, rowErrors }: JournalImportPlan,
  opts: { dryRun?: boolean; req?: import("express").Request } = {}
): Promise<{
  summary: { entries: number; posted: number; replayed: number; invalid: number; failed: number };
  entries: JournalImportEntryResult[];
  rowErrors: JournalImportRowError[];
}> {
  const accountCache = new Map<string, Map<string, string>>();
  async function accountMap(companyId: string) {
    let m = accountCache.get(companyId);
    if (!m) {
      const rows = (await db
        .select({ id: accounts.id, code: accounts.code })
        .from(accounts)
        .where(and(eq(accounts.companyId, companyId), eq(accounts.isActive, true)))) as Array<{
        id: string;
        code: string;
      }>;
      m = new Map(rows.map((a) => [a.code, a.id]));
      accountCache.set(companyId, m);
    }
    return m;
  }

  const results: JournalImportEntryResult[] = [];
  for (const { lines: group, company, companyError } of groups) {
    const first = group[0];
    const rowsInGroup = group.map((l) => l.row);
    const errors: JournalImportRowError[] = rowErrors.filter((e) => rowsInGroup.includes(e.row));
    if (companyError) {
      errors.push({ row: first.row, field: "company", message: companyError });
    }
    if (group.some((l) => l.date !== first.date)) {
      errors.push({
        row: first.row,
        field: "date",
        message: "All lines of an entry must share one date",
      });
    }
    if (company) {
      const map = await accountMap(company.id);
      for (const l of group) {
        if (l.account && !map.has(l.account)) {
          errors.push({
            row: l.row,
            field: "account_code",
            message: `Account ${l.account} not found for ${company.name}`,
          });
        }
      }
    }
    const debit = group.reduce((a, l) => a + l.debitFils, 0);
    const credit = group.reduce((a, l) => a + l.creditFils, 0);
    if (group.length < 2) {
      errors.push({ row: first.row, message: "An entry needs at least two lines" });
    } else if (debit !== credit) {
      errors.push({
        row: first.row,
        message: `Entry is not balanced: debits ${(debit / 100).toFixed(2)} vs credits ${(credit / 100).toFixed(2)}`,
      });
    }
    const base: JournalImportEntryResult = {
      companyId: company?.id ?? null,
      company: company?.name ?? first.company,
      entryRef: first.entry,
      status: "invalid",
      rows: rowsInGroup,
      errors,
    };
    if (errors.length > 0 || !company) {
      results.push(base);
      continue;
    }
    if (opts.dryRun) {
      results.push({ ...base, status: "validated" });
      continue;
    }
    const map = await accountMap(company.id);
    try {
      const posted = await postJournal(
        {
          companyId: company.id,
          date: first.date,
          memo: first.description || `Bulk import ${first.entry}`,
          source: "firm_bulk_import",
          reference: first.entry,
          idempotencyKey: `firm-bulk:${ctx.firmId}:${company.id}:${first.entry}`,
          status: "posted",
          lines: group.map((l) => ({
            accountId: map.get(l.account)!,
            debitFils: l.debitFils > 0 ? l.debitFils : undefined,
            creditFils: l.creditFils > 0 ? l.creditFils : undefined,
            description: l.description || null,
          })),
        },
        { actorId: ctx.userId, req: opts.req, audit: true }
      );
      results.push({
        ...base,
        status: posted.replayed ? "replayed" : "posted",
        entryId: posted.entry.id,
        entryNumber: posted.entry.entryNumber,
      });
    } catch (err) {
      const e = err as { code?: string; message?: string };
      results.push({
        ...base,
        status: "failed",
        errors: [
          {
            row: first.row,
            message: `${e.code ?? "POST_FAILED"}: ${e.message ?? "posting failed"}`,
          },
        ],
      });
    }
  }

  const count = (s: JournalImportEntryResult["status"]) =>
    results.filter((r) => r.status === s).length;
  return {
    summary: {
      entries: results.length,
      posted: count("posted"),
      replayed: count("replayed"),
      invalid: count("invalid"),
      failed: count("failed"),
    },
    entries: results,
    rowErrors,
  };
}

// ─── VAT filing queue (T-068) ────────────────────────────────────────────────

export type Vat201Computer = typeof computeVat201;

export interface VatQueueCompany {
  id: string;
  name: string;
  trnVatNumber: string | null;
  vatPeriodStartMonth: number | null;
  vatFilingFrequency: string | null;
  companyType?: string | null;
  /** Another firm (not NR) manages this client: NR's VAT-group name table does not apply. */
  managedByOtherFirm?: boolean;
}

/** Nameless (all null) when the caller may not see the representative. */
export interface VatQueueFiledByGroup {
  companyId: string | null;
  companyName: string | null;
  status: string | null;
}

export interface VatQueueRow {
  companyId: string;
  companyName: string;
  trn: string;
  period: string;
  periodFrom: string;
  periodTo: string;
  /** "requested" = the caller's period; "company" = the company's own current VAT period. */
  periodSource: "requested" | "company";
  /** True when the company is a member of a VAT group (the figure is its standalone position). */
  vatGroupMember: boolean;
  /**
   * True on the representative's row when the engine computed it as the whole VAT group
   * (includeGroup): that figure is the group's return and is counted once in the totals, while
   * the members' rows are never counted.
   */
  groupRepresentative: boolean;
  /**
   * True when only some days of the period are carried by a group return (a former member's
   * period split between the group's filing and its own). The row shows the full standalone
   * figure, which would double count the covered months, so it is kept out of the totals.
   */
  partialGroupCoverage: boolean;
  /**
   * T-098: a company's own closed return and an authorised group return whose frozen scope lists
   * it cover the same days. Its figure (and the group representative's) would count the same
   * supplies twice, and counting only one side would silently choose one, so both rows carry the
   * VAT_DOUBLE_FILING issue and stay out of the totals until the contradictory filing is resolved.
   */
  doubleFiling: boolean;
  /**
   * Set when the filing-scope seam attributes this member's period to a VAT group return: the
   * representative's name and the status of that return.
   * The member's row is never counted again in money totals.
   */
  filedByGroup: VatQueueFiledByGroup | null;
  // null = the engine could not compute it: never shown as 0 and never summed.
  totalSales: number | null;
  totalPurchases: number | null;
  vatPayable: number | null;
  status: string;
  complete: boolean;
  issues: string[];
}

function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Label for a company's own period: calendar month or quarter; "" for a staggered period (the UI shows the dates). */
function companyPeriodLabel(from: string, to: string): string {
  const [fy, fm] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  if (fy === ty && fm === tm) return `${fy}-${String(fm).padStart(2, "0")}`;
  if (fy === ty && (fm - 1) % 3 === 0 && tm === fm + 2) return `Q${(fm - 1) / 3 + 1} ${fy}`;
  return "";
}

/**
 * The period a VAT queue row covers: the requested period for every company, or (none given) the
 * company's own current VAT period (its start month and filing frequency, as the filing uses).
 */
export function resolveVatQueuePeriod(
  company: VatQueueCompany,
  requested: ResolvedPeriod | null,
  now: Date = new Date()
): { label: string; from: string; to: string; source: "requested" | "company" } {
  if (requested) {
    return {
      label: requested.label,
      from: requested.start,
      to: requested.end,
      source: "requested",
    };
  }
  const startMonth = resolveNrClientVatPeriodStartMonth(
    company.name,
    company.vatPeriodStartMonth,
    company.companyType ?? "client",
    company.managedByOtherFirm === true
  );
  const window = currentVatPeriodForCompany(now, startMonth, company.vatFilingFrequency);
  const from = isoDay(window.periodStart);
  const to = isoDay(window.periodEnd);
  return { label: companyPeriodLabel(from, to), from, to, source: "company" };
}

/**
 * One VAT queue row. Figures come only from the VAT 201 engine (`compute` is injectable for
 * tests), read from integer-fils boxes and converted to AED once. An engine failure yields null
 * figures and the VAT_COMPUTE_FAILED issue, never 0.
 */
export async function buildVatQueueRow(
  company: VatQueueCompany,
  opts: {
    requested: ResolvedPeriod | null;
    /** Status of the return whose period equals the row's period; null/undefined = none. */
    periodStatus?: string | null;
    vatGroupMember?: boolean;
    /** The company is the representative of a VAT group: compute the group's return (includeGroup). */
    groupRepresentative?: boolean;
    /** With groupRepresentative: the group as frozen on the representative's closed return(s). */
    filingVatGroup?: VerifiedVatGroup | null;
    partialGroupCoverage?: boolean;
    doubleFiling?: boolean;
    filedByGroup?: VatQueueFiledByGroup | null;
    now?: Date;
    compute?: Vat201Computer;
    onError?: (err: unknown) => void;
  }
): Promise<VatQueueRow> {
  const p = resolveVatQueuePeriod(company, opts.requested, opts.now);
  const row: VatQueueRow = {
    companyId: company.id,
    companyName: company.name,
    trn: company.trnVatNumber ?? "N/A",
    period: p.label,
    periodFrom: p.from,
    periodTo: p.to,
    periodSource: p.source,
    vatGroupMember: opts.vatGroupMember ?? false,
    groupRepresentative: false,
    partialGroupCoverage: opts.partialGroupCoverage ?? false,
    doubleFiling: opts.doubleFiling ?? false,
    filedByGroup: opts.filedByGroup ?? null,
    totalSales: null,
    totalPurchases: null,
    vatPayable: null,
    // "none" = no VAT return exists for exactly this period (not started).
    status: opts.periodStatus ?? "none",
    complete: false,
    issues: [],
  };
  try {
    // One client's engine failure must not fail the whole queue: it is flagged incomplete.
    const asGroup = opts.groupRepresentative === true;
    const vat = await (opts.compute ?? computeVat201)(
      {
        companyId: company.id,
        from: p.from,
        to: p.to,
        allowIncomplete: true,
        // The representative's row is the group's return; every other row is standalone.
        includeGroup: asGroup,
      },
      undefined,
      // A closed period is computed with the group frozen on its return, not today's members.
      asGroup ? opts.filingVatGroup : undefined
    );
    // Only a group the engine really aggregated (member authority recorded) is counted as the
    // group return; a legacy group it computed standalone stays a kept-out member row.
    row.groupRepresentative = opts.groupRepresentative === true && !!vat.group;
    // Sales = supplies made (box 8 less the tourist-refund, reverse-charge and import boxes 2, 3, 6, 7; box 2 is stored negative), summed in
    // fils and converted once; purchases = box 11 (local expenses plus reverse-charge purchases); payable = signed box 14 (a refund is negative).
    const b = vat.boxesFils;
    row.totalSales = filsToAed(
      b.box8TotalAmount -
        b.box2TouristRefundAmount -
        b.box3ReverseChargeAmount -
        b.box6ImportsAmount -
        b.box7ImportsAdjAmount
    );
    row.totalPurchases = filsToAed(b.box11TotalAmount);
    row.vatPayable = filsToAed(b.box14PayableTax);
    row.complete = vat.complete;
    row.issues = vat.issues.map((i) => i.code);
  } catch (err) {
    opts.onError?.(err);
    row.issues = ["VAT_COMPUTE_FAILED"];
  }
  if (row.doubleFiling) row.issues = [...row.issues, VAT_DOUBLE_FILING];
  return row;
}

/**
 * The VAT group each of these companies belongs to, keyed by company id. `representativeId` is the
 * group's representative member (the company the group return is filed on); a representative maps
 * to itself.
 */
export async function vatGroupMembership(
  companyIds: string[]
): Promise<Map<string, { representativeId: string }>> {
  if (companyIds.length === 0) return new Map();
  const rows = await db
    .select({
      companyId: vatGroupMembers.companyId,
      representativeId: vatGroups.representativeCompanyId,
    })
    .from(vatGroupMembers)
    .innerJoin(vatGroups, eq(vatGroups.id, vatGroupMembers.groupId))
    .where(inArray(vatGroupMembers.companyId, companyIds));
  const out = new Map(rows.map((r) => [r.companyId, { representativeId: r.representativeId }]));
  // A representative is always in its own group, listed as a member or not.
  const reps = await db
    .select({ id: vatGroups.representativeCompanyId })
    .from(vatGroups)
    .where(inArray(vatGroups.representativeCompanyId, companyIds));
  for (const r of reps) out.set(r.id, { representativeId: r.id });
  return out;
}

/**
 * How a VAT group's membership is decided for one representative and period (T-085), so the
 * representative's figure and the members' exclusion use ONE scope rule:
 *  - "open": the representative has no closed return in the period; today's group applies on both
 *    sides (drafts are generated from current members).
 *  - "frozen": its closed return(s) tile the period exactly and carry one verified scope (a group,
 *    or null when it filed standalone); that frozen scope applies on both sides, not today's members.
 *  - "uncertain": the returns do not line up with the period, mix open and closed, carry different
 *    scopes or an unverifiable one; the representative is left out of the totals and members stay out.
 */
export type RepPeriodScope =
  | { kind: "open" }
  | { kind: "uncertain" }
  | { kind: "frozen"; group: VerifiedVatGroup | null };

/** Issue code on both rows of a contradictory double filing (T-098). */
export const VAT_DOUBLE_FILING = "VAT_DOUBLE_FILING";

const CLOSED_FILING_STATUSES = new Set(["submitted", "filed", "paid", "accepted"]);

export async function representativePeriodScope(
  representativeId: string,
  p: { from: string; to: string }
): Promise<RepPeriodScope> {
  const day = (d: Date) => d.toISOString().slice(0, 10);
  const dayStart = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
  const nextDay = (iso: string) => new Date(dayStart(iso).getTime() + 86_400_000);
  const rows = await db
    .select({ vatReturn: vatReturns, status: effectiveVatFilingStatus })
    .from(vatReturns)
    .where(
      and(
        eq(vatReturns.companyId, representativeId),
        activeVatReturnFilter,
        lt(vatReturns.periodStart, nextDay(p.to)),
        gte(vatReturns.periodEnd, dayStart(p.from))
      )
    )
    .orderBy(asc(vatReturns.periodStart));
  if (!rows.some((r) => CLOSED_FILING_STATUSES.has(r.status))) return { kind: "open" };
  if (!rows.every((r) => CLOSED_FILING_STATUSES.has(r.status))) return { kind: "uncertain" };
  // The closed returns must tile the requested period exactly, day after day.
  let cursor = p.from;
  for (const r of rows) {
    if (day(r.vatReturn.periodStart) !== cursor) return { kind: "uncertain" };
    cursor = day(nextDay(day(r.vatReturn.periodEnd)));
  }
  if (cursor !== day(nextDay(p.to))) return { kind: "uncertain" };
  let scope: VerifiedVatGroup | null | undefined;
  let scopeKey: string | undefined;
  for (const r of rows) {
    const g = await resolveFilingVatGroup(db, r.vatReturn, null);
    if (g === UNVERIFIED_VAT_GROUP) return { kind: "uncertain" };
    // Like every other reader of a frozen scope, a group without recorded member authority is
    // never aggregated: the engine would otherwise read members who never authorised the group.
    // Checked on EVERY return (T-098), so an earlier return without authority cannot hide behind
    // a later one that has it.
    if (g && g.memberAuthority !== "settings.company") return { kind: "uncertain" };
    const key = g ? `${g.groupId}|${g.memberAuthority}|${g.memberIds.join(",")}` : "none";
    if (scopeKey !== undefined && key !== scopeKey) return { kind: "uncertain" };
    scopeKey = key;
    scope = g;
  }
  return { kind: "frozen", group: scope ?? null };
}

export type VatClosureRead = Awaited<ReturnType<typeof listVatClosures>>;

/**
 * T-100: one `listVatClosures` read per company and period, shared by `groupCoverageForPeriod` and
 * `doubleFilingGroupOwners` (create one per request). Concurrent callers share the same promise.
 */
export function createVatClosureReader() {
  const reads = new Map<string, Promise<VatClosureRead>>();
  return (companyId: string, p: { from: string; to: string }): Promise<VatClosureRead> => {
    const key = `${companyId.toLowerCase()}|${p.from}|${p.to}`;
    let read = reads.get(key);
    if (!read) {
      read = listVatClosures(db, companyId, p.from, p.to);
      reads.set(key, read);
    }
    return read;
  };
}

/**
 * T-098: the owners (lower-case company ids) of authorised VAT group returns that cover some of
 * the same days as the company's OWN closed return in the period. Read from `listVatClosures` (the
 * posting lock's evidence: a group closure is listed only when its frozen scope lists the company
 * under recorded member authority). `attributeDatesToReturnsDetailed` cannot show this: the
 * company's own return wins a day, hiding the group return that also carries it. An empty set
 * means no contradiction.
 */
export async function doubleFilingGroupOwners(
  companyId: string,
  p: { from: string; to: string },
  closureRead?: VatClosureRead
): Promise<Set<string>> {
  const { closures } = closureRead ?? (await listVatClosures(db, companyId, p.from, p.to));
  const own = closures.filter((c) => c.ownReturn);
  const owners = new Set<string>();
  if (own.length === 0) return owners;
  for (const g of closures) {
    if (g.ownReturn) continue;
    if (own.some((o) => o.periodStart <= g.periodEnd && g.periodStart <= o.periodEnd)) {
      owners.add(g.companyId.toLowerCase());
    }
  }
  return owners;
}

export interface GroupReturnCoverage {
  /**
   * The group returns that together carry the WHOLE period (each distinct return's owner company
   * and exact period); null unless every day of the period is carried by a verified group return.
   */
  covering: Array<{ returnId: string; companyId: string; from: string; to: string }> | null;
  /** Some, but not all, days of the period are carried by a verified group return. */
  partial: boolean;
}

const MAX_COVERAGE_DAYS = 800;

/**
 * T-087 / T-085: how a company's period is carried by VAT group returns, read from the filing
 * scope seam (never from today's membership), so a company that has left the group, or became a
 * representative, is still attributed for a past period a group return's frozen scope covers.
 * Every day of the period is attributed in ONE `attributeDatesToReturnsDetailed` call (one
 * `listVatClosures` read plus one draft read for the row, whatever the number of returns) and
 * walked in memory. `covering` is set only when every day is carried by a group return (not the
 * company's own, not unverifiable), so a middle gap (April and June group returns, nothing for
 * May) is not "filed by group"; that same gap, a former member's period split between the group
 * and its own filing, is `partial`.
 */
export async function groupCoverageForPeriod(
  companyId: string,
  p: { from: string; to: string },
  closureRead?: VatClosureRead
): Promise<GroupReturnCoverage> {
  const days: string[] = [];
  const end = new Date(`${p.to}T00:00:00.000Z`);
  for (
    let d = new Date(`${p.from}T00:00:00.000Z`);
    d <= end && days.length <= MAX_COVERAGE_DAYS;
    d.setUTCDate(d.getUTCDate() + 1)
  ) {
    days.push(d.toISOString().slice(0, 10));
  }
  // An unreadable or oversized period makes no group claim at all.
  if (days.length === 0 || days.length > MAX_COVERAGE_DAYS) {
    return { covering: null, partial: false };
  }
  const attributed = await attributeDatesToReturnsDetailed(companyId, days, closureRead);
  const found = new Map<
    string,
    { returnId: string; companyId: string; from: string; to: string }
  >();
  let groupDays = 0;
  for (const day of days) {
    const a = attributed.get(day);
    if (
      !a ||
      a.source !== "group" ||
      a.status === "unverified" ||
      !a.returnCompanyId ||
      !a.returnId
    ) {
      continue;
    }
    groupDays += 1;
    found.set(`${a.returnCompanyId}|${a.from}|${a.to}`, {
      returnId: a.returnId,
      companyId: a.returnCompanyId,
      from: a.from,
      to: a.to,
    });
  }
  if (groupDays === days.length) return { covering: [...found.values()], partial: false };
  return { covering: null, partial: groupDays > 0 };
}

// ─── Cross-client report pack ────────────────────────────────────────────────

/** Zip of one trial-balance workbook per client for the period. */
export async function buildReportPack(
  ctx: FirmContext,
  companyIds: string[],
  period: ResolvedPeriod
): Promise<{ zip: Uint8Array; files: string[] }> {
  void ctx;
  const rows = (await db
    .select({ id: companies.id, name: companies.name })
    .from(companies)
    .where(inArray(companies.id, companyIds))) as Array<{ id: string; name: string }>;
  const files: Record<string, Uint8Array> = {};
  const index: string[] = ["client,company_id,file,balanced,total_debits,total_credits"];
  for (const c of rows.sort((a, b) => a.name.localeCompare(b.name))) {
    const tb = await trialBalance({ companyId: c.id, from: period.start, to: period.end });
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Trial balance");
    ws.addRow([c.name]);
    ws.addRow([`Trial balance ${period.start} to ${period.end} (${tb.reportCurrency})`]);
    ws.addRow([]);
    ws.addRow(["Code", "Account", "Type", "Debit", "Credit"]);
    for (const r of tb.rows) {
      if (r.debitBalance === 0 && r.creditBalance === 0) continue;
      ws.addRow([r.accountCode, r.accountName, r.accountType, r.debitBalance, r.creditBalance]);
    }
    ws.addRow(["", "Total", "", tb.totals.sumDebitBalances, tb.totals.sumCreditBalances]);
    const safe = c.name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 60) || c.id;
    const file = `${safe}-${c.id.slice(0, 8)}-trial-balance.xlsx`;
    files[file] = new Uint8Array(await wb.xlsx.writeBuffer());
    index.push(
      [
        csvQuotedCell(c.name),
        c.id,
        file,
        tb.isBalanced,
        tb.totals.sumDebitBalances,
        tb.totals.sumCreditBalances,
      ].join(",")
    );
  }
  files["index.csv"] = strToU8(index.join("\n") + "\n");
  return { zip: zipSync(files), files: Object.keys(files) };
}

/** Exposed for tests: fils parse with the import's rules. */
export function importAmountFils(raw: string): number | null {
  if (raw.trim() === "") return 0;
  try {
    return toFils(raw.replace(/,/g, ""));
  } catch {
    return null;
  }
}
