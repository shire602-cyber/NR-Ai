/**
 * B3 migration factory: batch lifecycle up to approval (create, upload and preview files, resolve
 * rows, sign controls, validate, draft, approve) and the mapping templates.
 *
 * Nothing here writes the ledger. Posting, reversal, tie-out and completion are in ./posting.ts.
 * Logs carry ids and counts only: uploaded files and row values never reach a log line.
 */
import { todayDubai } from "@shared/accounting-date";
import { db } from "../../db";
import { createLogger } from "../../config/logger";
import { DomainError } from "../../errors";
import { firmRoleSeesAllClients } from "../../../shared/access";
import { storage } from "../../storage";
import { recordAudit } from "../audit.service";
import {
  MIGRATION_FILE_SPECS,
  MIGRATION_SCOPE_FILES,
  AVAILABLE_MIGRATION_SCOPES,
  buildMigrationChecklist,
  MAX_OPEN_DOCUMENT_ROWS,
  scopeAcceptsFile,
  type ControlDiscrepancy,
  type MigrationBatchStatus,
  type MigrationFileType,
  type MigrationResolutionAction,
  type MigrationScope,
} from "../../../shared/migration-factory";
import type { MigrationBatch, MigrationBatchRow } from "../../../shared/schema";
import { pq } from "../connectors/pq";
import { firmStaffRoute } from "./approver";
import {
  compareControls,
  computeTotals,
  type ComputedTotals,
  type SignedControls,
} from "./controls";
import {
  allowedResolutions,
  deriveRowStates,
  loadRefContext,
  type RefContext,
  type WorkRow,
} from "./context";
import {
  MIGRATION_MAX_CHARS,
  MIGRATION_MAX_ROWS,
  importKeyOf,
  normaliseRows,
  parseCsvTable,
  resolveMapping,
  sha256Hex,
  type RowIssue,
} from "./csv";

export const log = createLogger("migration-factory");

const EDITABLE: readonly MigrationBatchStatus[] = ["intake", "mapping", "validated", "draft"];

export const isEditable = (status: string) => (EDITABLE as readonly string[]).includes(status);

// ─── Loading ─────────────────────────────────────────────────────────────────

export async function loadBatch(companyId: string, batchId: string): Promise<MigrationBatch> {
  const batch = await storage.getMigrationBatch(companyId, batchId);
  if (!batch) throw new DomainError("MIGRATION_BATCH_NOT_FOUND", 404);
  return batch;
}

export function assertEditable(batch: MigrationBatch): void {
  if (!isEditable(batch.status)) {
    throw new DomainError("MIGRATION_BATCH_LOCKED", 409, { status: batch.status });
  }
}

export const toWorkRow = (r: MigrationBatchRow): WorkRow => ({
  id: r.id,
  fileType: r.fileType,
  rowNo: r.rowNo,
  importKey: r.importKey,
  naturalKey: r.naturalKey,
  status: r.status as WorkRow["status"],
  data: (r.data ?? {}) as Record<string, unknown>,
  errors: (r.errors ?? []) as RowIssue[],
  resolution: (r.resolution ?? null) as WorkRow["resolution"],
});

const num = (v: string | number | null | undefined): number | null =>
  v === null || v === undefined ? null : Number(v);

export function controlsOf(batch: MigrationBatch): SignedControls | null {
  return (batch.controls ?? null) as SignedControls | null;
}

/** Keys another batch posted: this batch's own posted rows do not make its rows duplicates. */
async function keysPostedElsewhere(
  companyId: string,
  batchId: string,
  rows: readonly { importKey: string }[]
): Promise<Set<string>> {
  const found = await storage.getPostedMigrationKeys(companyId, [
    ...new Set(rows.map((r) => r.importKey)),
  ]);
  const out = new Set<string>();
  for (const [key, v] of found) if (v.batchId !== batchId) out.add(key);
  return out;
}

export interface BatchState {
  rows: WorkRow[];
  ctx: RefContext;
  totals: ComputedTotals;
  discrepancies: ControlDiscrepancy[];
  present: Set<MigrationFileType>;
  unresolved: number;
}

/**
 * Re-derive every row's state against the books, persist what changed, and recompute totals and
 * control discrepancies. `persist: false` leaves the stored rows alone (posting re-checks).
 */
