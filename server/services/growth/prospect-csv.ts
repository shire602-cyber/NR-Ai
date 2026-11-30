// C1 CSV adapter: preview (dry run, writes nothing), commit, reconciliation report and export.
// Import rows become touches through the generic sync runner, so replays are idempotent and a
// failing row lands in the failed-event queue. Export uses csvCell (formula-injection safe) and
// the same identifiers the import reads (source + external_id), so a round trip is a replay.

import { and, eq, sql } from "drizzle-orm";
import { db, rowsFromResult } from "../../db";
import { growthProspectTouches } from "../../../shared/schema";
import { csvCell } from "../../../shared/csv";
import { PROSPECT_SOURCES, type ProspectSource } from "../../../shared/validators/growth-prospects";
import { DomainError } from "../../errors";
import { parseCsv } from "../firm/bulk.service";
import {
  normalizeJurisdiction,
  normalizeLegalName,
  normalizeLicenceId,
  normalizeTrn,
  payloadHash,
  type MatchCandidate,
} from "./prospect-match";
import { planMatch } from "./prospects";
import {
  emptyStats,
  mapProspectPayload,
  registerSyncAdapter,
  runSync,
  SyncMappingError,
  type SyncAdapter,
  type SyncRecord,
  type SyncRowResult,
  type SyncStats,
} from "./prospect-sync";
import { suppressedContactIds } from "./prospect-suppression";

export const CSV_ADAPTER = "csv";
export const CSV_MAX_ROWS = 5000;
/** A CSV may claim any channel except the public form (that one only arrives through the API). */
const CSV_SOURCES = PROSPECT_SOURCES.filter((s) => s !== "inbound_form");

const HEADER_ALIASES: Record<string, string> = {
  company: "legal_name",
  company_name: "legal_name",
  legal_entity_name: "legal_name",
  name: "legal_name",
  licence: "licence_id",
  license: "licence_id",
  license_id: "licence_id",
  trade_licence_id: "licence_id",
  trade_license: "licence_id",
  tax_registration_number: "trn",
  email: "contact_email",
  phone: "contact_phone",
  mobile: "contact_phone",
  consent: "marketing_consent",
  software: "current_software",
  size: "size_band",
  id: "external_id",
  ref: "external_id",
  reference: "external_id",
  channel: "source",
};
const KNOWN_COLUMNS = new Set([
  "external_id",
  "source",
  "legal_name",
  "jurisdiction",
  "licence_id",
  "trn",
  "language",
  "current_software",
  "size_band",
  "partner_ref",
  "partner_firm_id",
  "contact_name",
  "contact_email",
  "contact_phone",
  "contact_role",
  "marketing_consent",
  "received_at",
]);

export const csvAdapter: SyncAdapter = {
  name: CSV_ADAPTER,
  map: (record) => mapProspectPayload(record.source, record.externalId, record.payload),
};
registerSyncAdapter(csvAdapter);

export interface CsvRowIssue {
  code: string;
  message: string;
}
export interface ParsedCsvRow {
  /** 1-based line number in the file (header = 1). */
  row: number;
  record: SyncRecord | null;
  issues: CsvRowIssue[];
  legalName: string | null;
}

function headerKey(h: string): string {
  const k = h
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  return HEADER_ALIASES[k] ?? k;
}

