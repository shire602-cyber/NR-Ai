import { assertUploadSize } from "../http/upload-errors";
import { DomainError } from "../errors";
import type { Express, Request, Response } from "express";
import crypto from "node:crypto";
import { Router } from "express";
import { z } from "zod";

import { AppError, NotFoundError, ValidationError } from "../errors";
import { storage } from "../storage";
import { db } from "../db";
import { eq } from "drizzle-orm";
import { vatWorkpapers } from "@shared/schema";
import { denyClientAccess } from "./firm/shared";
import {
  assertFirmLinkAllowsWrite,
  type FirmContext,
  firmLinkAccessLevel,
  isFirmClient,
} from "../services/firm/scope";
import { authMiddleware } from "../middleware/auth";
import { firmContextOf, requireFirmAdmin } from "../middleware/rbac";
import { canPrepareFirmWorkpaper, canReviewFirmWorkpaper } from "../../shared/access";
import { vatIssueRows, vatRowImportPayload } from "../../shared/vat-workpaper-grid";
import { asyncHandler } from "../middleware/errorHandler";
import {
  deleteObject,
  getObject,
  hasDurableObjectStore,
  putObject,
  VAT_EVIDENCE_PREFIX,
} from "../services/fileStorage";
import { createLogger } from "../config/logger";
import { recordAudit } from "../services/audit.service";
import { resolveAccessibleClientIds } from "../services/firm-command-center.service";
import { requireFirmCompanyMfa } from "../services/security/policy";
import {
  addVatWorkpaperRow,
  addVatWorkpaperRowsBulk,
  bulkUpdateVatWorkpaperRowStatus,
  createVatWorkpaper,
  deleteVatWorkpaperRow,
  postVatWorkpaperRowToLedger,
  pullVatWorkpaperRowsFromBooks,
  generateVatReturnFromWorkpaper,
  getVatWorkpaperDetail,
  withEngineBox14,
  listVatWorkpapers,
  normalizeWorkpaperStatus,
  recalculateVatWorkpaper,
  resolveFirmVatWorkpaperListCompanies,
  scanVatWorkpaperEvidence,
  updateVatWorkpaperRow,
  updateVatWorkpaperStatus,
  VAT_WORKPAPER_CATEGORIES,
  type VatWorkpaperCategory,
} from "../services/firm-vat-workspace.service";
import { strictBody } from "../http/strict-body";
import { parsedBody } from "../http/parsed-body";
import {
  vatWorkpaperBulkRowsBody,
  vatWorkpaperBulkStatusBody,
  vatWorkpaperRowBody,
  vatWorkpaperRowPatchBody,
  vatWorkpaperStatusBody,
} from "../../shared/validators/vat";
import {
  buildVatWorkpaperTemplateWorkbook,
  buildVatWorkpaperWorkbook,
  parseVatWorkbookRows,
  vatWorkpaperExportFilename,
} from "../services/vat-workpaper-export.service";

const logger = createLogger("firm-vat-workspace-routes");

const uuidParamSchema = z.object({ id: z.string().guid() });
const rowParamSchema = z.object({ id: z.string().guid(), rowId: z.string().guid() });
const attachmentParamSchema = z.object({ id: z.string().guid(), attachmentId: z.string().guid() });

const vatRowSchema = z.object({
  rowCategory: z.enum(VAT_WORKPAPER_CATEGORIES),
  vat201Box: z.string().trim().optional().nullable(),
  invoiceNumber: z.string().trim().max(120).optional().nullable(),
  documentDate: z.string().optional().nullable(),
  counterpartyName: z.string().trim().max(255).optional().nullable(),
  counterpartyTrn: z.string().trim().max(32).optional().nullable(),
  emirate: z.string().trim().max(80).optional().nullable(),
  taxableAmount: z.coerce.number().optional().nullable(),
  vatAmount: z.coerce.number().optional().nullable(),
  adjustmentAmount: z.coerce.number().optional().nullable(),
  grossAmount: z.coerce.number().optional().nullable(),
  status: z.enum(["draft", "approved", "excluded"]).optional(),
  sourceMethod: z.enum(["manual", "ocr", "import", "generated"]).optional(),
  sourceDocumentType: z.string().trim().max(80).optional().nullable(),
  sourceDocumentId: z.string().guid().optional().nullable(),
  notes: z.string().trim().max(4000).optional().nullable(),
  auditReason: z.string().trim().max(2000).optional().nullable(),
  vatOverrideReason: z.string().trim().max(2000).optional().nullable(),
});