export async function refreshBatch(
  batch: MigrationBatch,
  opts: { persist?: boolean } = {}
): Promise<BatchState> {
  const stored = (await storage.getMigrationBatchRows(batch.companyId, batch.id)).map(toWorkRow);
  const postedElsewhere = await keysPostedElsewhere(batch.companyId, batch.id, stored);
  const ctx = await loadRefContext(
    batch.companyId,
    String(batch.cutOverDate).slice(0, 10),
    todayDubai(),
    postedElsewhere
  );
  const derived = deriveRowStates(ctx, stored);
  const byId = new Map(derived.map((d) => [d.id, d]));
  const rows: WorkRow[] = stored.map((r) => {
    const d = byId.get(r.id);
    return d ? { ...r, status: d.status, errors: d.errors } : r;
  });
  if (opts.persist !== false) {
    for (const r of rows) {
      const before = stored.find((s) => s.id === r.id)!;
      if (before.status === r.status && JSON.stringify(before.errors) === JSON.stringify(r.errors))
        continue;
      await storage.updateMigrationBatchRow(batch.companyId, batch.id, r.id, {
        status: r.status,
        errors: r.errors,
      });
    }
  }
  // Totals use the account a row will really post to (a resolution may have remapped it).
  const remapped = computeTotals(
    rows.map((r) => ({
      fileType: r.fileType as MigrationFileType,
      status: r.status,
      data:
        r.fileType === "trial_balance" && r.resolution?.choice === "map_account"
          ? { ...r.data, accountCode: r.resolution.accountCode }
          : r.data,
    })),
    (code) => ctx.kindOfCode.get(code) ?? null,
    ctx.cutOverDate
  );
  const present = new Set<MigrationFileType>(
    (Object.keys(remapped.counts) as MigrationFileType[]).filter(
      (t) => (remapped.counts[t] ?? 0) > 0
    )
  );
  return {
    rows,
    ctx,
    totals: remapped,
    discrepancies: compareControls(controlsOf(batch), remapped, present),
    present,
    unresolved: rows.filter((r) => r.status === "unresolved").length,
  };
}

/** Persist totals and discrepancies and move the status the way the rows now allow. */
export async function settle(
  batch: MigrationBatch,
  state: BatchState,
  status?: MigrationBatchStatus
) {
  const required = scopeRequired(batch.scope as MigrationScope);
  const haveRequired = required.every((t) => state.present.has(t));
  let next = status ?? (batch.status as MigrationBatchStatus);
  if (next === "validated" && (!haveRequired || state.unresolved > 0)) next = "mapping";
  // Compare-and-set: only an editable batch may be settled; a concurrent writer that moved it on
  // (approve, post, reverse) must not have its status overwritten.
  const updated = await storage.updateMigrationBatchIf(batch.companyId, batch.id, EDITABLE, {
    computedTotals: state.totals as unknown as Record<string, unknown>,
    discrepancies: state.discrepancies as unknown as Record<string, unknown>[],
    status: next,
  });
  if (!updated) throw new DomainError("BATCH_STATE_CHANGED", 409);
  return updated;
}

const scopeRequired = (scope: MigrationScope): readonly MigrationFileType[] =>
  scope === "historical" ? [] : MIGRATION_SCOPE_FILES[scope].required;

// ─── Views ───────────────────────────────────────────────────────────────────

export function rowView(r: MigrationBatchRow) {
  const errors = (r.errors ?? []) as RowIssue[];
  return {
    id: r.id,
    fileType: r.fileType,
    rowNo: r.rowNo,
    status: r.status,
    importKey: r.importKey,
    naturalKey: r.naturalKey,
    data: r.data,
    errors,
    resolution: r.resolution ?? null,
    allowedResolutions: r.status === "unresolved" ? allowedResolutions(errors) : [],
    postedAt: r.postedAt,
  };
}

export async function batchView(companyId: string, batchId: string) {
  const batch = await loadBatch(companyId, batchId);
  const [files, counts] = await Promise.all([
    storage.getMigrationBatchFiles(companyId, batchId),
    storage.countMigrationBatchRows(companyId, batchId),
  ]);
  const rowCounts: Record<string, Record<string, number>> = {};
  for (const c of counts) (rowCounts[c.fileType] ??= {})[c.status] = c.count;
  const unresolved = counts
    .filter((c) => c.status === "unresolved")
    .reduce((n, c) => n + c.count, 0);
  const controls = controlsOf(batch);
  const discrepancies = (batch.discrepancies ?? []) as ControlDiscrepancy[];
  const tieOut = (batch.tieOut ?? null) as { ok?: boolean } | null;
  const checklist = buildMigrationChecklist({
    scope: batch.scope as MigrationScope,
    status: batch.status as MigrationBatchStatus,
    uploaded: files.map((f) => f.fileType as MigrationFileType),
    filesWithIssues: files.filter((f) => ((f.issues ?? []) as unknown[]).length > 0).length,
    unresolvedRows: unresolved,
    controlsSigned: !!controls,
    discrepancyCount: discrepancies.length,
    tieOutOk: tieOut ? tieOut.ok === true : null,
    completed: !!batch.completedAt,
  });
  return {
    id: batch.id,
    companyId: batch.companyId,
    scope: batch.scope,
    status: batch.status,
    sourceName: batch.sourceName,
    cutOverDate: String(batch.cutOverDate).slice(0, 10),
    capacity: {
      estimatedHours: num(batch.estimatedHours),
      actualHours: num(batch.actualHours),
      waitHours: num(batch.waitHours),
      implementationOwnerUserId: batch.implementationOwnerUserId,
      completedAt: batch.completedAt,
    },
    files: files.map((f) => ({
      fileType: f.fileType,
      fileName: f.fileName,
      contentSha256: f.contentSha256,
      byteSize: f.byteSize,
      rowCount: f.rowCount,
      mapping: f.mapping,
      headers: f.headers,
      issues: f.issues,
      uploadedAt: f.uploadedAt,
    })),
    rowCounts,
    unresolvedRows: unresolved,
    controls,
    computedTotals: batch.computedTotals ?? null,
    discrepancies,
    draftPlan: batch.draftPlan ?? null,
    draftedAt: batch.draftedAt,
    approvedBy: batch.approvedBy,
    approvedAt: batch.approvedAt,
    postedAt: batch.postedAt,
    tieOut: batch.tieOut ?? null,
    reversedAt: batch.reversedAt,
    reverseReason: batch.reverseReason,
    lastErrorCode: batch.lastErrorCode,
    checklist,
    createdAt: batch.createdAt,
    updatedAt: batch.updatedAt,
  };
}

