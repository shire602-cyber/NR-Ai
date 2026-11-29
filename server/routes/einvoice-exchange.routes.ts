// A2: e-invoicing exchange evidence and entity lifecycle.
//
// GET  /api/companies/:companyId/einvoicing/lifecycle                  state, allowed steps, history
// POST /api/companies/:companyId/einvoicing/lifecycle/transition       settings.company, audited
// GET  /api/companies/:companyId/einvoicing/exchange                   documents with four tracks
// GET  /api/companies/:companyId/einvoicing/exchange/events/dead       dead-lettered provider events
// POST /api/companies/:companyId/einvoicing/exchange/events/:eventId/requeue
// GET  /api/companies/:companyId/einvoicing/exchange/:id               one document, observations
import type { Express, Request, Response } from "express";
import { and, asc, desc, eq } from "drizzle-orm";
import { db } from "../db";
import { storage } from "../storage";
import { authMiddleware, requireCustomer } from "../middleware/auth";
import { asyncHandler } from "../middleware/errorHandler";
import { assertDirectCompanyPermission } from "../middleware/companyRolePolicy";
import { strictBody } from "../http/strict-body";
import { recordAudit } from "../services/audit.service";
import { DomainError } from "../errors";
import { scopedGet } from "../tenancy";
import { einvoiceExchangeDocuments, einvoiceExchangeObservations } from "../../shared/schema";
import {
  lifecycleTransitionBody,
  type LifecycleTransitionBody,
} from "../../shared/validators/einvoice-exchange";
import {
  allowedTransitions,
  getLifecycle,
  transitionLifecycle,
} from "../services/einvoice/exchange/lifecycle";
import {
  exchangeTracksView,
  taxOutcomeUnconfirmed,
} from "../services/einvoice/exchange/exchange-tracks";
import {
  listDeadProviderEvents,
  requeueDeadProviderEvent,
} from "../services/einvoice/provider-events";
import { providerModule } from "../services/einvoice/providers/registry";

async function requireCompanyAccess(req: Request, res: Response): Promise<boolean> {
  // Another tenant's company is a 404, never a 403.
  if (!(await storage.hasCompanyAccess(req.user!.id, req.params.companyId, req.user!.firmRole))) {
    res.status(404).json({ message: "Company not found", code: "NOT_FOUND" });
    return false;
  }
  return true;
}

async function chosenProvider(companyId: string) {
  const company = await storage.getCompany(companyId);
  const provider = company?.einvoicePartner ?? null;
  const module = providerModule(provider);
  if (!provider || !module) {
    throw new DomainError(
      "EINVOICE_PROVIDER_NOT_CONFIGURED",
      409,
      undefined,
      "Choose an e-invoicing provider for this company first."
    );
  }
  return { provider, environment: module.environment(process.env) };
}

const requireSettingsAuthority = asyncHandler(async (req, _res, next) => {
  await assertDirectCompanyPermission(req.user!, req.params.companyId, "settings.company");
  next();
});

function serializeDocument(row: typeof einvoiceExchangeDocuments.$inferSelect) {
  return {
    id: row.id,
    direction: row.direction,
    provider: row.provider,
    environment: row.environment,
    invoiceId: row.invoiceId,
    inboundDocumentId: row.inboundDocumentId,
    documentNumber: row.documentNumber,
    documentType: row.documentType,
    documentVersion: row.documentVersion,
    referencedDocumentNumber: row.referencedDocumentNumber,
    providerDocumentId: row.providerDocumentId,
    providerLegalEntityId: row.providerLegalEntityId,
    supplierParticipantId: row.supplierParticipantId,
    recipientParticipantId: row.recipientParticipantId,
    sourceSha256: row.sourceSha256,
    sourceArchiveId: row.sourceArchiveId,
    tracks: exchangeTracksView(row),
    taxOutcomeUnconfirmed: taxOutcomeUnconfirmed(row),
    createdAt: row.createdAt,
  };
}