const createWorkpaperSchema = z.object({
  companyId: z.string().guid(),
  periodStart: z.string(),
  periodEnd: z.string(),
  dueDate: z.string().optional().nullable(),
  reviewerUserId: z.string().guid().optional().nullable(),
  notes: z.string().trim().max(4000).optional().nullable(),
});

const scanSchema = z.object({
  attachment: z.object({
    fileName: z.string().trim().min(1).max(255),
    mimeType: z.string().trim().min(1).max(120),
    fileDataBase64: z.string().optional().nullable(),
    extractedText: z.string().max(100000).optional().nullable(),
    extractionJson: z.record(z.string(), z.unknown()).optional(),
  }),
  draftRow: vatRowSchema.extend({
    rowCategory: z
      .enum(VAT_WORKPAPER_CATEGORIES)
      .default("standard_expense" as VatWorkpaperCategory),
    status: z.enum(["draft"]).optional(),
    sourceMethod: z.enum(["ocr"]).optional(),
  }),
});

const VAT_IMPORT_MAX_ROWS = 2000;

const importFileSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  fileDataBase64: z.string().min(1),
  defaultEmirate: z.string().trim().max(40).optional(),
});

const VAT_EVIDENCE_MIME_TYPES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
  "text/plain",
  "text/csv",
  "application/json",
  "application/octet-stream",
]);

function requireVatEvidenceStorage(): void {
  if (!hasDurableObjectStore()) {
    throw new DomainError(
      "VAT_EVIDENCE_STORAGE_UNAVAILABLE",
      503,
      undefined,
      "VAT evidence requires private object storage. Configure Vercel Blob or S3-compatible storage."
    );
  }
}

async function persistEvidenceUpload(attachment: z.infer<typeof scanSchema>["attachment"]) {
  const { fileDataBase64, ...withoutData } = attachment;
  if (!fileDataBase64) return { ...withoutData, filePath: null };

  if (!VAT_EVIDENCE_MIME_TYPES.has(attachment.mimeType)) {
    throw new ValidationError("Unsupported VAT evidence file type");
  }

  const rawBase64 = fileDataBase64.replace(/^data:[^;]+;base64,/, "");
  const buffer = Buffer.from(rawBase64, "base64");
  if (buffer.length === 0) throw new ValidationError("VAT evidence upload is empty");
  assertUploadSize(buffer.length);
  requireVatEvidenceStorage();

  const filePath = await putObject(
    VAT_EVIDENCE_PREFIX,
    crypto.randomUUID(),
    buffer,
    attachment.mimeType
  );
  return {
    ...withoutData,
    filePath,
    extractionJson: {
      ...(withoutData.extractionJson ?? {}),
      uploadedBytes: buffer.length,
      storedAt: new Date().toISOString(),
    },
  };
}

async function accessibleClientIdsFor(req: Request): Promise<string[]> {
  const { id: userId, firmRole } = req.user!;
  return resolveAccessibleClientIds(userId, firmRole ?? null);
}

async function requireCompanyAccess(
  req: Request,
  res: Response,
  companyId: string
): Promise<boolean> {
  const accessible = await accessibleClientIdsFor(req);
  if (!accessible.includes(companyId)) {
    // Own-firm client the caller is not assigned: 403. Anything else: 404 (shared rule).
    await denyClientAccess(res, companyId);
    return false;
  }
  return true;
}

async function requireWorkpaperAccess(req: Request, res: Response, workpaperId: string) {
  // Load only the owning company first, so a foreign workpaper's rows are never read.
  const [owner] = await db
    .select({ companyId: vatWorkpapers.companyId })
    .from(vatWorkpapers)
    .where(eq(vatWorkpapers.id, workpaperId))
    .limit(1);
  if (!owner) throw new NotFoundError("VAT workpaper");
  const accessible = await accessibleClientIdsFor(req);
  if (!accessible.includes(owner.companyId)) {
    // Own-firm client the caller is not assigned: 403 (RBAC). Another tenant's row: the
    // same 404 as a missing id.
    if (await isFirmClient(firmContextOf(res), owner.companyId)) {
      res.status(403).json({ message: "Access denied to this client" });
      return null;
    }
    throw new NotFoundError("VAT workpaper");
  }
  return getVatWorkpaperDetail(workpaperId);
}

export type WorkpaperSide = "prepare" | "review" | null;

/** "transition": the handler decides the side per status transition (statusSide). */
export type WorkpaperWriteSide = "prepare" | "review" | "transition";