export async function listBatches(companyId: string) {
  const batches = await storage.listMigrationBatches(companyId);
  return batches.map((b) => ({
    id: b.id,
    scope: b.scope,
    status: b.status,
    sourceName: b.sourceName,
    cutOverDate: String(b.cutOverDate).slice(0, 10),
    estimatedHours: num(b.estimatedHours),
    actualHours: num(b.actualHours),
    implementationOwnerUserId: b.implementationOwnerUserId,
    completedAt: b.completedAt,
    createdAt: b.createdAt,
  }));
}

export async function listRows(
  companyId: string,
  batchId: string,
  filter: { fileType?: string; status?: string; limit: number; offset: number }
) {
  await loadBatch(companyId, batchId);
  const rows = await storage.getMigrationBatchRows(companyId, batchId, filter);
  return rows.map(rowView);
}

// ─── Create ──────────────────────────────────────────────────────────────────

export interface CreateBatchInput {
  companyId: string;
  userId: string;
  scope: MigrationScope;
  sourceName: string;
  cutOverDate: string;
  estimatedHours: number;
  implementationOwnerUserId?: string | null;
}

/**
 * The implementation owner must belong to this company's side of the migration: a company member
 * or the firm staff assigned to it (or a firm role that sees every client). Anyone else, and a
 * user id that does not exist, get the same 404, so another tenant's user id is never confirmed.
 */
export async function assertOwnerEligible(companyId: string, userId: string): Promise<void> {
  const { rows } = await pq<{ firm_role: string | null; member: boolean; assigned: boolean }>(
    `SELECT u.firm_role,
            EXISTS (SELECT 1 FROM company_users cu
                     WHERE cu.company_id = $2 AND cu.user_id = u.id) AS member,
            EXISTS (SELECT 1 FROM firm_staff_assignments fa
                     WHERE fa.company_id = $2 AND fa.user_id = u.id) AS assigned
       FROM users u WHERE u.id = $1`,
    [userId, companyId]
  );
  const u = rows[0];
  if (!u || !(u.member || u.assigned || firmRoleSeesAllClients(u.firm_role))) {
    throw new DomainError("MIGRATION_OWNER_NOT_FOUND", 404);
  }
}

export async function createBatch(input: CreateBatchInput) {
  if (!(AVAILABLE_MIGRATION_SCOPES as readonly string[]).includes(input.scope)) {
    throw new DomainError("MIGRATION_SCOPE_NOT_AVAILABLE", 422, { scope: input.scope });
  }
  if (input.cutOverDate > todayDubai()) {
    throw new DomainError("MIGRATION_CUT_OVER_IN_FUTURE", 422);
  }
  if (input.implementationOwnerUserId) {
    await assertOwnerEligible(input.companyId, input.implementationOwnerUserId);
  }
  const batch = await storage.createMigrationBatch({
    companyId: input.companyId,
    scope: input.scope,
    status: "intake",
    sourceName: input.sourceName,
    cutOverDate: input.cutOverDate,
    estimatedHours: input.estimatedHours.toFixed(2),
    implementationOwnerUserId: input.implementationOwnerUserId ?? null,
    createdBy: input.userId,
  });
  log.info({ batchId: batch.id, companyId: input.companyId, scope: input.scope }, "Batch created");
  await recordAudit({
    userId: input.userId,
    companyId: input.companyId,
    action: "migration_batch.created",
    entityType: "migration_batch",
    entityId: batch.id,
    after: { scope: input.scope, estimatedHours: input.estimatedHours },
  });
  return batchView(input.companyId, batch.id);
}

