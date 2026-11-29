/**
 * The write gates a company's plan applies, as plain data both sides read: the server's central
 * feature policy (server/middleware/featureGate.ts) builds its bookkeeping rules from these lists,
 * and the client's read-only form lock (client/src/lib/plan-routes.ts) derives which pages it
 * locks from the same lists, so the screen never disables a form the server would accept.
 */

/**
 * Core bookkeeping modules every paid plan includes. Listed so that a company whose trial ended
 * without a plan cannot add or change records in them (reads, exports and PDFs stay open).
 * Billing, team, onboarding, automations switches, notification settings, backups and data
 * export are deliberately absent: a planless company can still choose a plan and take its data.
 */
export const CORE_COMPANY_MODULES = [
  "invoices",
  "bills",
  "receipts",
  "journal",
  "journal-templates",
  "accounts",
  "seed-accounts",
  "customer-contacts",
  "vendors",
  "products",
  "quotes",
  "credit-notes",
  "debit-notes",
  "customer-deposits",
  "customer-credits",
  "vendor-prepayments",
  "receivables",
  "reminders",
  "reminder-settings",
  "customer-statements",
  "invoice-templates",
  "recurring-bills",
  "bank-accounts",
  "bank-statements",
  "bank-transactions",
  "bank-connections",
  "bank-reconciliations",
  "auto-reconcile",
  "reconciliation-rules",
  "vat-returns",
  "vat-workpapers",
  "tax-returns-archive",
  "period-lock",
  "inventory",
  "warehouses",
  "stocktakes",
  "fx-revaluations",
  "imports",
  "documents",
  "document-versions",
  "einvoicing",
  "ai-gl",
] as const;

export const CORE_ROW_MODULES = [
  "invoices",
  "bills",
  "receipts",
  "journal",
  "journal-templates",
  "accounts",
  "products",
  "quotes",
  "credit-notes",
  "vat-returns",
  "bank-connections",
  "reconciliation-rules",
  "exchange-rates",
  "documents",
  "tax-returns-archive",
  "reminder-settings",
] as const;

/**
 * The modules inside the core lists above that the E-invoicing package keeps (they hold the
 * customers, suppliers, items and sales documents an e-invoice strictly needs). The server gates
 * them on the `einvoiceCore` feature, which every plan and the package include, and gates the
 * rest of the core on `bookkeeping`, which the package does not include.
 */
export const EINVOICE_CORE_COMPANY_MODULES = [
  "invoices",
  "credit-notes",
  "debit-notes",
  "customer-contacts",
  "vendors",
  "products",
] as const;

export const EINVOICE_CORE_ROW_MODULES = ["invoices", "credit-notes", "products"] as const;

/**
 * The E-invoicing package is e-invoicing only, so it is DEFAULT-DENY on the server for reads and
 * writes. A request is allowed only when its path (under /api; "*" one segment, "**" the rest; a
 * leading "GET " limits a pattern to reads) is in EINVOICE_PACKAGE_ALLOWED_PATHS, none of its
 * segments is a report-like word (EINVOICE_PACKAGE_DENIED_SEGMENTS) and it matches no explicit
 * denial (EINVOICE_PACKAGE_DENIED_PATHS, checked first). Allowed: e-invoicing itself, the
 * customers, suppliers, items and sales documents it needs, the exchange-rate lookups a
 * foreign-currency invoice uses, the read-only lists the invoice screens fill their pickers from,
 * and what any account needs (company settings, onboarding, billing, team).
 */
export const EINVOICE_PACKAGE_ALLOWED_PATHS: readonly string[] = [
  "companies/*",
  "companies/*/preferences",
  "companies/*/logo",
  "companies/*/onboarding/**",
  "companies/*/billing/**",
  "companies/*/team/**",
  "companies/*/einvoicing/**",
  "companies/*/einvoice/**",
  // Exchange rates: list, create, delete, lookup, convert, feed status. NOT revalue.
  "companies/*/exchange-rates",
  "companies/*/exchange-rates/*",
  ...EINVOICE_CORE_COMPANY_MODULES.map((m) => `companies/*/${m}/**`),
  // Read-only pickers of the invoice screens (chart-of-accounts list for line accounts, tax
  // rates, numbering, invoice templates).
  "GET companies/*/accounts",
  "GET companies/*/tax-rates",
  "GET companies/*/numbering",
  "GET companies/*/invoice-templates",
  "invoices/**",
  "credit-notes/**",
  "debit-notes/**",
  "products/**",
  "customer-contacts/**",
  "vendors/**",
];

