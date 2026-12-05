import {
  AiNotConfiguredError,
  type MeteredOpenAI,
  createMeteredOpenAI,
} from "../services/ai/usage-meter";
import type { AiTask } from "../services/ai/model-router";
import type { Express, Request, Response } from "express";
import type OpenAI from "openai";
import { createOpenAI, resolveOpenAiChatKey } from "../services/ai/openai-client";
import { loadCompanyRedactNames } from "../services/ai/redact-names";
import { aiStatementImportBody } from "../../shared/validators/banking";
import { asyncHandler } from "../middleware/errorHandler";
import { authMiddleware, requireCompanyAccess, requireCustomer } from "../middleware/auth";
import { buildLimiter, limiterProfiles } from "../middleware/rateLimit";
import { getEnv } from "../config/env";
import { NotFoundError } from "../errors";
import { storage } from "../storage";
import { strictBody } from "../http/strict-body";
import {
  aiReconcileBody,
  askBody,
  autopilotProcessBody,
  classificationFeedbackBody,
  classifierConfigPatchBody,
  batchCategorizeBody,
  cfoAdviceBody,
  detectAnomaliesBody,
  nlGatewayBody,
  parseBankStatementBody,
  resolveAnomalyAlertBody,
  smartSuggestBody,
} from "./ai/bodies";
import { UUID_RE, forecastCashflowBody, log, manualBankTransactionBody } from "./ai/shared";
import {
  handlePostAiCategorize,
  handlePostAiParseBankStatement,
  handlePostAiCfoAdvice,
  handlePostAiBatchCategorize,
} from "./ai/categorization";
import {
  handlePostAiDetectAnomalies,
  handleGetCompaniesAnomalyAlerts,
  handlePostAnomalyAlertsResolve,
} from "./ai/anomalies";
import {
  handlePostAiReconcile,
  handleGetCompaniesBankTransactions,
  handlePostCompaniesBankTransactions,
  handlePostCompaniesBankTransactionsImport,
} from "./ai/bank-transactions";
import {
  handlePostAiForecastCashflow,
  handleGetCompaniesForecasts,
  handlePostAiClassificationFeedback,
  handlePostAiAutopilotProcess,
  handleGetAiClassifierStats,
  handleGetAiClassifierConfig,
  handlePatchAiClassifierConfig,
} from "./ai/forecast-classifier";
import { handlePostAiNlGateway, handlePostAsk, handleGetAskHistory } from "./ai/assistant";
import {
  handleGetAutocompleteAccounts,
  handleGetAutocompleteCustomers,
  handleGetAutocompleteMerchants,
  handleGetAutocompleteDescriptions,
  handlePostAiSmartSuggest,
} from "./ai/autocomplete";

// =============================================
// AI client initialisation
// =============================================

function createOpenAIClient(): OpenAI | null {
  const apiKey = resolveOpenAiChatKey(getEnv());
  if (!apiKey) {
    log.warn("No usable OPENAI_API_KEY — AI chat features will be disabled");
    return null;
  }
  return createOpenAI(apiKey);
}

/** Company id the client named (body, params or query), if any. */
function requestedCompanyId(req: Request): string | null {
  const candidate =
    (req.body && typeof req.body === "object"
      ? (req.body as { companyId?: unknown }).companyId
      : undefined) ??
    req.params?.companyId ??
    (typeof req.query?.companyId === "string" ? req.query.companyId : undefined);
  return typeof candidate === "string" && UUID_RE.test(candidate) ? candidate : null;
}

const resolvedCompany = new WeakMap<Request, Promise<string | null>>();

/**
 * Company a request is metered against (T-245). A named company must be one the user can
 * reach (404 otherwise, before any metering); with none named, the user's only company; with
 * several or none, null, and usage is metered per user.
 */
function resolveRequestCompanyId(req: Request): Promise<string | null> {
  let pending = resolvedCompany.get(req);
  if (!pending) {
    pending = (async () => {
      const userId = req.user?.id;
      const named = requestedCompanyId(req);
      if (named) {
        if (!userId || !(await storage.hasCompanyAccess(userId, named))) {
          throw new NotFoundError("Company", "COMPANY_NOT_FOUND");
        }
        return named;
      }
      if (!userId) return null;
      try {
        const companies = await storage.getCompaniesByUserId(userId);
        return companies.length === 1 ? companies[0].id : null;
      } catch (err) {
        log.warn({ err: (err as Error).message }, "Could not resolve user company for AI metering");
        return null;
      }
    })();
    resolvedCompany.set(req, pending);
  }
  return pending;
}