// ─── Upload and preview ──────────────────────────────────────────────────────

export interface FileAnalysis {
  headers: string[];
  mapping: Record<string, string>;
  mappingSource: "explicit" | "template" | "auto";
  issues: Array<{ code: string; field?: string; message: string }>;
  rows: ReturnType<typeof normaliseRows>;
  unmapped: string[];
}

/** Parse, map and validate one file in isolation (no database). */
export function analyseFile(
  fileType: MigrationFileType,
  csv: string,
  explicit: Record<string, string> = {},
  fromTemplate = false
): FileAnalysis {
  const issues: FileAnalysis["issues"] = [];
  if (csv.length > MIGRATION_MAX_CHARS) {
    throw new DomainError("MIGRATION_FILE_TOO_LARGE", 422, { maxChars: MIGRATION_MAX_CHARS });
  }
  const table = parseCsvTable(csv);
  if (table.error) {
    issues.push({ code: "CSV_UNREADABLE", message: table.error });
    return { headers: [], mapping: {}, mappingSource: "auto", issues, rows: [], unmapped: [] };
  }
  if (table.rows.length > MIGRATION_MAX_ROWS) {
    throw new DomainError("MIGRATION_FILE_TOO_LARGE", 422, { maxRows: MIGRATION_MAX_ROWS });
  }
  // Open documents post in one transaction: refuse here, at load, what posting would refuse later.
  if (
    (fileType === "open_invoices" || fileType === "open_bills") &&
    table.rows.length > MAX_OPEN_DOCUMENT_ROWS
  ) {
    throw new DomainError("MIGRATION_FILE_TOO_LARGE", 422, { maxRows: MAX_OPEN_DOCUMENT_ROWS });
  }
  const m = resolveMapping(fileType, table.headers, explicit);
  for (const f of m.missing)
    issues.push({ code: "COLUMN_MISSING", field: f, message: `No column found for ${f}` });
  for (const f of m.invalid)
    issues.push({
      code: "COLUMN_MISSING",
      field: f,
      message: `The column mapped to ${f} is not in the file`,
    });
  const rows = issues.length ? [] : normaliseRows(fileType, table.headers, table.rows, m.mapping);
  if (!issues.length && !rows.length) {
    issues.push({ code: "COLUMN_MISSING", message: "The file has no data rows" });
  }
  return {
    headers: table.headers,
    mapping: m.mapping,
    mappingSource: Object.keys(explicit).length ? (fromTemplate ? "template" : "explicit") : "auto",
    issues,
    rows,
    unmapped: m.unmapped,
  };
}

async function effectiveMapping(
  companyId: string,
  sourceName: string,
  fileType: MigrationFileType,
  explicit: Record<string, string> | undefined
) {
  if (explicit && Object.keys(explicit).length) return { mapping: explicit, fromTemplate: false };
  const [t] = (await storage.listMigrationMappingTemplates(companyId, sourceName)).filter(
    (x) => x.fileType === fileType
  );
  return t
    ? { mapping: (t.mapping ?? {}) as Record<string, string>, fromTemplate: true }
    : { mapping: {}, fromTemplate: false };
}

/** Dry run: parse + map + validate a file against the books; writes nothing. */
export async function previewFile(input: {
  companyId: string;
  fileType: MigrationFileType;
  csv: string;
  sourceName: string;
  cutOverDate: string;
  mapping?: Record<string, string>;
  limit?: number;
}) {
  const { mapping, fromTemplate } = await effectiveMapping(
    input.companyId,
    input.sourceName,
    input.fileType,
    input.mapping
  );
  const a = analyseFile(input.fileType, input.csv, mapping, fromTemplate);
  const work: WorkRow[] = a.rows.map((r, i) => {
    const key = importKeyOf(input.companyId, input.fileType, r.naturalKey);
    return {
      id: String(i),
      fileType: input.fileType,
      rowNo: r.rowNo,
      importKey: key,
      naturalKey: r.naturalKey,
      status: r.autoExcluded ? "excluded" : "valid",
      data: r.data,
      errors: r.errors,
      resolution: r.autoExcluded ? { choice: "exclude", auto: r.autoExcluded } : null,
    };
  });
  const posted = await storage.getPostedMigrationKeys(
    input.companyId,
    work.map((w) => w.importKey)
  );
  const ctx = await loadRefContext(
    input.companyId,
    input.cutOverDate,
    todayDubai(),
    new Set(posted.keys())
  );
  const derived = deriveRowStates(ctx, work);
  const byId = new Map(derived.map((d) => [d.id, d]));
  const counts: Record<string, number> = {};
  const rows = work.map((w) => {
    const d = byId.get(w.id)!;
    counts[d.status] = (counts[d.status] ?? 0) + 1;
    return {
      rowNo: w.rowNo,
      status: d.status,
      importKey: w.importKey,
      data: w.data,
      errors: d.errors,
      allowedResolutions: d.status === "unresolved" ? allowedResolutions(d.errors) : [],
    };
  });
  const limit = input.limit ?? 200;
  return {
    fileType: input.fileType,
    headers: a.headers,
    mapping: a.mapping,
    mappingSource: a.mappingSource,
    unmappedHeaders: a.unmapped,
    issues: a.issues,
    rowCount: rows.length,
    counts,
    rows: rows.slice(0, limit),
    truncated: rows.length > limit,
  };
}

