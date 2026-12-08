import type { Request, Response, NextFunction } from "express";
import { PLAN_FEATURE_RULES, gatePathMatches, gateSegments } from "./featureGate";
import { disabledFeatureIds } from "../config/pilot-exclusions";

/**
 * T-320 deployment-level feature exclusion (env DISABLED_FEATURES). Mounted first on /api in
 * server/routes.ts: a route that belongs to a disabled feature answers 404 FEATURE_DISABLED for
 * EVERY method (reads too), before auth, role policy or plan gates run. 404 (not 403) so the
 * area looks absent, the same convention as another tenant's row. Unlike the plan gates this
 * never reads the company or its plan: it is the same for every caller.
 *
 * Patterns are relative to /api, lower-cased, "*" = one segment, "**" = the rest.
 */
const GROUP_PATTERNS: Readonly<Record<string, readonly string[]>> = {
  aiAssistant: [
    "ai/**", // chat, categorise, CFO advice, forecasts, NL gateway, autopilot, classifier, status
    "ask",
    "ask/**",
    "companies/*/ai-gl/**",
    "companies/*/anomalies/**",
    "companies/*/anomaly-alerts",
    "anomaly-alerts/**",
    "analytics/generate-forecast",
    "companies/*/forecasts",
    "ocr/status", // receipt OCR / scan / extract (ocr/export-excel is a plain export and stays)
    "ocr/process",
    "firm/bulk/ocr",
    "companies/*/bills/capture", // supplier-invoice OCR (captureBillFromDocument)
  ],
  payroll: [
    "companies/*/employees/**",
    "employees/**",
    "companies/*/payroll/**",
    "companies/*/payroll-runs/**",
    "payroll-runs/**",
    "payroll-items/**",
    "payslips/**",
  ],
  customerPortal: [
    // staff side
    "portal/generate-access",
    "portal/revoke-access",
    "portal/contacts/**",
    "companies/*/portal-access/**",
    "companies/*/customer-contacts/*/portal-access",
    "companies/*/customer-contacts/*/portal-invitations",
    "companies/*/portal-invitations/**",
    "companies/*/portal-accounts/**",
    // portal-user side and portal login
    "portal-invitations",
    "portal-invitations/**",
    "portal/login/**",
    "portal/*/info",
    "portal/*/overview",
    "portal/*/invoices/**",
    "portal/*/invoices",
    "portal/*/statement",
    "portal/*/quotes/**",
    "portal/*/quotes",
    "portal/*/documents",
    "client-portal/**",
  ],
  einvoiceTransmission: [
    // Provider/ASP traffic. Local drafting stays: validate, generate-einvoice, einvoice-xml,
    // einvoice/status, settings, readiness, compliance, documents, archive, identity.
    "invoices/*/einvoice/submit",
    "invoices/*/einvoice/resubmit",
    "invoices/*/einvoice/refresh-status",
    "invoices/*/einvoice/cancel",
    "invoices/*/einvoice/confirm-environment",
    "invoices/*/einvoice/link",
    "invoices/*/einvoice/release",
    "companies/*/einvoicing/inbound",
    "companies/*/einvoicing/inbound/**",
    "companies/*/einvoicing/acube",
    "companies/*/einvoicing/acube/**",
    "companies/*/einvoicing/exchange",
    "companies/*/einvoicing/exchange/**",
    "companies/*/einvoicing/lifecycle",
    "companies/*/einvoicing/lifecycle/**",
    "companies/*/einvoicing/partner",
    "companies/*/einvoicing/partner/**",
    "companies/*/einvoicing/approver-links",
    "companies/*/einvoicing/approver-links/**",
    "companies/*/einvoice/partner/**",
    "webhooks/einvoice/**",
    "portal/einvoicing-approve/**",
  ],
  documentIntake: [
    "webhooks/email-intake",
    "firm/email-intake/**",
    "companies/*/document-requirements",
    "companies/*/document-requirements/**",
    "companies/*/document-chases",
    "companies/*/document-chases/**",
  ],
  // SMS has no route of its own: the only send is the dunning scheduler's `sms` channel (see
  // scheduler.service.ts, which checks the flag). The group has no path patterns on purpose.
  smsMessaging: [],
  // Endpoint management only; inbound provider callbacks (/api/webhooks/<provider>) never match
  // the :uuid / events patterns. The delivery worker checks the flag itself (webhook.service.ts).
  outboundWebhooks: [
    "companies/*/webhooks",
    "companies/*/webhooks/**",
    "webhooks/events",
    "webhooks/:uuid",
    "webhooks/:uuid/**",
  ],
  // E-commerce connect/sync (Shopify, Stripe payouts) and Google Sheets. The OAuth accounting
  // and POS connectors (Xero, QuickBooks, Zoho, Foodics, Salla) expose no connect/sync route.
  thirdPartyConnectors: [
    "integrations/ecommerce",
    "integrations/ecommerce/**",
    "integrations/google-sheets/**",
    "admin/integrations/google-sheets/**",
  ],
  // Google/Microsoft sign-in. Password login (auth/login) is a different path and stays.
  socialLogin: ["auth/oauth/**"],
};

/** Patterns matched before a group's own (a path carved out of a broader pattern). */
const CARVE_OUTS: Readonly<Record<string, readonly string[]>> = {
  customerPortal: ["portal/einvoicing-approve/**"],
};

function matches(patterns: readonly string[], segs: string[]): boolean {
  return patterns.some((p) => gatePathMatches(p, segs));
}

/**
 * The disabled feature id a request path belongs to, or null. `disabled` defaults to the
 * deployment's DISABLED_FEATURES.
 */
export function disabledFeatureForPath(
  path: string,
  disabled: readonly string[] = disabledFeatureIds()
): string | null {
  if (disabled.length === 0) return null;
  const { segs } = gateSegments(path);
  if (segs.length === 0) return null;
  for (const id of disabled) {
    const patterns = GROUP_PATTERNS[id];
    if (patterns && !(CARVE_OUTS[id] && matches(CARVE_OUTS[id], segs)) && matches(patterns, segs)) {
      return id;
    }
    // Plan-feature ids (including the groups that are also plan features, as a union with their
    // own table): every route the plan gate table names for it, for every method.
    for (const rule of PLAN_FEATURE_RULES) {
      if (rule.feature === id && !rule.when && gatePathMatches(rule.pattern, segs)) return id;
    }
  }
  return null;
}

export function pilotFeatureExclusionPolicy(req: Request, res: Response, next: NextFunction): void {
  const disabled = disabledFeatureIds();
  if (disabled.length === 0 || req.method === "OPTIONS") return next();
  // baseUrl + path, never originalUrl: an absolute-form request line (GET http://x/api/ai/status)
  // leaves originalUrl as the full URL, which no pattern would match. Express resolves the route
  // from the pathname, so this is the path the route table sees.
  const full = `${req.baseUrl || ""}${req.path}`;
  // A malformed percent sequence cannot be matched reliably: refuse it (400) rather than let a
  // segment slip past the group tables. Express would answer 400 for such a param anyway.
  if (gateSegments(full).malformed) {
    res.status(400).json({ message: "Malformed request path.", code: "BAD_PATH_ENCODING" });
    return;
  }
  const feature = disabledFeatureForPath(full, disabled);
  if (!feature) return next();
  res.status(404).json({
    message: "This feature is not available in this deployment.",
    code: "FEATURE_DISABLED",
    messageKey: "forms.serverErrors.FEATURE_DISABLED",
    feature,
  });
}