/**
 * T-699: every write route of this router and the maker-checker side it needs, declared one by
 * one. A write that is not listed here is refused (fail closed), never defaulted to the maker
 * side. Building the workpaper (create, rows, pull/import/scan, row status, recalculate) is the
 * maker side; generating the return is the checker side; status changes are decided per
 * transition. Reads need neither.
 */
export const WORKPAPER_WRITE_ROUTES: ReadonlyArray<{
  method: "post" | "patch" | "delete";
  path: string;
  side: WorkpaperWriteSide;
}> = [
  { method: "post", path: "/", side: "prepare" },
  { method: "post", path: "/:id/rows", side: "prepare" },
  { method: "patch", path: "/:id/rows/:rowId", side: "prepare" },
  { method: "delete", path: "/:id/rows/:rowId", side: "prepare" },
  { method: "post", path: "/:id/rows/:rowId/post", side: "prepare" },
  { method: "post", path: "/:id/scan", side: "prepare" },
  { method: "post", path: "/:id/pull-from-books", side: "prepare" },
  { method: "post", path: "/:id/import-file", side: "prepare" },
  { method: "post", path: "/:id/rows/bulk", side: "prepare" },
  { method: "post", path: "/:id/rows/bulk-status", side: "prepare" },
  { method: "post", path: "/:id/recalculate", side: "prepare" },
  { method: "post", path: "/:id/generate-return", side: "review" },
  { method: "patch", path: "/:id/status", side: "transition" },
];

// Express matching: case-insensitive, optional trailing slash, ":param" is one segment.
const WORKPAPER_WRITE_PATTERNS = WORKPAPER_WRITE_ROUTES.map((r) => ({
  ...r,
  pattern: new RegExp(`^${r.path === "/" ? "" : r.path.replace(/:\w+/g, "[^/]+")}/?$`, "i"),
}));

/**
 * The side a request needs: null for reads, "undeclared" for a write route that is not in
 * WORKPAPER_WRITE_ROUTES (refused), else the declared side ("transition" is decided by the
 * handler from the status change).
 */
export function workpaperRequestSide(
  method: string,
  path: string
): WorkpaperWriteSide | null | "undeclared" {
  const m = method.toUpperCase();
  if (m === "GET" || m === "HEAD" || m === "OPTIONS") return null;
  const hit = WORKPAPER_WRITE_PATTERNS.find(
    (r) => r.method.toUpperCase() === m && r.pattern.test(path)
  );
  return hit ? hit.side : "undeclared";
}

/**
 * T-703: a "view" client link is read-only. Every workpaper write needs the link-capped company
 * role to hold documents.write, so a view link refuses 403 FIRM_LINK_READ_ONLY (reads stay open).
 */
async function assertLinkAllowsWorkpaperWrite(res: Response, companyId: string): Promise<void> {
  await assertFirmLinkAllowsWrite(firmContextOf(res), [companyId], "documents.write");
}

/**
 * T-760: the link recheck run inside a service transaction, with the link rows share-locked.
 * A downgrade is refused by assertFirmLinkAllowsWrite; a revoked or expired link drops out of its
 * query, so the client scope is checked too and the company becomes a 404 (as on the read routes).
 */
export async function recheckLinkInTx(
  ctx: FirmContext,
  companyId: string,
  permission: Parameters<typeof assertFirmLinkAllowsWrite>[2],
  tx: unknown
): Promise<void> {
  const conn = tx as Parameters<typeof assertFirmLinkAllowsWrite>[3];
  await assertFirmLinkAllowsWrite(ctx, [companyId], permission, conn, "share");
  if (!ctx.platformAdmin && !(await isFirmClient(ctx, companyId, conn, "share"))) {
    throw new NotFoundError("VAT workpaper");
  }
}

async function requireWorkpaperWriteAccess(req: Request, res: Response, workpaperId: string) {
  const detail = await requireWorkpaperAccess(req, res, workpaperId);
  if (!detail) return null;
  await assertLinkAllowsWorkpaperWrite(res, detail.workpaper.companyId);
  return detail;
}

/** Draft <-> prepared is the maker side; review, send-back, file and lock the checker side. */
export function statusSide(from: string, to: string): Exclude<WorkpaperSide, null> {
  const current = normalizeWorkpaperStatus(from);
  if (to === "draft" || (to === "prepared" && current === "draft")) return "prepare";
  return "review";
}