async function resetDraftFields(batch: MigrationBatch, status: MigrationBatchStatus) {
  const updated = await storage.updateMigrationBatchIf(batch.companyId, batch.id, EDITABLE, {
    status,
    draftPlan: null,
    draftedAt: null,
    draftedBy: null,
  });
  if (!updated) throw new DomainError("BATCH_STATE_CHANGED", 409);
  return updated;
}

export async function uploadFile(input: {
  companyId: string;
  batchId: string;
  userId: string;
  fileType: MigrationFileType;
  csv: string;
  fileName?: string | null;
  mapping?: Record<string, string>;
  saveTemplate?: boolean;
}) {
  const batch = await loadBatch(input.companyId, input.batchId);
  assertEditable(batch);
  if (!scopeAcceptsFile(batch.scope as MigrationScope, input.fileType)) {
    throw new DomainError("MIGRATION_FILE_NOT_IN_SCOPE", 422, {
      scope: batch.scope,
      fileType: input.fileType,
    });
  }
  const { mapping, fromTemplate } = await effectiveMapping(
    input.companyId,
    batch.sourceName,
    input.fileType,
    input.mapping
  );
  const a = analyseFile(input.fileType, input.csv, mapping, fromTemplate);
  await db.transaction(async (tx) => {
    await storage.upsertMigrationBatchFile(
      {
        companyId: input.companyId,
        batchId: batch.id,
        fileType: input.fileType,
        fileName: input.fileName ?? null,
        contentSha256: sha256Hex(input.csv),
        content: input.csv,
        byteSize: Buffer.byteLength(input.csv, "utf8"),
        rowCount: a.rows.length,
        mapping: a.mapping,
        headers: a.headers,
        issues: a.issues,
        uploadedBy: input.userId,
      },
      tx
    );
    await storage.replaceMigrationBatchRows(
      input.companyId,
      batch.id,
      input.fileType,
      a.rows.map((r) => ({
        companyId: input.companyId,
        batchId: batch.id,
        fileType: input.fileType,
        rowNo: r.rowNo,
        importKey: importKeyOf(input.companyId, input.fileType, r.naturalKey),
        naturalKey: r.naturalKey,
        status: r.autoExcluded ? "excluded" : "valid",
        data: r.data,
        errors: r.errors,
        resolution: r.autoExcluded ? { choice: "exclude", auto: r.autoExcluded } : null,
      })),
      tx
    );
  });
  if (input.saveTemplate && !a.issues.length) {
    await storage.upsertMigrationMappingTemplate({
      companyId: input.companyId,
      sourceName: batch.sourceName,
      fileType: input.fileType,
      mapping: a.mapping,
      createdBy: input.userId,
    });
  }
  const moved = await resetDraftFields(batch, "mapping");
  const state = await refreshBatch(moved);
  await settle(moved, state, "mapping");
  log.info(
    {
      batchId: batch.id,
      companyId: input.companyId,
      fileType: input.fileType,
      rows: a.rows.length,
    },
    "File uploaded"
  );
  await recordAudit({
    userId: input.userId,
    companyId: input.companyId,
    action: "migration_batch.file_uploaded",
    entityType: "migration_batch",
    entityId: batch.id,
    after: { fileType: input.fileType, rows: a.rows.length, sha256: sha256Hex(input.csv) },
  });
  return batchView(input.companyId, batch.id);
}

// ─── Resolve rows ────────────────────────────────────────────────────────────

