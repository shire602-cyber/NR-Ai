// AI anomaly handlers: detect anomalies, list and resolve anomaly alerts.
// Handlers moved from ai.routes.ts (R20-09); the route registrations (paths and
// middleware order) stay in ai.routes.ts.
import { DATA_BLOCK_INSTRUCTION, wrapUserData } from "../../services/ai/data-blocks";
import type { Request, Response } from "express";
import { z } from "zod";

import { resolveModel } from "../../services/ai/model-router";
import { storage } from "../../storage";
import { AiHandlerContext, ProviderCallTracker, UUID_RE, log, sendAiError } from "./shared";

/** Language of the model-written `title` / `description`: the reader's UI language. */
export function anomalyLanguageInstruction(locale: unknown): string {
  return typeof locale === "string" && locale.toLowerCase().startsWith("ar")
    ? "Write every `title` and `description` in clear, professional Modern Standard Arabic (UAE business register). Keep invoice numbers, merchant names, amounts and dates exactly as given and do not translate them. Keep the JSON keys and the `type`, `severity` and `entityType` values in English."
    : "Write every `title` and `description` in English.";
}

/** System prompt of the AI anomaly scan, in the reader's language. */
export function buildAnomalySystemPrompt(locale: unknown): string {
  return `You are an AI fraud detection and anomaly detection system for UAE business accounting.

Analyze transactions for:
1. **Duplicates**: Same amount + similar date + same vendor/customer
2. **Unusual amounts**: Transactions significantly higher/lower than typical patterns
3. **Timing anomalies**: Transactions at unusual times or frequencies
4. **Category mismatches**: Expenses that don't match their category
5. **Potential fraud indicators**: Round numbers, weekend transactions, etc.

Respond with JSON:
{
  "anomalies": [
    {
      "type": "duplicate|unusual_amount|timing|category_mismatch|potential_fraud",
      "severity": "low|medium|high|critical",
      "title": "Brief title",
      "description": "Detailed explanation. Name documents by their number (invoices) or merchant and date (receipts); never quote an id.",
      "entityType": "invoice|receipt",
      "entityId": "uuid",
      "duplicateOfId": "uuid if duplicate",
      "confidence": 0.85
    }
  ],
  "summary": {
    "totalAnomalies": 5,
    "criticalCount": 1,
    "potentialDuplicates": 2,
    "unusualTransactions": 2
  }
}

${anomalyLanguageInstruction(locale)}

${DATA_BLOCK_INSTRUCTION}`;
}

/** Recency window and row caps of the AI anomaly scan (T-326). */
export const ANOMALY_WINDOW_DAYS = 180;
export const ANOMALY_MAX_ROWS_PER_KIND = 200;
/** Serialised payload ceiling, below the 60000 wrapUserData limit so nothing is ever sliced. */
export const ANOMALY_PAYLOAD_MAX_CHARS = 60_000;
const ANOMALY_PAYLOAD_BUDGET = 55_000;

const clip = (v: unknown, n = 80) => (typeof v === "string" ? v.slice(0, n) : v);

/**
 * Serialises the scan input as valid JSON under the payload ceiling. Inputs arrive newest first;
 * whole records are dropped from the oldest end of the larger list until it fits, so the text is
 * never cut mid-record.
 */
export function buildAnomalyPayload(
  invoiceRows: Array<{
    id: string;
    customerName: string | null;
    total: unknown;
    date: unknown;
    number: string | null;
  }>,
  receiptRows: Array<{
    id: string;
    merchant: string | null;
    amount: unknown;
    date: unknown;
    category: string | null;
  }>
) {
  let invoices = invoiceRows.map((i) => ({
    id: i.id,
    type: "invoice",
    customerName: clip(i.customerName),
    amount: i.total,
    date: i.date,
    number: clip(i.number),
  }));
  let receipts = receiptRows.map((r) => ({
    id: r.id,
    type: "receipt",
    merchant: clip(r.merchant),
    amount: r.amount,
    date: r.date,
    category: clip(r.category),
  }));
  let json = JSON.stringify({ invoices, expenses: receipts });
  // Drop one whole record at a time from the end (oldest) of whichever list is longer, so
  // neither kind is starved.
  while (json.length > ANOMALY_PAYLOAD_BUDGET && (invoices.length || receipts.length)) {
    if (invoices.length >= receipts.length) invoices = invoices.slice(0, -1);
    else receipts = receipts.slice(0, -1);
    json = JSON.stringify({ invoices, expenses: receipts });
  }
  return {
    json,
    invoices: invoiceRows.slice(0, invoices.length),
    receipts: receiptRows.slice(0, receipts.length),
  };
}