function hasWorkpaperSide(res: Response, side: Exclude<WorkpaperSide, null>): boolean {
  const role = firmContextOf(res).role;
  const ok = side === "prepare" ? canPrepareFirmWorkpaper(role) : canReviewFirmWorkpaper(role);
  if (!ok) {
    res.status(403).json({
      message:
        side === "prepare"
          ? "Your firm role cannot prepare VAT workpapers"
          : "Your firm role cannot review, file or lock VAT workpapers",
      code: side === "prepare" ? "FIRM_WORKPAPER_PREPARE_DENIED" : "FIRM_WORKPAPER_REVIEW_DENIED",
      role,
    });
  }
  return ok;
}

export function registerFirmVatWorkspaceRoutes(app: Express): void {
  const router = Router();

  router.use(authMiddleware);
  router.use(requireFirmAdmin());
  // Maker-checker by firm role (shared/access.ts canPrepare/canReviewFirmWorkpaper).
  router.use((req: Request, res: Response, next) => {
    const side = workpaperRequestSide(req.method, req.path);
    if (side === "undeclared") {
      // T-699: fail closed. A write route must be declared in WORKPAPER_WRITE_ROUTES.
      res.status(403).json({
        message: "This VAT workpaper action has no declared access side",
        code: "FIRM_WORKPAPER_SIDE_UNDECLARED",
      });
      return;
    }
    if (side && side !== "transition" && !hasWorkpaperSide(res, side)) return;
    next();
  });

  router.get(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      const companyId = typeof req.query.companyId === "string" ? req.query.companyId : undefined;
      const accessible = await accessibleClientIdsFor(req);
      const targetIds = await resolveFirmVatWorkpaperListCompanies(accessible, companyId);
      if (!(await requireFirmCompanyMfa(req.user!, res, targetIds))) return;
      const workpapers = await listVatWorkpapers(targetIds);
      res.json({ workpapers });
    })
  );

  router.post(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = createWorkpaperSchema.parse(req.body);
      if (!(await requireCompanyAccess(req, res, parsed.companyId))) return;
      await assertLinkAllowsWorkpaperWrite(res, parsed.companyId);

      const workpaper = await createVatWorkpaper({
        ...parsed,
        createdBy: req.user!.id,
      });

      await recordAudit({
        userId: req.user?.id,
        companyId: workpaper.companyId,
        action: "firm_vat_workpaper_create",
        entityType: "vat_workpaper",
        entityId: workpaper.id,
        after: workpaper,
        req,
      });

      res.status(201).json(workpaper);
    })
  );

  // Registered before '/:id' so the literal path wins over the uuid matcher.
  router.get(
    "/template",
    asyncHandler(async (_req: Request, res: Response) => {
      const buffer = await buildVatWorkpaperTemplateWorkbook();
      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      );
      res.setHeader(
        "Content-Disposition",
        'attachment; filename="muhasib-vat-workpaper-template.xlsx"'
      );
      res.send(buffer);
    })
  );

  router.get(
    "/:id",
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = uuidParamSchema.safeParse(req.params);
      if (!parsed.success) return res.status(400).json({ message: "Invalid VAT workpaper id" });
      const detail = await requireWorkpaperAccess(req, res, parsed.data.id);
      if (!detail) return;
      // T-760: the caller firm's link level, so the client can show a read-only workspace.
      const accessLevel = await firmLinkAccessLevel(firmContextOf(res), detail.workpaper.companyId);
      res.json({ ...(await withEngineBox14(detail)), accessLevel });
    })
  );

  router.post(
    "/:id/rows",
    strictBody(vatWorkpaperRowBody, { allowServerOwned: ["status"] }),
    asyncHandler(async (req: Request, res: Response) => {
      const parsedParams = uuidParamSchema.safeParse(req.params);
      if (!parsedParams.success)
        return res.status(400).json({ message: "Invalid VAT workpaper id" });
      const detail = await requireWorkpaperWriteAccess(req, res, parsedParams.data.id);
      if (!detail) return;

      const parsed = parsedBody<z.output<typeof vatWorkpaperRowBody>>(req);
      const row = await addVatWorkpaperRow(parsedParams.data.id, req.user!.id, parsed);
      await recordAudit({
        userId: req.user?.id,
        companyId: detail.workpaper.companyId,
        action: "firm_vat_workpaper_row_create",
        entityType: "vat_workpaper_row",
        entityId: row.id,
        after: row,
        req,
      });
      res.status(201).json(row);
    })
  );

  router.patch(
    "/:id/rows/:rowId",
    strictBody(vatWorkpaperRowPatchBody, { allowServerOwned: ["status"] }),
    asyncHandler(async (req: Request, res: Response) => {
      const parsedParams = rowParamSchema.safeParse(req.params);
      if (!parsedParams.success)
        return res.status(400).json({ message: "Invalid VAT workpaper row id" });
      const detail = await requireWorkpaperWriteAccess(req, res, parsedParams.data.id);
      if (!detail) return;

      const parsed = parsedBody<z.output<typeof vatWorkpaperRowPatchBody>>(req);
      const row = await updateVatWorkpaperRow(
        parsedParams.data.id,
        parsedParams.data.rowId,
        req.user!.id,
        parsed
      );
      await recordAudit({
        userId: req.user?.id,
        companyId: detail.workpaper.companyId,
        action: "firm_vat_workpaper_row_update",
        entityType: "vat_workpaper_row",
        entityId: row.id,
        after: row,
        req,
      });
      res.json(row);
    })
  );

  router.delete(
    "/:id/rows/:rowId",
    asyncHandler(async (req: Request, res: Response) => {
      const parsedParams = rowParamSchema.safeParse(req.params);
      if (!parsedParams.success)
        return res.status(400).json({ message: "Invalid VAT workpaper row id" });
      const detail = await requireWorkpaperWriteAccess(req, res, parsedParams.data.id);
      if (!detail) return;
      // T-617: deleting a posted row reverses its journal, so it needs ledger.post on the link; the service rechecks for every row.
      // The service checks it on the row it loads, inside its transaction (T-703).
      const result = await deleteVatWorkpaperRow(
        parsedParams.data.id,
        parsedParams.data.rowId,
        (tx) => recheckLinkInTx(firmContextOf(res), detail.workpaper.companyId, "ledger.post", tx)
      );
      await recordAudit({
        userId: req.user?.id,
        companyId: detail.workpaper.companyId,
        action: "firm_vat_workpaper_row_delete",
        entityType: "vat_workpaper_row",
        entityId: parsedParams.data.rowId,
        req,
      });
      res.json(result);
    })
  );

  // Post a manual VAT sales row to the general ledger (so it shows up across
  // the books). Idempotent per row; reversed if the row is later deleted.
  router.post(
    "/:id/rows/:rowId/post",
    asyncHandler(async (req: Request, res: Response) => {
      const parsedParams = rowParamSchema.safeParse(req.params);
      if (!parsedParams.success)
        return res.status(400).json({ message: "Invalid VAT workpaper row id" });
      const detail = await requireWorkpaperWriteAccess(req, res, parsedParams.data.id);
      if (!detail) return;
      // T-617: posting to the client's ledger needs the client owner's link level to allow it.
      await assertFirmLinkAllowsWrite(
        firmContextOf(res),
        [detail.workpaper.companyId],
        "ledger.post"
      );

      const result = await postVatWorkpaperRowToLedger(
        parsedParams.data.id,
        parsedParams.data.rowId,
        req.user!.id,
        // T-760: recheck inside the transaction, with the link row share-locked.
        (tx) => recheckLinkInTx(firmContextOf(res), detail.workpaper.companyId, "ledger.post", tx)
      );
      await recordAudit({
        userId: req.user?.id,
        companyId: detail.workpaper.companyId,
        action: "firm_vat_workpaper_row_post",
        entityType: "vat_workpaper_row",
        entityId: parsedParams.data.rowId,
        after: result,
        req,
      });
      res.json(result);
    })
  );

  // Drilldown: VAT 201 line evidence — resolve a workpaper row back to its
  // source invoice/receipt/journal so every box amount is traceable.
  router.get(
    "/:id/rows/:rowId/source",
    asyncHandler(async (req: Request, res: Response) => {
      const parsedParams = rowParamSchema.safeParse(req.params);
      if (!parsedParams.success)
        return res.status(400).json({ message: "Invalid VAT workpaper row id" });
      const detail = await requireWorkpaperAccess(req, res, parsedParams.data.id);
      if (!detail) return;

      const row = detail.rows.find((r) => r.id === parsedParams.data.rowId);
      if (!row) return res.status(404).json({ message: "Workpaper row not found" });
      if (!row.sourceDocumentType || !row.sourceDocumentId) {
        return res.json({ row, sourceDocumentType: null, document: null });
      }

      // Tenant-scoped fetch: the workpaper's company is the only tenant the
      // row may reference, so a forged sourceDocumentId resolves to nothing.
      const companyId = detail.workpaper.companyId;
      let document: unknown = null;
      if (row.sourceDocumentType === "invoice") {
        document = (await storage.getInvoice(row.sourceDocumentId, companyId)) ?? null;
      } else if (row.sourceDocumentType === "receipt") {
        document = (await storage.getReceipt(row.sourceDocumentId, companyId)) ?? null;
      } else if (row.sourceDocumentType === "journal") {
        document = (await storage.getJournalEntry(row.sourceDocumentId, companyId)) ?? null;
      }

      res.json({ row, sourceDocumentType: row.sourceDocumentType, document });
    })
  );

  router.post(
    "/:id/scan",
    strictBody(scanSchema, { allowServerOwned: ["status"] }),
    asyncHandler(async (req: Request, res: Response) => {
      const parsedParams = uuidParamSchema.safeParse(req.params);
      if (!parsedParams.success)
        return res.status(400).json({ message: "Invalid VAT workpaper id" });
      const detail = await requireWorkpaperWriteAccess(req, res, parsedParams.data.id);
      if (!detail) return;

      const parsed = parsedBody<z.infer<typeof scanSchema>>(req);
      const attachment = await persistEvidenceUpload(parsed.attachment);
      const result = await scanVatWorkpaperEvidence(
        parsedParams.data.id,
        req.user!.id,
        attachment,
        parsed.draftRow
      ).catch(async (err: unknown) => {
        // A connection error can leave the commit outcome unknown. Keep the
        // object in that case so a committed attachment can still be read.
        if (attachment.filePath && err instanceof AppError && err.statusCode < 500) {
          await deleteObject(attachment.filePath, [VAT_EVIDENCE_PREFIX]);
        }
        throw err;
      });
      await recordAudit({
        userId: req.user?.id,
        companyId: detail.workpaper.companyId,
        action: "firm_vat_workpaper_scan_logged",
        entityType: "vat_workpaper_attachment",
        entityId: result.attachment.id,
        after: result,
        req,
      });
      res.status(201).json(result);
    })
  );

  router.get(
    "/:id/attachments/:attachmentId/download",
    asyncHandler(async (req: Request, res: Response) => {
      const parsedParams = attachmentParamSchema.safeParse(req.params);
      if (!parsedParams.success)
        return res.status(400).json({ message: "Invalid VAT workpaper attachment id" });
      const detail = await requireWorkpaperAccess(req, res, parsedParams.data.id);
      if (!detail) return;

      const attachment = detail.attachments.find(
        (item) => item.id === parsedParams.data.attachmentId
      );
      if (!attachment) return res.status(404).json({ message: "VAT evidence file not found" });

      const ref = attachment.filePath;
      if (!ref) return res.status(404).json({ message: "VAT evidence file is not stored" });

      requireVatEvidenceStorage();
      const file = await getObject(ref, [VAT_EVIDENCE_PREFIX]).catch(() => null);
      if (!file)
        return res.status(404).json({ message: "VAT evidence file is missing from storage" });

      res.setHeader("Cache-Control", "private, no-store");
      res.attachment(attachment.fileName);
      res.type(file.contentType);
      res.write(file.buffer);
      res.end();
    })
  );

  // Populate the workpaper from the client's books: issued invoices (split
  // standard / zero-rated / exempt) and posted receipts land as draft rows
  // for review. Idempotent — already-pulled documents are skipped.
  router.post(
    "/:id/pull-from-books",
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = uuidParamSchema.safeParse(req.params);
      if (!parsed.success) return res.status(400).json({ message: "Invalid VAT workpaper id" });
      const detail = await requireWorkpaperWriteAccess(req, res, parsed.data.id);
      if (!detail) return;

      const result = await pullVatWorkpaperRowsFromBooks(parsed.data.id, req.user!.id);

      await recordAudit({
        userId: req.user?.id,
        companyId: detail.workpaper.companyId,
        action: "firm_vat_workpaper_pull_from_books",
        entityType: "vat_workpaper",
        entityId: detail.workpaper.id,
        after: result,
        req,
      });

      res.json(result);
    })
  );

  // Import a filled .xlsx workpaper (the downloadable template or any sheet
  // with recognisable headers). Same parsing rules as the paste box.
  router.post(
    "/:id/import-file",
    asyncHandler(async (req: Request, res: Response) => {
      const parsedParams = uuidParamSchema.safeParse(req.params);
      if (!parsedParams.success)
        return res.status(400).json({ message: "Invalid VAT workpaper id" });
      const detail = await requireWorkpaperWriteAccess(req, res, parsedParams.data.id);
      if (!detail) return;

      const parsed = importFileSchema.parse(req.body);
      if (!/\.xlsx$/i.test(parsed.fileName)) {
        return res.status(400).json({ message: "Only .xlsx workbooks are supported" });
      }

      let buffer: Buffer;
      try {
        buffer = Buffer.from(parsed.fileDataBase64, "base64");
      } catch {
        return res.status(400).json({ message: "Workbook payload is not valid base64" });
      }
      if (buffer.length === 0) {
        return res.status(400).json({ message: "Workbook is empty" });
      }
      assertUploadSize(buffer.length);

      let rows;
      try {
        // R07-09: no default emirate. Rows without one fail validation and are listed.
        rows = await parseVatWorkbookRows(buffer, parsed.defaultEmirate || "");
      } catch {
        return res
          .status(400)
          .json({ message: "Could not read the workbook — is it a valid .xlsx file?" });
      }
      if (rows.length === 0) {
        return res.status(400).json({ message: "No VAT rows recognised in the workbook" });
      }
      if (rows.length > VAT_IMPORT_MAX_ROWS) {
        return res
          .status(400)
          .json({ message: `Workbook has too many rows (max ${VAT_IMPORT_MAX_ROWS})` });
      }

      // A row with an amount that cannot be read is rejected, never saved as 0.
      const unreadableRows = vatIssueRows(rows, "invalid_amount");
      if (unreadableRows.length > 0) {
        throw new DomainError(
          "VAT_IMPORT_UNREADABLE_AMOUNT",
          400,
          { rows: unreadableRows },
          `Amount could not be read on data row(s) ${unreadableRows.join(", ")}. Fix the workbook and import again.`
        );
      }
      // An unknown category is never guessed or defaulted: nothing is created.
      const unknownCategoryRows = vatIssueRows(rows, "unknown_category");
      if (unknownCategoryRows.length > 0) {
        throw new DomainError(
          "VAT_IMPORT_UNKNOWN_CATEGORY",
          400,
          { rows: unknownCategoryRows },
          `Category not recognised on data row(s) ${unknownCategoryRows.join(", ")}. Fix the workbook and import again.`
        );
      }

      const created = await addVatWorkpaperRowsBulk(
        parsedParams.data.id,
        req.user!.id,
        rows.map((row) => ({
          ...vatRowImportPayload(row),
          auditReason: "Imported from Excel file",
        }))
      );

      await recordAudit({
        userId: req.user?.id,
        companyId: detail.workpaper.companyId,
        action: "firm_vat_workpaper_import_file",
        entityType: "vat_workpaper",
        entityId: detail.workpaper.id,
        after: { fileName: parsed.fileName, created: created.length },
        req,
      });

      res.status(201).json({ created: created.length });
    })
  );

  // T-641: the pasted rows land in one transaction: every row validates or none is saved.
  router.post(
    "/:id/rows/bulk",
    strictBody(vatWorkpaperBulkRowsBody),
    asyncHandler(async (req: Request, res: Response) => {
      const parsedParams = uuidParamSchema.safeParse(req.params);
      if (!parsedParams.success)
        return res.status(400).json({ message: "Invalid VAT workpaper id" });
      const detail = await requireWorkpaperWriteAccess(req, res, parsedParams.data.id);
      if (!detail) return;

      const parsed = parsedBody<z.output<typeof vatWorkpaperBulkRowsBody>>(req);
      const created = await addVatWorkpaperRowsBulk(
        parsedParams.data.id,
        req.user!.id,
        parsed.rows
      );
      await recordAudit({
        userId: req.user?.id,
        companyId: detail.workpaper.companyId,
        action: "firm_vat_workpaper_rows_bulk_create",
        entityType: "vat_workpaper",
        entityId: detail.workpaper.id,
        after: { created: created.length },
        req,
      });
      res.status(201).json({ created: created.length });
    })
  );

  // Review queue: approve (or exclude) all draft rows in one action.
  router.post(
    "/:id/rows/bulk-status",
    strictBody(vatWorkpaperBulkStatusBody),
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = uuidParamSchema.safeParse(req.params);
      if (!parsed.success) return res.status(400).json({ message: "Invalid VAT workpaper id" });
      const detail = await requireWorkpaperWriteAccess(req, res, parsed.data.id);
      if (!detail) return;

      const body = parsedBody<z.output<typeof vatWorkpaperBulkStatusBody>>(req);

      const result = await bulkUpdateVatWorkpaperRowStatus(parsed.data.id, req.user!.id, body);

      await recordAudit({
        userId: req.user?.id,
        companyId: detail.workpaper.companyId,
        action: "firm_vat_workpaper_rows_bulk_status",
        entityType: "vat_workpaper",
        entityId: detail.workpaper.id,
        after: { to: body.to, updated: result.updated },
        req,
      });

      res.json(result);
    })
  );

  // Downloadable Excel copy of the workpaper — the grid the accountant used
  // to keep in a standalone spreadsheet, plus a copy-ready VAT 201 sheet.
  router.get(
    "/:id/export",
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = uuidParamSchema.safeParse(req.params);
      if (!parsed.success) return res.status(400).json({ message: "Invalid VAT workpaper id" });
      const detail = await requireWorkpaperAccess(req, res, parsed.data.id);
      if (!detail) return;

      const buffer = await buildVatWorkpaperWorkbook(detail);
      const filename = vatWorkpaperExportFilename(detail);

      await recordAudit({
        userId: req.user?.id,
        companyId: detail.workpaper.companyId,
        action: "firm_vat_workpaper_export",
        entityType: "vat_workpaper",
        entityId: detail.workpaper.id,
        req,
      });

      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      );
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.send(buffer);
    })
  );

  router.post(
    "/:id/recalculate",
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = uuidParamSchema.safeParse(req.params);
      if (!parsed.success) return res.status(400).json({ message: "Invalid VAT workpaper id" });
      const detail = await requireWorkpaperWriteAccess(req, res, parsed.data.id);
      if (!detail) return;
      const result = await recalculateVatWorkpaper(parsed.data.id);
      res.json(result);
    })
  );

  router.post(
    "/:id/generate-return",
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = uuidParamSchema.safeParse(req.params);
      if (!parsed.success) return res.status(400).json({ message: "Invalid VAT workpaper id" });
      const detail = await requireWorkpaperWriteAccess(req, res, parsed.data.id);
      if (!detail) return;
      // T-617: writes the client's vat_returns row, like the company route (tax.submit).
      await assertFirmLinkAllowsWrite(
        firmContextOf(res),
        [detail.workpaper.companyId],
        "tax.submit"
      );

      const result = await generateVatReturnFromWorkpaper(
        parsed.data.id,
        req.user!.id,
        // T-760: recheck inside the transaction, with the link row share-locked.
        (tx) => recheckLinkInTx(firmContextOf(res), detail.workpaper.companyId, "tax.submit", tx)
      );
      await recordAudit({
        userId: req.user?.id,
        companyId: detail.workpaper.companyId,
        action: "firm_vat_workpaper_generate_return",
        entityType: "vat_workpaper",
        entityId: result.workpaper.id,
        after: { generatedVatReturnId: result.vatReturn.id, totals: result.totals },
        req,
      });
      res.json({
        ...result,
        message: "VAT return generated for review. No FTA submission was performed.",
      });
    })
  );

  router.patch(
    "/:id/status",
    strictBody(vatWorkpaperStatusBody, { allowServerOwned: ["status"] }),
    asyncHandler(async (req: Request, res: Response) => {
      const parsedParams = uuidParamSchema.safeParse(req.params);
      if (!parsedParams.success)
        return res.status(400).json({ message: "Invalid VAT workpaper id" });
      const detail = await requireWorkpaperWriteAccess(req, res, parsedParams.data.id);
      if (!detail) return;

      const parsed = parsedBody<z.output<typeof vatWorkpaperStatusBody>>(req);
      if (!hasWorkpaperSide(res, statusSide(detail.workpaper.status, parsed.status))) return;
      // R15-02: maker-checker state machine; the reviewer is always the caller.
      const workpaper = await updateVatWorkpaperStatus(
        parsedParams.data.id,
        parsed.status,
        req.user!.id,
        {
          notes: parsed.notes,
          reason: parsed.reason,
          // No-op on purpose: hasWorkpaperSide(statusSide(...)) on firm.workpapers.review above
          // already gates this route by transition.
          authorize: async () => {},
        },
        req
      );
      await recordAudit({
        userId: req.user?.id,
        companyId: detail.workpaper.companyId,
        action: `firm_vat_workpaper_status_${parsed.status}`,
        entityType: "vat_workpaper",
        entityId: workpaper.id,
        after: workpaper,
        req,
      });
      res.json(workpaper);
    })
  );

  app.use("/api/firm/vat-workpapers", router);
  logger.info("Firm VAT workspace routes registered at /api/firm/vat-workpapers/*");
}