export async function resolveRow(input: {
  companyId: string;
  batchId: string;
  rowId: string;
  userId: string;
  action: MigrationResolutionAction;
  accountCode?: string;
}) {
  const batch = await loadBatch(input.companyId, input.batchId);
  assertEditable(batch);
  const row = await storage.getMigrationBatchRow(input.companyId, batch.id, input.rowId);
  if (!row) throw new DomainError("MIGRATION_ROW_NOT_FOUND", 404);
  if (row.status !== "unresolved") throw new DomainError("MIGRATION_ROW_NOT_UNRESOLVED", 409);
  const allowed = allowedResolutions((row.errors ?? []) as RowIssue[]);
  if (!allowed.includes(input.action)) {
    throw new DomainError("MIGRATION_RESOLUTION_INVALID", 422, { allowed });
  }
  let resolution: Record<string, unknown> = { choice: input.action };
  if (input.action === "map_account") {
    const { rows } = await pq<{ code: string }>(
      `SELECT code FROM accounts WHERE company_id = $1 AND code = $2 AND is_active AND NOT is_archived`,
      [input.companyId, input.accountCode ?? ""]
    );
    if (!rows[0]) throw new DomainError("MIGRATION_RESOLUTION_INVALID", 422, { allowed: [] });
    resolution = { choice: "map_account", accountCode: rows[0].code };
  }
  await storage.updateMigrationBatchRow(input.companyId, batch.id, row.id, {
    resolution,
    status: input.action === "exclude" ? "excluded" : "valid",
  });
  const moved = batch.status === "draft" ? await resetDraftFields(batch, "mapping") : batch;
  const state = await refreshBatch(moved);
  await settle(moved, state);
  await recordAudit({
    userId: input.userId,
    companyId: input.companyId,
    action: "migration_batch.row_resolved",
    entityType: "migration_batch",
    entityId: batch.id,
    after: { rowId: row.id, fileType: row.fileType, resolution: input.action },
  });
  return batchView(input.companyId, batch.id);
}

/** Undo a customer's exclusion (an automatic zero-balance exclusion cannot be undone). */
export async function reinstateRow(input: {
  companyId: string;
  batchId: string;
  rowId: string;
  userId: string;
}) {
  const batch = await loadBatch(input.companyId, input.batchId);
  assertEditable(batch);
  const row = await storage.getMigrationBatchRow(input.companyId, batch.id, input.rowId);
  if (!row) throw new DomainError("MIGRATION_ROW_NOT_FOUND", 404);
  const res = (row.resolution ?? null) as { auto?: string } | null;
  if (row.status !== "excluded" || !row.resolution || res?.auto) {
    throw new DomainError("MIGRATION_ROW_NOT_UNRESOLVED", 409);
  }
  await storage.updateMigrationBatchRow(input.companyId, batch.id, row.id, {
    resolution: null,
    status: "valid",
  });
  const moved = batch.status === "draft" ? await resetDraftFields(batch, "mapping") : batch;
  const state = await refreshBatch(moved);
  await settle(moved, state);
  return batchView(input.companyId, batch.id);
}

// ─── Controls, validate, draft, approve ──────────────────────────────────────

export async function recordControls(input: {
  companyId: string;
  batchId: string;
  userId: string;
  controls: Omit<SignedControls, "recordedBy" | "recordedAt">;
}) {
  const batch = await loadBatch(input.companyId, input.batchId);
  assertEditable(batch);
  const signed: SignedControls = {
    ...input.controls,
    recordedBy: input.userId,
    recordedAt: new Date().toISOString(),
  };
  const withControls =
    (await storage.updateMigrationBatchIf(batch.companyId, batch.id, null, {
      controls: signed as unknown as Record<string, unknown>,
    })) ?? batch;
  const state = await refreshBatch(withControls);
  await settle(withControls, state);
  await recordAudit({
    userId: input.userId,
    companyId: input.companyId,
    action: "migration_batch.controls_signed",
    entityType: "migration_batch",
    entityId: batch.id,
    after: { signedBy: signed.signedBy, signedOn: signed.signedOn },
  });
  return batchView(input.companyId, batch.id);
}

export async function validateBatch(companyId: string, batchId: string) {
  const batch = await loadBatch(companyId, batchId);
  if (!isEditable(batch.status)) return batchView(companyId, batchId);
  const state = await refreshBatch(batch);
  const files = await storage.getMigrationBatchFiles(companyId, batchId);
  const clean = files.every((f) => ((f.issues ?? []) as unknown[]).length === 0);
  const ok = clean && state.unresolved === 0 && state.present.size > 0;
  const keepDraft = batch.status === "draft" && ok;
  await settle(batch, state, keepDraft ? "draft" : ok ? "validated" : "mapping");
  return batchView(companyId, batchId);
}