export function parseProspectCsv(csv: string, defaultSource: ProspectSource): ParsedCsvRow[] {
  const table = parseCsv(csv);
  if (table.length < 2) {
    throw new DomainError(
      "GROWTH_CSV_INVALID",
      400,
      undefined,
      "CSV needs a header and a data row"
    );
  }
  if (table.length - 1 > CSV_MAX_ROWS) {
    throw new DomainError("GROWTH_CSV_TOO_LARGE", 400, undefined, "CSV is limited to 5,000 rows");
  }
  const headers = table[0].map(headerKey);
  if (!headers.includes("legal_name")) {
    throw new DomainError("GROWTH_CSV_INVALID", 400, undefined, "CSV needs a legal_name column");
  }
  const out: ParsedCsvRow[] = [];
  for (let i = 1; i < table.length; i++) {
    const cells = table[i];
    const payload: Record<string, unknown> = {};
    headers.forEach((h, idx) => {
      const v = (cells[idx] ?? "").trim();
      if (v !== "" && KNOWN_COLUMNS.has(h)) payload[h] = v;
    });
    const row = i + 1;
    const legalName = typeof payload.legal_name === "string" ? payload.legal_name : null;
    const sourceRaw = (
      typeof payload.source === "string" ? payload.source : defaultSource
    ).toLowerCase();
    const issues: CsvRowIssue[] = [];
    if (!(CSV_SOURCES as readonly string[]).includes(sourceRaw)) {
      issues.push({ code: "GROWTH_SOURCE_INVALID", message: `Unknown channel "${sourceRaw}"` });
    }
    const source = sourceRaw as ProspectSource;
    // Same content = same id, so re-uploading the file is a replay, never a duplicate.
    const content: Record<string, unknown> = { ...payload };
    delete content.received_at;
    delete content.source;
    delete content.external_id;
    const externalId =
      typeof payload.external_id === "string"
        ? payload.external_id
        : `csv:${payloadHash(content).slice(0, 24)}`;
    const normalized = { ...payload, source };
    try {
      if (issues.length === 0) mapProspectPayload(source, externalId, normalized);
    } catch (err) {
      if (err instanceof SyncMappingError) issues.push({ code: err.code, message: err.message });
      else throw err;
    }
    out.push({
      row,
      legalName,
      issues,
      record: issues.length === 0 ? { source, externalId, payload: normalized } : null,
    });
  }
  return out;
}

export type PreviewOutcome =
  | "would_create"
  | "would_merge"
  | "needs_review"
  | "already_imported"
  | "invalid";

export interface PreviewRow {
  row: number;
  legalName: string | null;
  source: string | null;
  externalId: string | null;
  outcome: PreviewOutcome;
  /** Existing prospect (or earlier row) this row would merge into or be reviewed against. */
  matchedProspectIds?: string[];
  matchedOn?: string;
  reviewKinds?: string[];
  issues?: CsvRowIssue[];
}

export interface PreviewResult {
  wrote: false;
  summary: Record<PreviewOutcome | "rows", number>;
  rows: PreviewRow[];
}

/** Dry run: classifies every row against the live prospects and earlier rows. Writes nothing. */
export async function previewProspectCsv(
  csv: string,
  defaultSource: ProspectSource
): Promise<PreviewResult> {
  const parsed = parseProspectCsv(csv, defaultSource);
  const summary: PreviewResult["summary"] = {
    rows: parsed.length,
    would_create: 0,
    would_merge: 0,
    needs_review: 0,
    already_imported: 0,
    invalid: 0,
  };
  const rows: PreviewRow[] = [];
  const overlay: MatchCandidate[] = [];
  const seen = new Set<string>();
  await db.transaction(async (tx) => {
    for (const p of parsed) {
      if (!p.record) {
        summary.invalid++;
        rows.push({
          row: p.row,
          legalName: p.legalName,
          source: null,
          externalId: null,
          outcome: "invalid",
          issues: p.issues,
        });
        continue;
      }
      const { source, externalId } = p.record;
      const key = `${source}\u0000${externalId}`;
      const [prior] = await tx
        .select({ id: growthProspectTouches.id })
        .from(growthProspectTouches)
        .where(
          and(
            eq(growthProspectTouches.source, source),
            eq(growthProspectTouches.externalId, externalId)
          )
        )
        .limit(1);
      if (prior || seen.has(key)) {
        summary.already_imported++;
        rows.push({
          row: p.row,
          legalName: p.legalName,
          source,
          externalId,
          outcome: "already_imported",
        });
        continue;
      }
      seen.add(key);
      const input = csvAdapter.map(p.record);
      const keysNorm = {
        legalNameNormalized: normalizeLegalName(input.legalName),
        jurisdictionNormalized: null as string | null,
        licenceIdNormalized: null as string | null,
        trn: null as string | null,
      };
      keysNorm.jurisdictionNormalized = normalizeJurisdiction(input.jurisdiction);
      keysNorm.licenceIdNormalized = normalizeLicenceId(input.licenceId);
      const trn = normalizeTrn(input.trn);
      keysNorm.trn = trn === "invalid" ? null : trn;
      const plan = await planMatch(tx, keysNorm, overlay);
      if (plan.strong.length > 0) {
        summary.would_merge++;
        rows.push({
          row: p.row,
          legalName: p.legalName,
          source,
          externalId,
          outcome: "would_merge",
          matchedProspectIds: plan.strong.map((s) => s.id),
          matchedOn: plan.strong[0].key,
          ...(plan.review.length > 0 ? { reviewKinds: plan.review.map((r) => r.kind) } : {}),
        });
        continue;
      }
      overlay.push({ id: `virtual:${p.row}`, ...keysNorm });
      if (plan.review.length > 0) {
        summary.needs_review++;
        rows.push({
          row: p.row,
          legalName: p.legalName,
          source,
          externalId,
          outcome: "needs_review",
          matchedProspectIds: plan.review.map((r) => r.id),
          reviewKinds: plan.review.map((r) => r.kind),
        });
      } else {
        summary.would_create++;
        rows.push({
          row: p.row,
          legalName: p.legalName,
          source,
          externalId,
          outcome: "would_create",
        });
      }
    }
  });
  return { wrote: false, summary, rows };
}

