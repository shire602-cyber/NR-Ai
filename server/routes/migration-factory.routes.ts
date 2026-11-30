/**
 * B3 migration factory API (docs/migration-factory.md).
 *
 *   GET    /api/companies/:companyId/migrations                          batches
 *   POST   /api/companies/:companyId/migrations                          intake: scope, cut-over, estimated hours
 *   GET    /api/companies/:companyId/migrations/schema                   the documented CSV schema
 *   GET    /api/companies/:companyId/migrations/templates/:fileType      CSV template
 *   POST   /api/companies/:companyId/migrations/preview                  dry run of one file (writes nothing)
 *   GET    /api/companies/:companyId/migrations/:batchId                 batch, checklist, discrepancies
 *   GET    /api/companies/:companyId/migrations/:batchId/rows            rows of the batch
 *   PUT    /api/companies/:companyId/migrations/:batchId/files/:fileType upload + map + validate a file
 *   GET    /api/companies/:companyId/migrations/:batchId/files/:fileType/evidence   the stored source file
 *   POST   /api/companies/:companyId/migrations/:batchId/rows/:batchRowId/resolve   resolve or exclude a row
 *   DELETE /api/companies/:companyId/migrations/:batchId/rows/:batchRowId/resolution   undo an exclusion
 *   PUT    /api/companies/:companyId/migrations/:batchId/controls        the customer's signed control totals
 *   POST   /api/companies/:companyId/migrations/:batchId/validate        re-check against the books
 *   POST   /api/companies/:companyId/migrations/:batchId/draft           stage the draft (posts nothing)
 *   DELETE /api/companies/:companyId/migrations/:batchId/draft           discard the draft / approval
 *   POST   /api/companies/:companyId/migrations/:batchId/approve         company owner approval
 *   POST   /api/companies/:companyId/migrations/:batchId/post            post through the ledger seams
 *   POST   /api/companies/:companyId/migrations/:batchId/reverse         reverse a posted batch
 *   POST   /api/companies/:companyId/migrations/:batchId/complete        sign-off + actual hours
 *   GET|PUT /api/companies/:companyId/migration-templates                saved column mappings
 *   DELETE /api/companies/:companyId/migration-templates/:templateId
 *
 * Reads need reports.read; building a batch needs ledger.post; approval needs migration.approve
 * and the actor must hold the company's owner role (enforced again in the service).
 */
import type { Express, Request, Response } from "express";
import { z } from "zod";
import { parsedBody } from "../http/parsed-body";
import { strictBody } from "../http/strict-body";
import { authMiddleware, requireCustomer } from "../middleware/auth";
import { asyncHandler } from "../middleware/errorHandler";
import { requirePermission } from "../middleware/companyRolePolicy";
import { requireCompanyScope } from "../middleware/companyScope";
import { DomainError } from "../errors";
import {
  MIGRATION_FILE_SPECS,
  MIGRATION_FILE_TYPES,
  MIGRATION_SCOPE_FILES,
  AVAILABLE_MIGRATION_SCOPES,
  migrationTemplateCsv,
  type MigrationFileType,
} from "../../shared/migration-factory";
import { zUuid } from "../../shared/validators/primitives";
import {
  completeMigrationBody,
  createMigrationBatchBody,
  listMigrationRowsQuery,
  previewMigrationFileBody,
  resolveMigrationRowBody,
  reverseMigrationBody,
  saveMigrationTemplateBody,
  signMigrationControlsBody,
  uploadMigrationFileBody,
} from "../../shared/validators/migration-factory";
import {
  approveBatch,
  batchView,
  completeBatch,
  recoverBatch,
  createBatch,
  createDraft,
  deleteTemplate,
  discardDraft,
  evidenceOf,
  listBatches,
  listRows,
  listTemplates,
  postBatch,
  previewFile,
  recordControls,
  reinstateRow,
  resolveRow,
  reverseBatch,
  saveTemplate,
  uploadFile,
  validateBatch,
} from "../services/migration-factory";

type Body<T extends z.ZodTypeAny> = z.output<T>;

function id(req: Request, name: string, code: string): string {
  const parsed = zUuid.safeParse(req.params[name]);
  if (!parsed.success) throw new DomainError(code, 404);
  return parsed.data;
}
const batchId = (req: Request) => id(req, "batchId", "MIGRATION_BATCH_NOT_FOUND");

function fileType(req: Request): MigrationFileType {
  const parsed = z.enum(MIGRATION_FILE_TYPES).safeParse(req.params.fileType);
  if (!parsed.success) throw new DomainError("MIGRATION_FILE_NOT_FOUND", 404);
  return parsed.data;
}