export interface AIRouteDeps {
  /** Inject a (mock) OpenAI client. `null` forces the not-configured state. */
  openaiClient?: OpenAI | null;
}

// =============================================
// Register AI routes
// =============================================

export function registerAIRoutes(app: Express, deps: AIRouteDeps = {}) {
  const openai = deps.openaiClient !== undefined ? deps.openaiClient : createOpenAIClient();
  // Route-level AI rate limiter (also covers /api/ask, which is outside /api/ai/).
  const aiLimiter = buildLimiter("ai-routes", limiterProfiles.ai);

  // If OpenAI is not configured, register routes that return graceful errors
  if (!openai) {
    log.warn("AI routes registered without OpenAI — AI endpoints will return 503");
  }

  /** Metered, quota-checked model client for a task. Throws 503 when AI is not configured. */
  function getAI(req: Request, task: AiTask): MeteredOpenAI {
    if (!openai) throw new AiNotConfiguredError();
    return createMeteredOpenAI(openai, {
      resolveCompanyId: () => resolveRequestCompanyId(req),
      userId: req.user?.id ?? null,
      task,
      resolveRedactNames: loadCompanyRedactNames,
    });
  }

  // =====================================
  // AI Categorization Route
  // =====================================

  // Customer-only: AI expense categorization
  app.post(
    "/api/ai/categorize",
    authMiddleware,
    aiLimiter,
    requireCustomer,
    asyncHandler(handlePostAiCategorize({ getAI }))
  );

  // Legacy endpoint directs callers to CSV upload.
  app.post(
    "/api/ai/parse-bank-statement",
    authMiddleware,
    aiLimiter,
    strictBody(parseBankStatementBody, { allowServerOwned: ["companyId"] }),
    asyncHandler(handlePostAiParseBankStatement)
  );

  // AI CFO Advice Route (R05-09, R05-25, R05-26)
  // Figures are computed on the server from POSTED ledger data. Any client-supplied
  // `context` (revenue, profit, ...) is ignored: the model can never be fed arbitrary numbers.
  app.post(
    "/api/ai/cfo-advice",
    authMiddleware,
    aiLimiter,
    requireCustomer,
    strictBody(cfoAdviceBody, { allowServerOwned: ["companyId"] }),
    requireCompanyAccess("body"),
    asyncHandler(handlePostAiCfoAdvice({ getAI }))
  );

  // =====================================
  // AI-Driven Automation Features
  // =====================================

  // Enhanced AI Batch Transaction Categorization
  app.post(
    "/api/ai/batch-categorize",
    authMiddleware,
    aiLimiter,
    requireCustomer,
    strictBody(batchCategorizeBody, { allowServerOwned: ["companyId"] }),
    asyncHandler(handlePostAiBatchCategorize({ getAI }))
  );

  // Anomaly & Duplicate Detection
  app.post(
    "/api/ai/detect-anomalies",
    authMiddleware,
    aiLimiter,
    requireCustomer,
    strictBody(detectAnomaliesBody, { allowServerOwned: ["companyId"] }),
    asyncHandler(handlePostAiDetectAnomalies({ getAI }))
  );

  // Get Anomaly Alerts
  app.get(
    "/api/companies/:companyId/anomaly-alerts",
    authMiddleware,
    requireCustomer,
    asyncHandler(handleGetCompaniesAnomalyAlerts)
  );

  // Resolve Anomaly Alert
  app.post(
    "/api/anomaly-alerts/:id/resolve",
    authMiddleware,
    requireCustomer,
    strictBody(resolveAnomalyAlertBody),
    asyncHandler(handlePostAnomalyAlertsResolve)
  );

  // AI-Assisted Bank Reconciliation
  app.post(
    "/api/ai/reconcile",
    authMiddleware,
    aiLimiter,
    requireCustomer,
    strictBody(aiReconcileBody, { allowServerOwned: ["companyId"] }),
    asyncHandler(handlePostAiReconcile({ getAI }))
  );

  // Bank Transactions CRUD
  app.get(
    "/api/companies/:companyId/bank-transactions",
    authMiddleware,
    requireCustomer,
    asyncHandler(handleGetCompaniesBankTransactions)
  );

  // One manually keyed bank line (S3): same shared import pipeline as statement files. A managed bank account is required. The row is strictly validated (no NaN, no
  // client-set reconciliation state), deduplicated and recorded in an import batch with undo.
  app.post(
    "/api/companies/:companyId/bank-transactions",
    authMiddleware,
    requireCustomer,
    strictBody(manualBankTransactionBody),
    asyncHandler(handlePostCompaniesBankTransactions)
  );

  // Legacy statement endpoint directs callers to CSV upload.
  app.post(
    "/api/companies/:companyId/bank-transactions/import",
    authMiddleware,
    requireCustomer,
    strictBody(aiStatementImportBody),
    asyncHandler(handlePostCompaniesBankTransactionsImport)
  );

  // Cash-flow forecast (S3). The figures come from the document-driven forecast
  // (open invoices / approved bills / payroll / tax due dates / scheduled items) and are stored as
  // a monthly snapshot. The former historical-average + model prediction fabricated inflows and
  // outflows, so no model output is stored or returned as a figure any more.
  app.post(
    "/api/ai/forecast-cashflow",
    authMiddleware,
    aiLimiter,
    requireCustomer,
    strictBody(forecastCashflowBody, { allowServerOwned: ["companyId"] }),
    asyncHandler(handlePostAiForecastCashflow)
  );

  // Get stored forecasts
  app.get(
    "/api/companies/:companyId/forecasts",
    authMiddleware,
    requireCompanyAccess("params"),
    asyncHandler(handleGetCompaniesForecasts)
  );

  app.post(
    "/api/ai/classification-feedback",
    authMiddleware,
    strictBody(classificationFeedbackBody),
    asyncHandler(handlePostAiClassificationFeedback)
  );

  // Run the full Receipt Autopilot pipeline on an OCR-extracted receipt.
  app.post(
    "/api/ai/autopilot/process",
    authMiddleware,
    aiLimiter,
    requireCustomer,
    strictBody(autopilotProcessBody, { allowServerOwned: ["companyId"] }),
    asyncHandler(handlePostAiAutopilotProcess)
  );

  // Aggregate accuracy stats for the AI Accuracy dashboard.
  app.get(
    "/api/ai/classifier-stats",
    authMiddleware,
    requireCustomer,
    asyncHandler(handleGetAiClassifierStats)
  );

  // Get / update the per-company classifier config (mode, threshold, autopilot toggle).
  app.get(
    "/api/ai/classifier-config",
    authMiddleware,
    requireCustomer,
    asyncHandler(handleGetAiClassifierConfig)
  );

  app.patch(
    "/api/ai/classifier-config",
    authMiddleware,
    requireCustomer,
    strictBody(classifierConfigPatchBody, { allowServerOwned: ["companyId"] }),
    asyncHandler(handlePatchAiClassifierConfig)
  );

  // =====================================
  // Natural Language Gateway Routes
  // =====================================

  // Main Natural Language Query Endpoint
  app.post(
    "/api/ai/nl-gateway",
    authMiddleware,
    aiLimiter,
    strictBody(nlGatewayBody, { allowServerOwned: ["companyId"] }),
    asyncHandler(handlePostAiNlGateway({ getAI }))
  );

  // Whether the assistant can answer at all (B3), so Ask shows the setup notice up front
  // instead of offering a composer that fails. Read-only; names no provider or model.
  app.get("/api/ai/status", authMiddleware, (_req: Request, res: Response) => {
    res.json({ configured: Boolean(openai) });
  });

  // Enhanced /api/ask endpoint with streaming support. POST /api/ai/chat is an alias (R05-14).
  // The client can no longer supply a system prompt (R05-10): only a named tone preset.
  app.post(
    ["/api/ask", "/api/ai/chat"],
    authMiddleware,
    aiLimiter,
    strictBody(askBody, { allowServerOwned: ["companyId"] }),
    asyncHandler(handlePostAsk({ getAI, openai }))
  );

  // Get conversation history
  app.get("/api/ask/history", authMiddleware, asyncHandler(handleGetAskHistory));

  // Autocomplete endpoints for smart suggestions
  app.get(
    "/api/autocomplete/accounts",
    authMiddleware,
    asyncHandler(handleGetAutocompleteAccounts)
  );

  app.get(
    "/api/autocomplete/customers",
    authMiddleware,
    asyncHandler(handleGetAutocompleteCustomers)
  );

  app.get(
    "/api/autocomplete/merchants",
    authMiddleware,
    asyncHandler(handleGetAutocompleteMerchants)
  );

  app.get(
    "/api/autocomplete/descriptions",
    authMiddleware,
    asyncHandler(handleGetAutocompleteDescriptions)
  );

  // Smart suggestions based on context
  app.post(
    "/api/ai/smart-suggest",
    authMiddleware,
    aiLimiter,
    strictBody(smartSuggestBody, { allowServerOwned: ["companyId"] }),
    asyncHandler(handlePostAiSmartSuggest({ getAI }))
  );
}