export interface CommitResult {
  stats: SyncStats;
  invalid: number;
  rows: Array<SyncRowResult & { row: number }>;
  invalidRows: Array<{ row: number; legalName: string | null; issues: CsvRowIssue[] }>;
  reconciliation: ReconciliationReport;
}

export async function commitProspectCsv(
  csv: string,
  defaultSource: ProspectSource
): Promise<CommitResult> {
  const parsed = parseProspectCsv(csv, defaultSource);
  const valid = parsed.filter((p): p is ParsedCsvRow & { record: SyncRecord } => !!p.record);
  const run = valid.length
    ? await runSync({ adapter: csvAdapter, scope: "import", records: valid.map((v) => v.record) })
    : { stats: emptyStats(), results: [], cursor: null };
  const rows = run.results.map((r, i) => ({ ...r, row: valid[i].row }));
  const reconciliation = await reconcileParsed(parsed);
  return {
    stats: run.stats,
    invalid: parsed.length - valid.length,
    rows,
    invalidRows: parsed
      .filter((p) => !p.record)
      .map((p) => ({ row: p.row, legalName: p.legalName, issues: p.issues })),
    reconciliation,
  };
}

export interface ReconciliationReport {
  rowsInFile: number;
  valid: number;
  invalid: number;
  /** In the file and recorded as a touch with an identical payload. */
  present: number;
  /** Recorded, but the stored payload differs from the file (the source changed it). */
  changed: number;
  /** Valid in the file but no touch exists (failed or never committed). */
  missing: number;
  /** Of the missing rows, those waiting in the failed-sync queue. */
  queuedAsFailed: number;
  rows: Array<{
    row: number;
    source: string | null;
    externalId: string | null;
    status: "present" | "changed" | "missing" | "invalid";
    prospectId?: string;
  }>;
}