/**
 * Stable key so a re-scan does not duplicate an alert: type + entity when the model named a record
 * of this company, else type + normalised title. The title fallback is best-effort only: it
 * depends on the model's wording and the reader's locale, so a re-worded title can still repeat.
 */
export function anomalyDedupeKey(
  type: string,
  entityType: unknown,
  entityId: string | undefined,
  title: unknown,
  duplicateOfId?: string
): string {
  const t = type.trim().toLowerCase();
  if (entityId && typeof entityType === "string") {
    // "A duplicates B" and "B duplicates A" are the same finding: key on the sorted pair.
    if (t === "duplicate" && duplicateOfId) {
      const pair = [entityId.toLowerCase(), duplicateOfId.toLowerCase()].sort().join("|");
      return `ai:${t}:${entityType.toLowerCase()}:${pair}`;
    }
    return `ai:${t}:${entityType.toLowerCase()}:${entityId.toLowerCase()}`;
  }
  const norm = String(title ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  return `ai:${t}:title:${norm}`;
}

const STORED_ANOMALY_TYPES = new Set([
  "duplicate",
  "unusual_amount",
  "unusual_timing",
  "unusual_category",
  "potential_fraud",
]);
/** The prompt's wording mapped to the vocabulary the rules engine stores. */
const ANOMALY_TYPE_ALIASES: Record<string, string> = {
  timing: "unusual_timing",
  category_mismatch: "unusual_category",
};
const ANOMALY_SEVERITIES = new Set(["low", "medium", "high", "critical"]);
const ANOMALY_ENTITY_TYPES = new Set(["invoice", "receipt", "journal_entry"]);

const lowerToken = (v: unknown) =>
  typeof v === "string"
    ? v
        .trim()
        .toLowerCase()
        .replace(/[\s-]+/g, "_")
    : "";

/** Model confidence to a finite 0..1 number (values above 1 up to 100 are percent), else null. */
function normalizeConfidence(v: unknown): number | null {
  let n: number;
  if (typeof v === "number") n = v;
  else if (typeof v === "string" && /^\s*(\d+\.?\d*|\.\d+)\s*%?\s*$/.test(v)) {
    n = Number.parseFloat(v);
    if (v.includes("%")) n = n / 100;
  } else return null;
  if (!Number.isFinite(n) || n < 0) return null;
  if (n > 1) n = n <= 100 ? n / 100 : 1;
  return n;
}

const ANOMALY_FINDING_KEYS = Object.fromEntries(
  [
    "type",
    "severity",
    "title",
    "description",
    "entityType",
    "entityId",
    "duplicateOfId",
    "confidence",
  ].map((k) => [k, null])
);

const anomalyFindingSchema = z
  .object({
    type: z.unknown().transform((v) => {
      const t = lowerToken(v);
      const mapped = ANOMALY_TYPE_ALIASES[t] ?? t;
      return STORED_ANOMALY_TYPES.has(mapped) ? mapped : null;
    }),
    severity: z.unknown().transform((v) => {
      const s = lowerToken(v);
      return ANOMALY_SEVERITIES.has(s) ? s : "medium";
    }),
    title: z.unknown(),
    description: z.unknown(),
    entityType: z.unknown().transform((v) => {
      const t = lowerToken(v);
      const mapped = t === "expense" || t === "expenses" ? "receipt" : t;
      return ANOMALY_ENTITY_TYPES.has(mapped) ? mapped : undefined;
    }),
    entityId: z.unknown(),
    duplicateOfId: z.unknown(),
    confidence: z.unknown().transform(normalizeConfidence),
  })
  .passthrough();

export type NormalizedAnomalyFinding = {
  type: string;
  severity: "low" | "medium" | "high" | "critical";
  title: unknown;
  description: unknown;
  entityType: "invoice" | "receipt" | "journal_entry" | undefined;
  entityId: unknown;
  duplicateOfId: unknown;
  confidence: number | null;
};

/**
 * Normalises one model-written finding before anything is stored (T-469). Returns null when the
 * item is not an object or its type is not one the alerts table uses; every other bad field is
 * replaced by a safe value (severity medium, confidence null, entityType undefined).
 */
export function normalizeAnomalyFinding(raw: unknown): NormalizedAnomalyFinding | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  // zod 4 rejects a missing key even for z.unknown(): fill the keys the schema names.
  const parsed = anomalyFindingSchema.safeParse({ ...ANOMALY_FINDING_KEYS, ...raw });
  if (!parsed.success || !parsed.data.type) return null;
  const d = parsed.data;
  return {
    type: d.type as string,
    severity: d.severity as NormalizedAnomalyFinding["severity"],
    title: d.title,
    description: d.description,
    entityType: d.entityType as NormalizedAnomalyFinding["entityType"],
    entityId: d.entityId,
    duplicateOfId: d.duplicateOfId,
    confidence: d.confidence as number | null,
  };
}