export function registerMigrationFactoryRoutes(app: Express) {
  const read = [
    authMiddleware,
    requireCustomer,
    requireCompanyScope,
    requirePermission("reports.read"),
  ];
  const write = [
    authMiddleware,
    requireCustomer,
    requireCompanyScope,
    requirePermission("ledger.post"),
  ];
  const base = "/api/companies/:companyId/migrations";

  app.get(
    base,
    ...read,
    asyncHandler(async (req: Request, res: Response) => {
      res.json(await listBatches(req.params.companyId));
    })
  );

  app.post(
    base,
    ...write,
    strictBody(createMigrationBatchBody),
    asyncHandler(async (req: Request, res: Response) => {
      const b = parsedBody<Body<typeof createMigrationBatchBody>>(req);
      res.status(201).json(
        await createBatch({
          companyId: req.params.companyId,
          userId: req.user!.id,
          scope: b.scope,
          sourceName: b.sourceName,
          cutOverDate: b.cutOverDate,
          estimatedHours: b.estimatedHours,
          implementationOwnerUserId: b.implementationOwnerUserId ?? null,
        })
      );
    })
  );

  app.get(
    `${base}/schema`,
    ...read,
    asyncHandler(async (_req: Request, res: Response) => {
      res.json({
        scopes: AVAILABLE_MIGRATION_SCOPES.map((scope) => ({
          scope,
          required: MIGRATION_SCOPE_FILES[scope].required,
          optional: MIGRATION_SCOPE_FILES[scope].optional,
        })),
        files: MIGRATION_FILE_TYPES.map((t) => MIGRATION_FILE_SPECS[t]),
      });
    })
  );

  app.get(
    `${base}/templates/:fileType`,
    ...read,
    asyncHandler(async (req: Request, res: Response) => {
      const type = fileType(req);
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${type}-template.csv"`);
      res.send(migrationTemplateCsv(type));
    })
  );

  app.post(
    `${base}/preview`,
    ...write,
    strictBody(previewMigrationFileBody),
    asyncHandler(async (req: Request, res: Response) => {
      const b = parsedBody<Body<typeof previewMigrationFileBody>>(req);
      res.json(await previewFile({ companyId: req.params.companyId, ...b }));
    })
  );

  app.get(
    `${base}/:batchId`,
    ...read,
    asyncHandler(async (req: Request, res: Response) => {
      res.json(await batchView(req.params.companyId, batchId(req)));
    })
  );

  app.get(
    `${base}/:batchId/rows`,
    ...read,
    asyncHandler(async (req: Request, res: Response) => {
      const q = listMigrationRowsQuery.safeParse(req.query);
      if (!q.success) throw new DomainError("VALIDATION_ERROR", 400);
      res.json(await listRows(req.params.companyId, batchId(req), q.data));
    })
  );

  app.put(
    `${base}/:batchId/files/:fileType`,
    ...write,
    strictBody(uploadMigrationFileBody),
    asyncHandler(async (req: Request, res: Response) => {
      const b = parsedBody<Body<typeof uploadMigrationFileBody>>(req);
      res.json(
        await uploadFile({
          companyId: req.params.companyId,
          batchId: batchId(req),
          userId: req.user!.id,
          fileType: fileType(req),
          csv: b.csv,
          fileName: b.fileName ?? null,
          mapping: b.mapping,
          saveTemplate: b.saveTemplate,
        })
      );
    })
  );

  app.get(
    `${base}/:batchId/files/:fileType/evidence`,
    ...read,
    asyncHandler(async (req: Request, res: Response) => {
      const e = await evidenceOf(req.params.companyId, batchId(req), fileType(req));
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("X-Content-SHA256", e.sha256);
      res.setHeader("Content-Disposition", `attachment; filename="${fileType(req)}-source.csv"`);
      res.send(e.content);
    })
  );

  app.post(
    `${base}/:batchId/rows/:batchRowId/resolve`,
    ...write,
    strictBody(resolveMigrationRowBody),
    asyncHandler(async (req: Request, res: Response) => {
      const b = parsedBody<Body<typeof resolveMigrationRowBody>>(req);
      res.json(
        await resolveRow({
          companyId: req.params.companyId,
          batchId: batchId(req),
          rowId: id(req, "batchRowId", "MIGRATION_ROW_NOT_FOUND"),
          userId: req.user!.id,
          action: b.action,
          accountCode: b.accountCode,
        })
      );
    })
  );

  app.delete(
    `${base}/:batchId/rows/:batchRowId/resolution`,
    ...write,
    asyncHandler(async (req: Request, res: Response) => {
      res.json(
        await reinstateRow({
          companyId: req.params.companyId,
          batchId: batchId(req),
          rowId: id(req, "batchRowId", "MIGRATION_ROW_NOT_FOUND"),
          userId: req.user!.id,
        })
      );
    })
  );

  app.put(
    `${base}/:batchId/controls`,
    ...write,
    strictBody(signMigrationControlsBody),
    asyncHandler(async (req: Request, res: Response) => {
      const b = parsedBody<Body<typeof signMigrationControlsBody>>(req);
      res.json(
        await recordControls({
          companyId: req.params.companyId,
          batchId: batchId(req),
          userId: req.user!.id,
          controls: {
            tbDebitFils: b.tbDebit ?? null,
            tbCreditFils: b.tbCredit ?? null,
            arFils: b.ar ?? null,
            apFils: b.ap ?? null,
            stockValueFils: b.stockValue ?? null,
            signedBy: b.signedBy,
            signedOn: b.signedOn,
            evidenceRef: b.evidenceRef ?? null,
          },
        })
      );
    })
  );

  app.post(
    `${base}/:batchId/validate`,
    ...write,
    asyncHandler(async (req: Request, res: Response) => {
      res.json(await validateBatch(req.params.companyId, batchId(req)));
    })
  );

  app.post(
    `${base}/:batchId/draft`,
    ...write,
    asyncHandler(async (req: Request, res: Response) => {
      res.json(
        await createDraft({
          companyId: req.params.companyId,
          batchId: batchId(req),
          userId: req.user!.id,
        })
      );
    })
  );

  app.delete(
    `${base}/:batchId/draft`,
    ...write,
    asyncHandler(async (req: Request, res: Response) => {
      res.json(
        await discardDraft({
          companyId: req.params.companyId,
          batchId: batchId(req),
          userId: req.user!.id,
        })
      );
    })
  );

  app.post(
    `${base}/:batchId/approve`,
    authMiddleware,
    requireCustomer,
    requireCompanyScope,
    requirePermission("migration.approve"),
    asyncHandler(async (req: Request, res: Response) => {
      res.json(
        await approveBatch({
          companyId: req.params.companyId,
          batchId: batchId(req),
          userId: req.user!.id,
        })
      );
    })
  );

  app.post(
    `${base}/:batchId/post`,
    ...write,
    asyncHandler(async (req: Request, res: Response) => {
      res.json(
        await postBatch({
          companyId: req.params.companyId,
          batchId: batchId(req),
          userId: req.user!.id,
        })
      );
    })
  );

  app.post(
    `${base}/:batchId/reverse`,
    ...write,
    strictBody(reverseMigrationBody),
    asyncHandler(async (req: Request, res: Response) => {
      const b = parsedBody<Body<typeof reverseMigrationBody>>(req);
      res.json(
        await reverseBatch({
          companyId: req.params.companyId,
          batchId: batchId(req),
          userId: req.user!.id,
          reason: b.reason,
        })
      );
    })
  );

  app.post(
    `${base}/:batchId/recover`,
    ...write,
    asyncHandler(async (req: Request, res: Response) => {
      res.json(
        await recoverBatch({
          companyId: req.params.companyId,
          batchId: batchId(req),
          userId: req.user!.id,
        })
      );
    })
  );

  app.post(
    `${base}/:batchId/complete`,
    ...write,
    strictBody(completeMigrationBody),
    asyncHandler(async (req: Request, res: Response) => {
      const b = parsedBody<Body<typeof completeMigrationBody>>(req);
      res.json(
        await completeBatch({
          companyId: req.params.companyId,
          batchId: batchId(req),
          userId: req.user!.id,
          actualHours: b.actualHours,
          waitHours: b.waitHours,
          implementationOwnerUserId: b.implementationOwnerUserId ?? null,
        })
      );
    })
  );

  // ── Saved column mappings ──────────────────────────────────────────────────
  const templates = "/api/companies/:companyId/migration-templates";

  app.get(
    templates,
    ...read,
    asyncHandler(async (req: Request, res: Response) => {
      const source = typeof req.query.sourceName === "string" ? req.query.sourceName : undefined;
      res.json(await listTemplates(req.params.companyId, source));
    })
  );

  app.put(
    templates,
    ...write,
    strictBody(saveMigrationTemplateBody),
    asyncHandler(async (req: Request, res: Response) => {
      const b = parsedBody<Body<typeof saveMigrationTemplateBody>>(req);
      res.json(
        await saveTemplate({
          companyId: req.params.companyId,
          userId: req.user!.id,
          sourceName: b.sourceName,
          fileType: b.fileType,
          mapping: b.mapping,
        })
      );
    })
  );

  app.delete(
    `${templates}/:templateId`,
    ...write,
    asyncHandler(async (req: Request, res: Response) => {
      await deleteTemplate(
        req.params.companyId,
        req.user!.id,
        id(req, "templateId", "MIGRATION_TEMPLATE_NOT_FOUND")
      );
      res.status(204).end();
    })
  );
}