async function reconcileParsed(parsed: ParsedCsvRow[]): Promise<ReconciliationReport> {
  const report: ReconciliationReport = {
    rowsInFile: parsed.length,
    valid: 0,
    invalid: 0,
    present: 0,
    changed: 0,
    missing: 0,
    queuedAsFailed: 0,
    rows: [],
  };
  for (const p of parsed) {
    if (!p.record) {
      report.invalid++;
      report.rows.push({ row: p.row, source: null, externalId: null, status: "invalid" });
      continue;
    }
    report.valid++;
    const { source, externalId, payload } = p.record;
    const [touch] = await db
      .select({
        prospectId: growthProspectTouches.prospectId,
        payloadHash: growthProspectTouches.payloadHash,
      })
      .from(growthProspectTouches)
      .where(
        and(
          eq(growthProspectTouches.source, source),
          eq(growthProspectTouches.externalId, externalId)
        )
      )
      .limit(1);
    if (!touch) {
      report.missing++;
      const queued = rowsFromResult(
        await db.execute(sql`
          SELECT 1 FROM growth_sync_failures
          WHERE adapter = ${CSV_ADAPTER} AND source = ${source} AND external_id = ${externalId}
            AND status <> 'resolved' LIMIT 1`)
      );
      if (queued.length > 0) report.queuedAsFailed++;
      report.rows.push({ row: p.row, source, externalId, status: "missing" });
    } else if (touch.payloadHash === payloadHash(payload)) {
      report.present++;
      report.rows.push({
        row: p.row,
        source,
        externalId,
        status: "present",
        prospectId: touch.prospectId,
      });
    } else {
      report.changed++;
      report.rows.push({
        row: p.row,
        source,
        externalId,
        status: "changed",
        prospectId: touch.prospectId,
      });
    }
  }
  return report;
}

export async function reconcileProspectCsv(
  csv: string,
  defaultSource: ProspectSource
): Promise<ReconciliationReport> {
  return reconcileParsed(parseProspectCsv(csv, defaultSource));
}

// ─── Export ───────────────────────────────────────────────────────────────────

export const EXPORT_COLUMNS = [
  "prospect_id",
  "source",
  "external_id",
  "legal_name",
  "jurisdiction",
  "licence_id",
  "trn",
  "language",
  "current_software",
  "size_band",
  "partner_ref",
  "stage",
  "owner_user_id",
  "contact_id",
  "contact_name",
  "contact_email",
  "contact_phone",
  "marketing_consent",
  "suppressed",
  "marketing_eligible",
] as const;

export type ExportPurpose = "review" | "campaign";

/**
 * One row per contact (prospects without a contact get one row). `campaign` keeps only contacts
 * with marketing consent that are not suppressed on any channel; `review` keeps everyone and
 * flags suppression.
 */
export async function exportProspectsCsv(
  purpose: ExportPurpose
): Promise<{ csv: string; rows: number }> {
  const result = await db.execute(sql`
    SELECT p.id AS prospect_id, p.original_source, p.legal_name, p.jurisdiction, p.licence_id, p.trn,
           p.language, p.current_software, p.size_band, p.partner_ref, p.stage, p.owner_user_id,
           (SELECT t.external_id FROM growth_prospect_touches t
              WHERE t.prospect_id = p.id AND t.is_primary LIMIT 1) AS external_id,
           c.id AS contact_id, c.full_name, c.email, c.phone, c.consent_state
    FROM growth_prospects p
    LEFT JOIN growth_prospect_contacts c ON c.prospect_id = p.id
    WHERE p.merged_into_id IS NULL
    ORDER BY p.created_at ASC, p.id, c.created_at ASC`);
  const records = rowsFromResult<Record<string, unknown>>(result);
  const suppressed = await suppressedContactIds(
    records.map((r) => r.contact_id as string | null).filter((v): v is string => !!v)
  );
  const lines = [EXPORT_COLUMNS.join(",")];
  let count = 0;
  for (const r of records) {
    const contactId = (r.contact_id as string | null) ?? null;
    const isSup = contactId ? suppressed.has(contactId) : false;
    const consented = r.consent_state === "opted_in";
    const eligible = !!contactId && consented && !isSup;
    if (purpose === "campaign" && !eligible) continue;
    const cells: unknown[] = [
      r.prospect_id,
      r.original_source,
      r.external_id,
      r.legal_name,
      r.jurisdiction,
      r.licence_id,
      r.trn,
      r.language,
      r.current_software,
      r.size_band,
      r.partner_ref,
      r.stage,
      r.owner_user_id,
      contactId,
      r.full_name,
      r.email,
      r.phone,
      consented ? "yes" : "no",
      isSup ? "yes" : "no",
      eligible ? "yes" : "no",
    ];
    lines.push(cells.map(csvCell).join(","));
    count++;
  }
  return { csv: `${lines.join("\r\n")}\r\n`, rows: count };
}