export function registerEInvoiceExchangeRoutes(app: Express) {
  app.get(
    "/api/companies/:companyId/einvoicing/lifecycle",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      if (!(await requireCompanyAccess(req, res))) return;
      const { provider, environment } = await chosenProvider(req.params.companyId);
      const view = await getLifecycle(req.params.companyId, provider);
      res.json({
        provider,
        environment,
        state: view.state,
        allowed: allowedTransitions(view),
        history: view.history.map((e) => ({
          fromState: e.fromState,
          toState: e.toState,
          environment: e.environment,
          reason: e.reason,
          attested: Boolean((e.evidence as { attested?: boolean } | null)?.attested),
          actorLabel: e.actorLabel,
          createdAt: e.createdAt,
        })),
      });
    })
  );

  app.post(
    "/api/companies/:companyId/einvoicing/lifecycle/transition",
    authMiddleware,
    requireCustomer,
    requireSettingsAuthority,
    strictBody(lifecycleTransitionBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      const { to, reason, attestSandbox, confirmProductionGate }: LifecycleTransitionBody =
        req.body;
      // An attestation stands in for evidence, so only an administrator may give one.
      if (attestSandbox) await assertDirectCompanyPermission(req.user!, companyId, "team.manage");
      const { provider, environment } = await chosenProvider(companyId);
      const event = await transitionLifecycle({
        companyId,
        provider,
        environment,
        to,
        reason,
        actorUserId: req.user!.id,
        actorLabel: req.user!.email ?? null,
        attestSandbox: attestSandbox === true,
        confirmProductionGate: confirmProductionGate === true,
      });
      await recordAudit({
        userId: req.user!.id,
        companyId,
        action: attestSandbox ? "einvoice.lifecycle_attested" : "einvoice.lifecycle_transition",
        entityType: "einvoice_lifecycle",
        entityId: event.id,
        before: { state: event.fromState },
        after: { state: event.toState, provider, environment, reason: event.reason },
        req,
      });
      const view = await getLifecycle(companyId, provider);
      res.json({ state: view.state, allowed: allowedTransitions(view) });
    })
  );

  app.get(
    "/api/companies/:companyId/einvoicing/exchange",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      if (!(await requireCompanyAccess(req, res))) return;
      const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
      const rows = await db
        .select()
        .from(einvoiceExchangeDocuments)
        .where(eq(einvoiceExchangeDocuments.companyId, req.params.companyId))
        .orderBy(desc(einvoiceExchangeDocuments.createdAt))
        .limit(limit);
      res.json({ documents: rows.map(serializeDocument) });
    })
  );

  app.get(
    "/api/companies/:companyId/einvoicing/exchange/events/dead",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      if (!(await requireCompanyAccess(req, res))) return;
      res.json({ events: await listDeadProviderEvents(req.params.companyId) });
    })
  );

  app.post(
    "/api/companies/:companyId/einvoicing/exchange/events/:eventId/requeue",
    authMiddleware,
    requireCustomer,
    requireSettingsAuthority,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, eventId } = req.params;
      const requeued = await requeueDeadProviderEvent(companyId, eventId);
      if (!requeued) {
        return res.status(404).json({ message: "Event not found", code: "NOT_FOUND" });
      }
      await recordAudit({
        userId: req.user!.id,
        companyId,
        action: "einvoice.event_requeued",
        entityType: "einvoice_provider_event",
        entityId: eventId,
        req,
      });
      res.json({ requeued: true });
    })
  );

  app.get(
    "/api/companies/:companyId/einvoicing/exchange/:id",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      if (!(await requireCompanyAccess(req, res))) return;
      const row = await scopedGet(einvoiceExchangeDocuments, req.params.companyId, req.params.id);
      if (!row) return res.status(404).json({ message: "Not found", code: "NOT_FOUND" });
      const observations = await db
        .select()
        .from(einvoiceExchangeObservations)
        .where(
          and(
            eq(einvoiceExchangeObservations.companyId, req.params.companyId),
            eq(einvoiceExchangeObservations.exchangeDocumentId, row.id)
          )
        )
        .orderBy(asc(einvoiceExchangeObservations.recordedAt));
      res.json({
        document: serializeDocument(row),
        observations: observations.map((o) => ({
          track: o.track,
          rawStatus: o.rawStatus,
          state: o.state,
          meaning: o.meaning,
          source: o.source,
          observedAt: o.observedAt,
          recordedAt: o.recordedAt,
          applied: o.applied,
          note: o.note,
        })),
      });
    })
  );
}