/** Parses the completion text; anything that is not a JSON object becomes an empty result. */
export function parseAnomalyCompletion(
  content: string | null | undefined
): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(content || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** POST /api/ai/detect-anomalies */
export function handlePostAiDetectAnomalies({ getAI }: Pick<AiHandlerContext, "getAI">) {
  return async (req: Request, res: Response) => {
    const providerCall = new ProviderCallTracker();
    try {
      const { companyId, locale } = req.body;
      const userId = req.user!.id;

      if (!companyId) {
        return res
          .status(400)
          .json({ code: "COMPANY_ID_REQUIRED", message: "Company ID required" });
      }

      // Verify company access
      const hasAccess = await storage.hasCompanyAccess(userId, companyId);
      if (!hasAccess) {
        return res.status(404).json({ code: "COMPANY_NOT_FOUND", message: "Company not found" });
      }

      const since = new Date(Date.now() - ANOMALY_WINDOW_DAYS * 86_400_000);
      const invoices = await storage.getInvoicesForAnomalyScan(
        companyId,
        since,
        ANOMALY_MAX_ROWS_PER_KIND
      );
      const receipts = await storage.getReceiptsForAnomalyScan(
        companyId,
        since,
        ANOMALY_MAX_ROWS_PER_KIND
      );

      const {
        json: transactionJson,
        invoices: sentInvoices,
        receipts: sentReceipts,
      } = buildAnomalyPayload(invoices, receipts);

      providerCall.begin();
      const completion = await getAI(req, "advisory").chat.completions.create({
        model: resolveModel("advisory"),
        messages: [
          {
            role: "system",
            content: buildAnomalySystemPrompt(locale),
          },
          {
            role: "user",
            content: `Analyze these transactions for anomalies. The data covers only the last ${ANOMALY_WINDOW_DAYS} days, lists the newest records first, leaves out draft, void and cancelled invoices, and is capped at ${ANOMALY_MAX_ROWS_PER_KIND} records of each kind (${sentInvoices.length} invoices and ${sentReceipts.length} receipts are included), so do not report older or missing records as gaps.
${wrapUserData("transactions", transactionJson, ANOMALY_PAYLOAD_MAX_CHARS)}`,
          },
        ],
        response_format: { type: "json_object" },
        temperature: 0.1,
      });
      providerCall.end();

      const aiResponse = parseAnomalyCompletion(completion.choices[0]?.message?.content);

      // Store detected anomalies. AI-returned UUIDs (entityId, duplicateOfId)
      // are NOT trusted: a hallucinated or prompt-injected UUID could reference
      // another tenant's record, producing cross-tenant pollution. We validate
      // each ID belongs to the calling company before persisting; on mismatch
      // we drop the field so the alert remains useful but not poisoned.
      const validateBelongsToCompany = async (
        entityType: string | undefined,
        entityId: string | undefined
      ): Promise<string | undefined> => {
        if (!entityId || typeof entityId !== "string") return undefined;
        if (!UUID_RE.test(entityId)) return undefined;
        try {
          // Storage getters are tenant-scoped: passing companyId means a
          // hit also proves the record belongs to the tenant — no need to
          // re-check r.companyId === companyId.
          if (entityType === "invoice") {
            return (await storage.getInvoice(entityId, companyId)) ? entityId : undefined;
          }
          if (entityType === "receipt") {
            return (await storage.getReceipt(entityId, companyId)) ? entityId : undefined;
          }
          if (entityType === "journal_entry") {
            return (await storage.getJournalEntry(entityId, companyId)) ? entityId : undefined;
          }
        } catch (err) {
          log.warn({ err, entityType, entityId }, "AI anomaly entity validation failed");
          return undefined;
        }
        return undefined;
      };

      // Broken-path sweep: the model quoted record ids ("Invoice with ID '77cb…'") into text the
      // user reads. Ids are replaced by the document's own reference before anything is stored.
      const refs = new Map<string, string>();
      for (const i of sentInvoices) refs.set(i.id, i.number || i.customerName || "");
      for (const r of sentReceipts) {
        refs.set(
          r.id,
          [r.merchant, r.date ? String(r.date).slice(0, 10) : ""].filter(Boolean).join(" ")
        );
      }
      let alertsCreated = 0;
      const findings = Array.isArray(aiResponse.anomalies) ? aiResponse.anomalies : [];
      for (const rawFinding of findings) {
        try {
          const anomaly = normalizeAnomalyFinding(rawFinding);
          if (!anomaly) {
            log.warn({ companyId }, "AI anomaly item rejected by validation — skipping");
            continue;
          }
          const title = replaceRecordIds(anomaly.title, refs);
          const description = replaceRecordIds(anomaly.description, refs);
          // The response echoes the model's list: keep it free of raw record ids too.
          Object.assign(rawFinding as object, { title, description });
          const entityId = typeof anomaly.entityId === "string" ? anomaly.entityId : undefined;
          const duplicateOfId =
            typeof anomaly.duplicateOfId === "string" ? anomaly.duplicateOfId : undefined;
          const safeRelatedId = await validateBelongsToCompany(anomaly.entityType, entityId);
          // duplicateOfId must reference the same entity type as the anomaly
          // (a "duplicate invoice" alert points at another invoice).
          const safeDuplicateId = await validateBelongsToCompany(anomaly.entityType, duplicateOfId);

          if (entityId && !safeRelatedId) {
            log.warn(
              { companyId, entityType: anomaly.entityType, aiReturnedId: entityId },
              "AI returned entityId not owned by tenant — dropping field"
            );
          }
          if (duplicateOfId && !safeDuplicateId) {
            log.warn(
              { companyId, entityType: anomaly.entityType, aiReturnedId: duplicateOfId },
              "AI returned duplicateOfId not owned by tenant — dropping field"
            );
          }

          const type = anomaly.type;
          if (!title || !description) continue;
          const created = await storage.createAnomalyAlertIfNew({
            dedupeKey: anomalyDedupeKey(
              type,
              anomaly.entityType,
              safeRelatedId,
              title,
              safeDuplicateId
            ),
            companyId,
            type,
            severity: anomaly.severity,
            title,
            description,
            relatedEntityType: anomaly.entityType,
            relatedEntityId: safeRelatedId,
            duplicateOfId: safeDuplicateId,
            aiConfidence: anomaly.confidence,
          });
          if (created) alertsCreated++;
        } catch (err) {
          // One bad item must not lose the rest of the batch (or the spent quota).
          log.warn({ err, companyId }, "AI anomaly item could not be saved — skipping");
        }
      }

      res.json({ anomalies: [], ...aiResponse, alertsCreated });
    } catch (error: unknown) {
      log.error({ err: error }, "Anomaly detection error");
      sendAiError(res, error, providerCall);
    }
  };
}

/** GET /api/companies/:companyId/anomaly-alerts */
export const handleGetCompaniesAnomalyAlerts = async (req: Request, res: Response) => {
  try {
    const { companyId } = req.params;
    const { resolved } = req.query;
    const userId = req.user!.id;

    // Verify company access
    const hasAccess = await storage.hasCompanyAccess(userId, companyId);
    if (!hasAccess) {
      return res.status(404).json({ code: "COMPANY_NOT_FOUND", message: "Company not found" });
    }

    let alerts;
    if (resolved === "false") {
      alerts = await storage.getUnresolvedAnomalyAlerts(companyId);
    } else {
      alerts = await storage.getAnomalyAlertsByCompanyId(companyId);
    }

    res.json(alerts);
  } catch (error: unknown) {
    sendAiError(res, error);
  }
};

/** POST /api/anomaly-alerts/:id/resolve */
export const handlePostAnomalyAlertsResolve = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { note } = req.body;
    const userId = req.user!.id;

    // Get alert to verify company access
    const alert = await storage.getAnomalyAlertById(id);
    if (!alert) {
      return res.status(404).json({ code: "ALERT_NOT_FOUND", message: "Alert not found" });
    }

    const hasAccess = await storage.hasCompanyAccess(userId, alert.companyId);
    if (!hasAccess) {
      return res.status(404).json({ code: "ALERT_NOT_FOUND", message: "Alert not found" });
    }

    const resolvedAlert = await storage.resolveAnomalyAlert(id, userId, note);
    res.json(resolvedAlert);
  } catch (error: unknown) {
    sendAiError(res, error);
  }
};

/**
 * Replaces record ids (UUIDs, optionally quoted and introduced by "ID") in AI-written text with
 * the record's own reference (invoice number, receipt merchant and date). An id the map does not
 * know is dropped with its "with ID" lead-in, so no raw id reaches the user.
 */
export function replaceRecordIds(text: unknown, refs: Map<string, string>): string {
  if (typeof text !== "string") return "";
  const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
  return text
    .replace(
      new RegExp(`\\s*(?:with\\s+)?(?:ID|id)\\s*['"‘’“”]?(${uuid})['"‘’“”]?`, "gi"),
      (_m, id: string) => {
        const ref = refs.get(id.toLowerCase());
        return ref ? ` ${ref}` : "";
      }
    )
    .replace(
      new RegExp(`['"‘’“”]?(${uuid})['"‘’“”]?`, "gi"),
      (_m, id: string) => refs.get(id.toLowerCase()) ?? ""
    )
    .replace(/\s{2,}/g, " ")
    .trim();
}