/** Sub-routes of an allowed module that are accounting, not e-invoicing (checked before the allow-list). */
export const EINVOICE_PACKAGE_DENIED_PATHS: readonly string[] = [
  "companies/*/exchange-rates/revalue/**",
  "companies/*/onboarding/coa-template",
  "companies/*/vendors/aging",
  "companies/*/vendors/backfill",
  "companies/*/vendors/*/statement",
  "companies/*/invoices/*/payments",
  "companies/*/invoices/*/payment-links",
  "companies/*/invoices/*/write-off/**",
  "companies/*/invoices/*/send-reminder",
  "companies/*/customer-contacts/*/portal-access",
  "companies/*/customer-contacts/*/portal-invitations",
  "products/*/movements",
  "products/*/write-down",
  "products/*/write-down-reversal",
];

/** A path segment with any of these words is a report, ageing, statement or export: refused. */
export const EINVOICE_PACKAGE_DENIED_SEGMENTS: readonly string[] = [
  "aging",
  "ageing",
  "statement",
  "statements",
  "report",
  "reports",
  "export",
  "exports",
  "revalue",
  "trial-balance",
  "general-ledger",
  "profit-loss",
  "balance-sheet",
  "cash-flow",
  "financial-statements",
  "consolidated-statements",
];

/**
 * First path segments of routes that belong to no company (sign-in, notifications, public
 * pages, the company list, provider callbacks, platform and firm consoles that have their own
 * callers). Any OTHER route that names no company is refused for a caller whose every company is
 * on the E-invoicing package (fail closed).
 */
export const EINVOICE_PACKAGE_NON_TENANT_SEGMENTS: readonly string[] = [
  "auth",
  "notifications",
  "notification-preferences",
  "csrf-token",
  "version",
  "public",
  "waitlist",
  "marketing",
  "help-tips",
  "news",
  "regulatory-news",
  "feedback",
  "client-errors",
  "push",
  "team-invitations",
  "billing",
  "admin",
  "firm",
  "portal",
  "client-portal",
  "portal-invitations",
  "webhooks",
  "referral",
  "companies",
  "exchange-rates",
  "onboarding",
  "v1",
  "csp-report",
];

export type CoreGatedModule =
  | (typeof CORE_COMPANY_MODULES)[number]
  | (typeof CORE_ROW_MODULES)[number];

/**
 * App pages that write through a core bookkeeping module, by route prefix. A page that is not
 * listed here (and not a plan-feature page) writes through endpoints the server does not gate
 * (feedback, team, admin and firm consoles, integrations, notification settings ...), so the
 * client leaves its forms alone. tests/unit/step4-plan-states.test.ts pins each module against
 * the server's rule table.
 */
export const CORE_ROUTE_MODULES: ReadonlyArray<readonly [prefix: string, module: CoreGatedModule]> =
  [
    ["/invoices", "invoices"],
    ["/sales", "invoices"],
    ["/bill-pay", "bills"],
    ["/receipts", "receipts"],
    ["/receipt-autopilot", "receipts"],
    ["/journal", "journal"],
    ["/journal-entries", "journal"],
    ["/accounts", "accounts"],
    ["/chart-of-accounts", "accounts"],
    ["/contacts", "customer-contacts"],
    ["/vendors", "vendors"],
    ["/inventory", "inventory"],
    ["/quotes", "quotes"],
    ["/credit-notes", "credit-notes"],
    ["/debit-notes", "debit-notes"],
    ["/invoice-templates", "invoice-templates"],
    ["/document-versions", "document-versions"],
    ["/document-vault", "documents"],
    ["/reconciliation-rules", "reconciliation-rules"],
    ["/exchange-rates", "exchange-rates"],
    ["/banking", "bank-reconciliations"],
    ["/bank-accounts", "bank-accounts"],
    ["/bank-reconciliation", "bank-reconciliations"],
    ["/bank-feeds", "bank-reconciliations"],
    ["/auto-reconcile", "auto-reconcile"],
    ["/vat-filing", "vat-returns"],
    ["/vat-autopilot", "vat-returns"],
    ["/vat-bad-debt-relief", "vat-returns"],
    ["/tax-return-archive", "tax-returns-archive"],
    ["/import", "imports"],
    ["/reminders", "reminders"],
    ["/payment-chasing", "reminders"],
  ];

/** The core bookkeeping module a page writes through, or null. */
export function coreModuleForRoute(path: string): CoreGatedModule | null {
  const p = path.split("?")[0];
  for (const [prefix, module] of CORE_ROUTE_MODULES) {
    if (p === prefix || p.startsWith(`${prefix}/`)) return module;
  }
  return null;
}