export async function createDraft(input: { companyId: string; batchId: string; userId: string }) {
  const batch = await loadBatch(input.companyId, input.batchId);
  if (batch.status === "draft") return batchView(input.companyId, batch.id);
  if (batch.status !== "mapping" && batch.status !== "validated") {
    throw new DomainError("MIGRATION_INVALID_STATE", 409, { status: batch.status });
  }
  const state = await refreshBatch(batch);
  const required = scopeRequired(batch.scope as MigrationScope);
  const missing = required.filter((t) => !state.present.has(t));
  if (missing.length) throw new DomainError("MIGRATION_REQUIRED_FILE_MISSING", 422, { missing });
  const files = await storage.getMigrationBatchFiles(input.companyId, batch.id);
  if (files.some((f) => ((f.issues ?? []) as unknown[]).length > 0)) {
    throw new DomainError("MIGRATION_REQUIRED_FILE_MISSING", 422, {
      missing: files.filter((f) => ((f.issues ?? []) as unknown[]).length).map((f) => f.fileType),
    });
  }
  if (state.unresolved > 0) {
    throw new DomainError("MIGRATION_UNRESOLVED_ROWS", 422, { unresolved: state.unresolved });
  }
  const plan = {
    nothingPostedYet: true,
    counts: state.totals.counts,
    totals: state.totals,
    steps: [
      "opening_stock",
      "open_invoices",
      "open_bills",
      "trial_balance",
      "invoice_payments",
    ].filter((t) => state.present.has(t as MigrationFileType)),
  };
  await storage.updateMigrationBatchIf(batch.companyId, batch.id, null, {
    status: "draft",
    draftPlan: plan as unknown as Record<string, unknown>,
    draftedAt: new Date(),
    draftedBy: input.userId,
    computedTotals: state.totals as unknown as Record<string, unknown>,
    discrepancies: state.discrepancies as unknown as Record<string, unknown>[],
  });
  await recordAudit({
    userId: input.userId,
    companyId: input.companyId,
    action: "migration_batch.draft_created",
    entityType: "migration_batch",
    entityId: batch.id,
    after: { counts: state.totals.counts },
  });
  return batchView(input.companyId, batch.id);
}

/** Throw the control-total error naming every discrepancy. */
export function assertNoDiscrepancies(discrepancies: ControlDiscrepancy[]): void {
  if (discrepancies.length) {
    throw new DomainError("MIGRATION_CONTROL_TOTAL_MISMATCH", 422, { discrepancies });
  }
}

export async function discardDraft(input: { companyId: string; batchId: string; userId: string }) {
  const batch = await loadBatch(input.companyId, input.batchId);
  if (batch.status !== "draft" && batch.status !== "approved") {
    throw new DomainError("MIGRATION_INVALID_STATE", 409, { status: batch.status });
  }
  await storage.updateMigrationBatchIf(batch.companyId, batch.id, ["draft", "approved"], {
    status: "mapping",
    draftPlan: null,
    draftedAt: null,
    draftedBy: null,
    approvedBy: null,
    approvedAt: null,
  });
  await recordAudit({
    userId: input.userId,
    companyId: input.companyId,
    action: "migration_batch.draft_discarded",
    entityType: "migration_batch",
    entityId: batch.id,
  });
  return batchView(input.companyId, batch.id);
}

/**
 * The customer's approval: the actor must be a company owner (a direct membership) and must not be
 * firm staff. An owner row alone is not proof of a client: firm staff can hold one (they created
 * the company, accepted an owner invitation, or were assigned onto an existing owner row). So the
 * test is about the person, not the row: any firm role, platform admin, membership of a firm that serves
 * this company (an active client link, engagement letter, grant or staff assignment), a staff
 * assignment for this company or a firm-created grant on it refuses the approval. Membership of
 * an unrelated firm does not: that person is a client here.
 */
export async function assertCompanyOwner(companyId: string, userId: string): Promise<void> {
  const { rows } = await pq<{ role: string }>(
    `SELECT role FROM company_users WHERE company_id = $1 AND user_id = $2`,
    [companyId, userId]
  );
  if (rows[0]?.role !== "owner") {
    throw new DomainError("MIGRATION_OWNER_APPROVAL_REQUIRED", 403);
  }
  const { rows: ev } = await pq<{
    has_firm_role: boolean;
    is_admin: boolean;
    is_member: boolean;
    has_assignment: boolean;
    has_grant: boolean;
  }>(
    `SELECT (u.firm_role IS NOT NULL) AS has_firm_role,
            COALESCE(u.is_admin, false) AS is_admin,
            EXISTS (SELECT 1 FROM firm_members fm
                     WHERE fm.user_id = u.id
                       AND fm.firm_id IN (
                         SELECT l.firm_id FROM firm_client_links l
                          WHERE l.company_id = $1 AND l.status = 'active'
                         UNION SELECT e.firm_id FROM firm_engagement_letters e
                          WHERE e.company_id = $1
                         UNION SELECT g.firm_id FROM firm_company_grants g
                          WHERE g.company_id = $1
                         UNION SELECT sm.firm_id FROM firm_members sm
                           JOIN firm_staff_assignments sa ON sa.user_id = sm.user_id
                          WHERE sa.company_id = $1)) AS is_member,
            EXISTS (SELECT 1 FROM firm_staff_assignments fsa
                     WHERE fsa.user_id = u.id AND fsa.company_id = $1) AS has_assignment,
            EXISTS (SELECT 1 FROM firm_company_grants fcg
                     WHERE fcg.user_id = u.id AND fcg.company_id = $1) AS has_grant
       FROM users u WHERE u.id = $2`,
    [companyId, userId]
  );
  const e = ev[0];
  const route = e
    ? firmStaffRoute({
        hasFirmRole: e.has_firm_role,
        isPlatformAdmin: e.is_admin,
        isFirmMember: e.is_member,
        hasAssignment: e.has_assignment,
        hasFirmGrant: e.has_grant,
      })
    : null;
  if (route) throw new DomainError("MIGRATION_APPROVER_IS_FIRM_STAFF", 403, { route });
}

