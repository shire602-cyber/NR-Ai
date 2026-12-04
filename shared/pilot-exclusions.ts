import { PLAN_FEATURES, type PlanFeature } from "./plans";

/**
 * Deployment-level feature exclusions (T-320, tracker P03 "Keep excluded features out of reach").
 *
 * `DISABLED_FEATURES` is a comma list of ids. The pilot groups below name whole product
 * areas; any plan-feature id from shared/plans.ts is also accepted (the routes of that feature in
 * the plan gate table, server/middleware/featureGate.ts PLAN_FEATURE_RULES, are then refused for
 * every method). `bookkeeping` and `einvoiceCore` are the core and cannot be disabled.
 *
 * Client-safe: no server imports.
 */
export const PILOT_GROUP_IDS = [
  /** AI chat, categorisation, forecasts, anomaly scans, AI GL queue and receipt OCR. */
  "aiAssistant",
  /** Employees, payroll runs, items, WPS/SIF, leave, settlements. */
  "payroll",
  /** Staff-side portal invitations/contacts, portal-user endpoints and portal login. */
  "customerPortal",
  /** Anything that talks to an e-invoicing provider/ASP. Local drafting and XML preview stay. */
  "einvoiceTransmission",
  /** Email intake and document chasing. */
  "documentIntake",
  /**
   * Every SMS send: dunning SMS through Twilio (scheduler channel `sms`) and the SMS reminder
   * switch in the reminder rules. Email and in-app reminders stay.
   */
  "smsMessaging",
  /**
   * Outbound webhooks: endpoint management routes (`/webhooks`), and the delivery worker, so no
   * HTTP request is ever made to a customer webhook URL. Inbound provider callbacks under
   * `/api/webhooks/<provider>` are not touched.
   */
  "outboundWebhooks",
  /**
   * Third-party connectors that move books data to or from another vendor: e-commerce connect and
   * sync (Shopify, Stripe payouts), Google Sheets export/import and the Sheets delivery channel.
   * The OAuth accounting/POS connectors (Xero, QuickBooks, Zoho, Foodics, Salla) have no connect
   * or sync route and no job today (status and CSV migration import only); the group is what a
   * future connect route must be added to.
   */
  "thirdPartyConnectors",
  /**
   * Google and Microsoft sign-in (`/api/auth/oauth/**`). The sign-in page hides the buttons when
   * the providers endpoint answers 404. Password sign-in is unaffected.
   */
  "socialLogin",
] as const;
export type PilotGroupId = (typeof PILOT_GROUP_IDS)[number];

/** The full recommended pilot `DISABLED_FEATURES` value (every group; docs/release/DEPLOY-RUNBOOK.md). */
export const RECOMMENDED_PILOT_DISABLED_FEATURES = PILOT_GROUP_IDS.join(",");

/** Plan features that make up the core and may never be switched off. */
export const PILOT_PROTECTED_FEATURES: readonly PlanFeature[] = ["bookkeeping", "einvoiceCore"];

/**
 * Plan features the server has no route table for (quotes, creditNotes, invoiceTemplates,
 * bankImport, advancedReports are core-module routes gated as `bookkeeping`) or whose routes are
 * core reads (multiCurrency: exchange rates every document needs). Disabling them would do nothing
 * or break bookkeeping, so boot refuses them instead of pretending. A unit test pins this list to
 * PLAN_FEATURE_RULES.
 */
export const PILOT_NO_EFFECT_FEATURES: readonly PlanFeature[] = [
  "quotes",
  "creditNotes",
  "invoiceTemplates",
  "bankImport",
  "advancedReports",
  "multiCurrency",
];

/** Every id DISABLED_FEATURES accepts. */
export const DISABLED_FEATURE_IDS: readonly string[] = [
  ...new Set<string>([
    ...PILOT_GROUP_IDS,
    ...PLAN_FEATURES.filter(
      (f) => !PILOT_PROTECTED_FEATURES.includes(f) && !PILOT_NO_EFFECT_FEATURES.includes(f)
    ),
  ]),
];

export type DisabledFeatureId = string;

export class DisabledFeaturesError extends Error {
  constructor(public readonly unknown: string[]) {
    super(
      `DISABLED_FEATURES has unknown or protected ids: ${unknown.join(", ")}. Accepted: ${DISABLED_FEATURE_IDS.join(", ")}`
    );
    this.name = "DisabledFeaturesError";
  }
}

/** Parse the comma list. Empty/blank = []. Unknown ids throw (the server then refuses to boot). */
export function parseDisabledFeatures(raw: string | undefined | null): DisabledFeatureId[] {
  if (raw == null) return [];
  const ids = [
    ...new Set(
      raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    ),
  ];
  const bad = ids.filter((id) => !DISABLED_FEATURE_IDS.includes(id));
  if (bad.length) throw new DisabledFeaturesError(bad);
  return ids;
}

/**
 * Client route prefixes that belong to a pilot group (the signed-in app). Plan-feature routes
 * (fixed assets, budgets ...) are resolved through featureForRoute in client/src/lib/plan-routes.ts.
 */
export const PILOT_ROUTE_GROUPS: ReadonlyArray<readonly [prefix: string, id: DisabledFeatureId]> = [
  ["/payroll", "payroll"],
  ["/employees", "payroll"],
  ["/assistant", "aiAssistant"],
  ["/ai-chat", "aiAssistant"],
  ["/smart-assistant", "aiAssistant"],
  ["/ai-cfo", "aiAssistant"],
  ["/ai-gl", "aiAssistant"],
  ["/firm/document-chasing", "documentIntake"],
  ["/document-chasing", "documentIntake"],
  ["/firm/email-intake", "documentIntake"],
  ["/ai", "aiAssistant"],
  ["/ai-inbox", "aiAssistant"],
  ["/ai-features", "aiAssistant"],
  ["/anomaly-detection", "aiAssistant"],
  ["/portal/einvoicing-approve", "einvoiceTransmission"],
  ["/client-portal", "customerPortal"],
  ["/portal", "customerPortal"],
  ["/integrations-hub", "thirdPartyConnectors"],
  ["/integrations", "thirdPartyConnectors"],
];

/** The disabled id that hides this client route, or null. `featureOf` maps a route to a plan feature. */
export function disabledIdForRoute(
  path: string,
  disabled: readonly string[],
  featureOf?: (path: string) => string | null
): string | null {
  if (disabled.length === 0) return null;
  const p = path.split("?")[0];
  for (const [prefix, id] of PILOT_ROUTE_GROUPS) {
    if ((p === prefix || p.startsWith(`${prefix}/`)) && disabled.includes(id)) return id;
  }
  const feature = featureOf?.(p) ?? null;
  return feature && disabled.includes(feature) ? feature : null;
}