export async function approveBatch(input: { companyId: string; batchId: string; userId: string }) {
  await assertCompanyOwner(input.companyId, input.userId);
  const batch = await loadBatch(input.companyId, input.batchId);
  if (batch.status !== "draft") {
    throw new DomainError("MIGRATION_INVALID_STATE", 409, { status: batch.status });
  }
  const state = await refreshBatch(batch);
  if (state.unresolved > 0) {
    throw new DomainError("MIGRATION_UNRESOLVED_ROWS", 422, { unresolved: state.unresolved });
  }
  await storage.updateMigrationBatchIf(batch.companyId, batch.id, ["draft"], {
    computedTotals: state.totals as unknown as Record<string, unknown>,
    discrepancies: state.discrepancies as unknown as Record<string, unknown>[],
  });
  // Any mismatch blocks approval and names the discrepancy (which control, expected, actual).
  assertNoDiscrepancies(state.discrepancies);
  const approved = await storage.updateMigrationBatchIf(batch.companyId, batch.id, ["draft"], {
    status: "approved",
    approvedBy: input.userId,
    approvedAt: new Date(),
    lastErrorCode: null,
  });
  if (!approved) throw new DomainError("MIGRATION_INVALID_STATE", 409);
  await recordAudit({
    userId: input.userId,
    companyId: input.companyId,
    action: "migration_batch.approved",
    entityType: "migration_batch",
    entityId: batch.id,
    after: { counts: state.totals.counts },
  });
  return batchView(input.companyId, batch.id);
}

// ─── Evidence ────────────────────────────────────────────────────────────────

export async function evidenceOf(companyId: string, batchId: string, fileType: MigrationFileType) {
  await loadBatch(companyId, batchId);
  const [file] = (
    await storage.getMigrationBatchFiles(companyId, batchId, { withContent: true })
  ).filter((f) => f.fileType === fileType);
  if (!file) throw new DomainError("MIGRATION_FILE_NOT_FOUND", 404);
  return { content: file.content, sha256: file.contentSha256, fileName: file.fileName };
}

// ─── Mapping templates ───────────────────────────────────────────────────────

export async function listTemplates(companyId: string, sourceName?: string) {
  const rows = await storage.listMigrationMappingTemplates(companyId, sourceName);
  return rows.map((t) => ({
    id: t.id,
    sourceName: t.sourceName,
    fileType: t.fileType,
    mapping: t.mapping,
    updatedAt: t.updatedAt,
  }));
}

export async function saveTemplate(input: {
  companyId: string;
  userId: string;
  sourceName: string;
  fileType: MigrationFileType;
  mapping: Record<string, string>;
}) {
  const known = new Set(MIGRATION_FILE_SPECS[input.fileType].columns.map((c) => c.field));
  const unknown = Object.keys(input.mapping).filter((f) => !known.has(f));
  if (unknown.length) throw new DomainError("MIGRATION_MAPPING_INVALID", 422, { fields: unknown });
  const row = await storage.upsertMigrationMappingTemplate({
    companyId: input.companyId,
    sourceName: input.sourceName,
    fileType: input.fileType,
    mapping: input.mapping,
    createdBy: input.userId,
  });
  await recordAudit({
    userId: input.userId,
    companyId: input.companyId,
    action: "migration_mapping_template.saved",
    entityType: "migration_mapping_template",
    entityId: row.id,
    after: { sourceName: input.sourceName, fileType: input.fileType },
  });
  return { id: row.id, sourceName: row.sourceName, fileType: row.fileType, mapping: row.mapping };
}

export async function deleteTemplate(companyId: string, userId: string, templateId: string) {
  const ok = await storage.deleteMigrationMappingTemplate(companyId, templateId);
  if (!ok) throw new DomainError("MIGRATION_TEMPLATE_NOT_FOUND", 404);
  await recordAudit({
    userId,
    companyId,
    action: "migration_mapping_template.deleted",
    entityType: "migration_mapping_template",
    entityId: templateId,
  });
}
