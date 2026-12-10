/**
 * Central company-role enforcement (R01-02, R01-14).
 *
 * Mounted once in server/routes.ts on /api, BEFORE every route module, so
 * route files owned by other workstreams do not have to change. For each
 * request it:
 *
 *   1. resolves the permission from POLICY_RULES (method + path; first match
 *      wins). Unlisted company-scoped requests default to `reports.read` for
 *      GET/HEAD/OPTIONS and `documents.write` for mutations, so a viewer is
 *      read-only everywhere unless a rule says otherwise;
 *   2. resolves the company: `/companies/:companyId/...`, a tenant row id in
 *      the path (`/invoices/:id/...` → invoices.company_id, see RESOURCES),
 *      or a `companyId` in the body/query;
 *   3. authenticates with the same memoised check authMiddleware uses (a
 *      request with no or a bad credential passes through and the route's
 *      own authMiddleware answers 401);
 *   4. loads the caller's company_users role and answers 403
 *      PERMISSION_DENIED when the role lacks the permission. A non-member of a
 *      company it named (URL/body/query) gets 404 NOT_FOUND "Company not
 *      found", the same as a missing company; only a non-member with a firm
 *      link to it (staff of a firm that has it as a client) keeps 403
 *      COMPANY_ACCESS_DENIED. A non-member addressing another tenant's row
 *      id gets 404 NOT_FOUND, so row ids are no existence oracle.
 *
 * Platform admins and NR firm staff (users.firm_role) are not company
 * members in the RBAC sense; they pass through to the route's existing
 * firm-aware checks (hasCompanyAccess / requireNraAccess).
 *
 * Rollout: RBAC_ENFORCE=enforce (default; also "true"/"on"), "report" (log
 * what would be denied, deny nothing) or "off". See .env.example.
 *
 * Later workstreams: use `requirePermission(...)` on new routes for
 * belt-and-braces checks and `assertDifferentActor(maker, checker)` for
 * maker-checker approvals.
 */
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { and, eq, exists, isNull, notExists, or, sql } from "drizzle-orm";
import { db, pool, type AppDatabase } from "../db";
import {
  companies,
  companyUsers,
  firmClientLinks,
  firmCompanyGrants,
  firmMembers,
  firms,
  firmStaffAssignments,
} from "../../shared/schema";
import {
  acceptedCompanyInvite,
  historicDirectCompanyRole,
  recordedFirmOrigin,
  canAccessFirmClient,
  linkInForce,
  NR_FIRM_ID,
  resolveFirmContext,
  isFirmClient,
} from "../services/firm/scope";
import { storage } from "../storage";
import { createLogger } from "../config/logger";
import { DomainError } from "../errors";
import { RAW_WEBHOOK_PREFIXES } from "../http/body-limits";
import { authenticateRequest } from "./auth";
import {
  companyRoleForLink,
  FIRM_ROLE_COMPANY_ROLE,
  firmRoleSeesAllClients,
  isFirmRole,
  isNraFirmRole,
} from "../../shared/access";
import { zUuid } from "../../shared/validators/primitives";
import {
  normalizeCompanyRole,
  roleHasAnyPermission,
  type CompanyRole,
  type Permission,
} from "../../shared/permissions";

const log = createLogger("rbac-policy");

// ─── Mode ────────────────────────────────────────────────────────────────

export type RbacMode = "enforce" | "report" | "off";

export function rbacMode(raw: string | undefined = process.env.RBAC_ENFORCE): RbacMode {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "report" || v === "log" || v === "dry-run") return "report";
  if (v === "off" || v === "false" || v === "0" || v === "no") return "off";
  return "enforce";
}

// ─── Policy table ────────────────────────────────────────────────────────

type MethodSpec = "*" | "READ" | "MUT" | string; // "POST|PUT" etc.

export interface PolicyRule {
  methods: MethodSpec;
  /** Path under /api, "/"-separated; "*" = one segment, "**" = the rest. */
  pattern: string;
  /** Any one of these is sufficient. */
  permission: Permission | readonly Permission[];
}

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const r = (
  methods: MethodSpec,
  pattern: string,
  permission: Permission | readonly Permission[]
): PolicyRule => ({ methods, pattern, permission });

const PAYROLL_READ: readonly Permission[] = ["payroll.manage", "payroll.approve"];
const ACTIVITY_READ: readonly Permission[] = [
  "settings.company",
  "documents.approve",
  "ledger.post",
];

/**
 * Explicit entries. Order matters (first match wins), so specific actions sit
 * above the broad prefix they belong to.
 */
export const POLICY_RULES: readonly PolicyRule[] = [
  // Company record and settings
  r("PUT|PATCH", "companies/*", "settings.company"),
  r("DELETE", "companies/*", "company.delete"),
  r("MUT", "companies/*/preferences/**", "settings.company"),
  r("POST", "companies/*/seed-accounts", "settings.company"),
  r("DELETE", "companies/*/customer-contacts/clear-all", "settings.company"),
  r("MUT", "companies/*/reminder-settings/**", "settings.company"),
  r("MUT", "reminder-settings/**", "settings.company"),
  r("MUT", "companies/*/report-delivery/subscriptions/*/settings", "settings.company"),
  r("*", "companies/*/api-keys/**", "settings.company"),
  r("*", "api-keys/**", "settings.company"),
  r("MUT", "companies/*/webhooks/**", "settings.company"),
  r("MUT", "webhooks/*/**", "settings.company"),
  // T-356: delivery history carries full event payloads and the customer endpoint's response body.
  // T-360: READ (not GET) so HEAD is gated too; a GET spec leaves HEAD on the default reports.read.
  r("READ", "webhooks/*/deliveries", "settings.company"),
  // T-398: sync history carries connector error text and run details (company id in the query).
  r("READ", "integrations/sync-history", "settings.company"),
  // T-398: the per-return audit trail lists user ids and before/after details from audit_logs;
  // same audience as the activity feed (admins, approvers, ledger posters), not viewers.
  r("READ", "corporate-tax/returns/*/audit", ACTIVITY_READ),
  r("POST", "companies/*/bank-connections/*/import", "documents.write"),
  r("POST", "bank-connections/*/sync", "documents.write"),
  r("MUT", "companies/*/bank-connections/**", "settings.company"),
  r("MUT", "bank-connections/**", "settings.company"),
  r("MUT", "companies/*/bank-accounts/**", "settings.company"),
  r("MUT", "companies/*/invoice-templates/**", "settings.company"),
  r("MUT", "invoice-templates/**", "settings.company"),
  // WQ5: e-invoicing tax identity, partner choice and approver links (links carry an email and a
  // no-login URL, so even listing them is an admin action). The first-invoice prompt's "shown"
  // marker is written by whoever drafts the invoice.
  r("MUT", "companies/*/einvoicing/settings", "settings.company"),
  r("MUT", "companies/*/einvoicing/identity", "settings.company"),
  r("MUT", "companies/*/einvoicing/acube/**", "settings.company"),
  r("MUT", "companies/*/einvoicing/partner/**", "settings.company"),
  r("MUT", "companies/*/einvoicing/lifecycle/**", "settings.company"),
  r("MUT", "companies/*/einvoicing/exchange/**", "settings.company"),
  // T-398: the dead-letter list is the operator view whose requeue action needs settings.company.
  r("READ", "companies/*/einvoicing/exchange/events/**", "settings.company"),
  // Appointment flow uses the /einvoice/ prefix (without the extra 'i').
  r("MUT", "companies/*/einvoice/partner/**", "settings.company"),
  r("*", "companies/*/einvoicing/approver-links/**", "settings.company"),
  r("POST", "companies/*/einvoicing/tax-ready/shown", "documents.write"),
  // WQ7: automation switches, document numbering, approval rules and the setup wizard's
  // progress are company settings.
  r("MUT", "companies/*/automations/**", "settings.company"),
  // T-450: auto-chase config turns hourly dunning email on; templates set its wording. The
  // per-invoice do-not-chase toggle stays at the default documents.write.
  r("MUT", "chasing/config/*", "settings.company"),
  r("MUT", "chasing/templates/**", "settings.company"),
  // T-455: sending dunning email to customers (one invoice, or every overdue one) is the same
  // act as the invoice send-reminder route, which sits at documents.write; stated explicitly.
  r("POST", "chasing/send/*", "documents.write"),
  r("POST", "chasing/bulk-send/*", "documents.write"),
  // T-463: the per-invoice do-not-chase toggle (a PATCH on one invoice) is stated explicitly too.
  r("PATCH", "chasing/invoice/*/do-not-chase", "documents.write"),
  r("MUT", "companies/*/numbering/**", "settings.company"),
  r("MUT", "companies/*/approval-rules/**", "settings.company"),
  r("MUT", "companies/*/approval-settings", "settings.company"),
  r("MUT", "companies/*/onboarding/**", "settings.company"),

  // Activity History (J4): the feed merges audit rows (IP address, user agent, before/after
  // metadata), so it is not general reporting data. Same audience as the audit log's finance
  // readers: admins (settings.company), approvers/accountants (documents.approve) and anyone who
  // posts to the ledger. Viewers and employees are refused, matching the denied audit-log API.
  r("READ", "companies/*/activity-logs", ACTIVITY_READ),

  // STEP5: customer-portal invitations. Anyone who can create documents may invite a customer
  // (the same audience as the portal share link); viewers see the status read-only.
  r("MUT", "companies/*/customer-contacts/*/portal-invitations", "documents.write"),
  r("MUT", "companies/*/portal-invitations/**", "documents.write"),
  r("DELETE", "companies/*/portal-accounts/*", "documents.write"),

  // Team, billing, backups
  r("*", "companies/*/team/invitations/**", "team.manage"),
  r("MUT", "companies/*/team/**", "team.manage"),
  // B1: the client owner decides what a practice may do. The service still requires the owner role;
  // the rule keeps the route inside the company role policy and hides foreign companies (404).
  r("PATCH", "companies/*/firm-links/*", "team.manage"),
  r("*", "companies/*/firm-staff-requests/**", "team.manage"),
  r("DELETE", "companies/*/firm-staff/*", "team.manage"),
  // Also covers STEP4 PUT .../billing/chosen-plan and POST .../billing/activation-request.
  r("MUT", "companies/*/billing/**", "billing.manage"),
  // X6d: any member who can read reports may ask the firm for help (viewers included).
  r("POST", "companies/*/najma-handoff", "reports.read"),
  r("*", "companies/*/backups/**", "backups.manage"),
  r("*", "backups/**", "backups.manage"),
  // B3 migration factory: the customer owner approves a batch; staff who may post build it.
  r("POST", "companies/*/migrations/*/approve", "migration.approve"),
  r("MUT", "companies/*/migrations/**", "ledger.post"),
  r("MUT", "companies/*/migration-templates/**", "ledger.post"),

  // Period lock / unlock
  r("POST", "companies/*/month-end/lock-period", "period.lock"),
  r("POST", "period-lock/unlock", "period.unlock"),
  // T-488: the canonical unlock and the year-end close routes. Roles match the handlers (unlock and
  // reopen: owner/admin; close: owner/admin/accountant; close settings: owner/admin); the handlers
  // keep their own checks (reason, hard-close, firm staff) as defence in depth.
  r("POST", "companies/*/period-lock/unlock", "period.unlock"),
  r("POST", "companies/*/month-end/year-end-close", "period.lock"),
  r("POST", "companies/*/month-end/year-end-close/reopen", "period.unlock"),
  // T-612: approving or rejecting a reopen request unlocks (and may reopen the fiscal year).
  r("POST", "companies/*/month-end/reopen-requests/*/*", "period.unlock"),
  r("PUT", "companies/*/month-end/settings", "settings.company"),
  r("PUT", "companies/*/inventory/settings", "settings.company"),

  // Ledger posting and chart of accounts
  r("MUT", "companies/*/accounts/**", "ledger.post"),
  r("MUT", "accounts/**", "ledger.post"),
  r("MUT", "companies/*/journal/**", "ledger.post"),
  r("MUT", "journal/**", "ledger.post"),
  // T-110: templates post to the GL (run, and the scheduler for posted ones).
  r("MUT", "companies/*/journal-templates/**", "ledger.post"),
  r("MUT", "journal-templates/**", "ledger.post"),
  // T-295: a rule picks the GL account that auto-match posts to, so editing rules is a posting right.
  r("MUT", "companies/*/reconciliation-rules/**", "ledger.post"),
  r("MUT", "reconciliation-rules/**", "ledger.post"),
  // T-317: templates default to autoIssue and the scheduler issues them as the owner (posting
  // revenue and VAT, optionally emailing the customer), so every template mutation is a posting right.
  r("MUT", "companies/*/recurring-invoices/**", "ledger.post"),
  r("MUT", "recurring-invoices/**", "ledger.post"),
  // T-110: the receipt autopilot posts receipts; arming it and its thresholds is a company setting.
  r("POST", "ai/autopilot/process", "ledger.post"),
  r("PATCH", "ai/classifier-config", "settings.company"),
  r("POST", "invoices/*/post", "ledger.post"),
  r("PUT", "invoices/*/einvoice/buyer", "documents.write"),
  r("PUT", "invoices/*/einvoice/transaction", "documents.write"),
  // Sending an e-invoice through an ASP is an external tax transmission.
  r("POST", "invoices/*/einvoice/submit", "tax.submit"),
  r("POST", "invoices/*/einvoice/resubmit", "tax.submit"),
  r("POST", "invoices/*/einvoice/confirm-environment", "tax.submit"),
  // T-746: the operator's exits from needs_link (link the provider's document id, or release the
  // document for resending). Neither transmits, but both decide what the ASP is believed to hold.
  r("POST", "invoices/*/einvoice/link", "tax.submit"),
  r("POST", "invoices/*/einvoice/release", "tax.submit"),
  // T-111: cancelling withdraws a document at the ASP, the same external tax act as submitting.
  r("POST", "invoices/*/einvoice/cancel", "tax.submit"),
  // T-111: return adjustments feed the VAT 201 boxes.
  r("POST", "companies/*/vat/adjustments", "tax.submit"),
  r("DELETE", "companies/*/vat/adjustments/*", "tax.submit"),
  r("POST", "invoices/*/einvoice/refresh-status", "reports.read"),
  // Status / transition routes that write or reverse journal entries (J4): issuing ("sent"/"posted")
  // and voiding an invoice, issuing/voiding a credit note, debit/credit notes raised from an
  // invoice, recording a customer payment, applying/refunding customer credit and undoing an FX
  // revaluation all post to the GL, so they need the same permission as `invoices/*/post`.
  r("PATCH", "invoices/*/status", "ledger.post"),
  r("POST", "credit-notes/*/issue", "ledger.post"),
  r("POST", "credit-notes/*/void", "ledger.post"),
  r("POST", "companies/*/invoices/*/credit-note", "ledger.post"),
  r("POST", "companies/*/invoices/*/debit-note", "ledger.post"),
  r("POST", "companies/*/invoices/*/payments", "ledger.post"),
  // A3 (H1, M5): bad-debt write-off / reinstatement and the doubtful-debt allowance post to GL.
  r("POST", "companies/*/invoices/*/write-off", "ledger.post"),
  r("POST", "companies/*/invoices/*/write-off/reinstate", "ledger.post"),
  // WQ1: one receipt over several invoices and a cash sale post to the GL (payments, revenue).
  r("POST", "companies/*/receive-payments", "ledger.post"),
  r("POST", "companies/*/cash-sales", "ledger.post"),
  // WQ1: invoice attachments and emailing a quote are document work.
  r("MUT", "invoices/*/attachments/**", "documents.write"),
  r("POST", "quotes/*/send-email", "documents.write"),
  r("POST", "companies/*/receivables/allowance", "ledger.post"),
  r("POST", "companies/*/customer-credits/*/apply", "ledger.post"),
  r("POST", "companies/*/customer-credits/*/refund", "ledger.post"),
  // A4 (M1): a customer deposit posts Dr bank / Cr 2050 / Cr 2020 VAT on receipt.
  r("POST", "companies/*/customer-deposits", "ledger.post"),
  r("POST", "companies/*/debit-notes/*/apply", "ledger.post"),
  r("POST", "companies/*/debit-notes/*/void", "ledger.post"),
  r("POST", "companies/*/fx-revaluations/*/undo", "ledger.post"),
  r("POST", "receipts/*/post", "ledger.post"),
  // T-333: revising a posted receipt reverses and re-posts its journal; receiving against a PO posts
  // inventory / GRNI journals; a payment link names the deposit account the payment will post to;
  // manual company FX rates drive the rate every later posting resolves. None may fall to
  // documents.write (employee). `receipts/*/split` stays a document write.
  r("POST", "receipts/*/revise", "ledger.post"),
  r("POST", "purchase-orders/*/receive", "ledger.post"),
  r("POST", "companies/*/invoices/*/payment-links", "ledger.post"),
  // T-782: held-for-review gateway payments are money the gateway captured but the books do not
  // hold; listing and clearing them is for staff who can post (not viewer/employee).
  r("READ", "companies/*/payment-links/needs-review", "ledger.post"),
  r("POST", "companies/*/payment-links/needs-review/*/resolve", "ledger.post"),
  r("POST", "companies/*/payment-links/*/cancel", "ledger.post"),
  r("POST", "companies/*/exchange-rates", "ledger.post"),
  r("DELETE", "companies/*/exchange-rates/*", "ledger.post"),
  // T-333: the Google Sheets connector exports the whole GL and imports invoices and expenses (the
  // company id is in the body). Admin-level, like the other integrations.
  r("*", "integrations/google-sheets/**", "settings.company"),
  r("POST", "companies/*/bills/backfill-gl", "ledger.post"),
  r("POST", "companies/*/month-end/generate-closing-entries", "ledger.post"),
  r("POST", "companies/*/vat-workpapers/*/rows/*/post", "ledger.post"),
  r("POST", "companies/*/bank-statements/*/create-entry", "ledger.post"),
  r("POST", "companies/*/exchange-rates/revalue", "ledger.post"),
  r("POST", "companies/*/fixed-assets/run-depreciation", "ledger.post"),
  r("POST", "fixed-assets/*/depreciate", "ledger.post"),
  r("POST", "fixed-assets/*/dispose", "ledger.post"),
  // Manual stock movements post real inventory journals (T-289).
  r("POST", "products/*/movements", "ledger.post"),

  // Approvals
  r("POST", "bills/*/approve", "documents.approve"),
  r("POST", "purchase-orders/*/approve", "documents.approve"),
  r("POST", "expense-claims/*/approve", "documents.approve"),
  r("POST", "expense-claims/*/reject", "documents.approve"),
  r("POST", "expense-claims/*/reject-approved", "documents.approve"),
  r("POST", "budget-plans/*/approve", "documents.approve"),
  r("POST", "companies/*/receipts/*/review-decision", "documents.approve"),
  r("POST", "companies/*/ai-gl/queue/*/*", "documents.approve"),

  // WQ2: reading a supplier invoice spends AI credits and stores nothing; purchase files
  // (bill attachments, claim receipts) are document writes. Viewers are refused.
  r("POST", "companies/*/bills/capture", "documents.write"),
  r("POST", "bills/*/attachment", "documents.write"),
  r("POST", "companies/*/expense-claims/receipts", "documents.write"),

  // Payment release
  r("POST", "bills/*/payments", "payments.release"),
  // The void handler asks for payments.release too; without this the default documents.write
  // refused the approver, who can release a payment, before the handler ran.
  r("POST", "bills/*/payments/*/void", "payments.release"),
  r("POST", "expense-claims/*/mark-paid", "payments.release"),
  r("POST", "expense-claims/*/unpay", "payments.release"),

  // Payroll (salary data is not general reporting data)
  r("POST", "payroll-runs/*/approve", "payroll.approve"),
  // T-1067: the handlers gate reversing a run on payroll.approve (as does the UI), so the
  // central rule must match; under payroll.manage the approver role was refused here and the
  // accountant (manage, not approve) at the handler, leaving only owner and admin able to reverse.
  r("POST", "payroll-runs/*/unapprove", "payroll.approve"),
  r("POST", "payroll-runs/*/unpay", "payroll.approve"),
  r("MUT", "companies/*/payroll-runs/**", "payroll.manage"),
  r("MUT", "payroll-runs/**", "payroll.manage"),
  r("MUT", "payroll-items/**", "payroll.manage"),
  r("MUT", "companies/*/employees/**", "payroll.manage"),
  r("MUT", "employees/**", "payroll.manage"),
  // E2 (J3-r2): booking the opening gratuity provision posts Dr 3040 / Cr 2036.
  r("POST", "companies/*/payroll/opening-gratuity/book", "payroll.manage"),
  // T-485: reversing a final settlement reverses ledger journals and reactivates the employee.
  r("POST", "companies/*/payroll/settlements/*/reverse", "payroll.approve"),
  r("*", "companies/*/payroll/**", PAYROLL_READ),
  r("*", "companies/*/payroll-runs/**", PAYROLL_READ),
  r("*", "payroll-runs/**", PAYROLL_READ),
  r("*", "payroll-items/**", PAYROLL_READ),
  r("*", "companies/*/employees/**", PAYROLL_READ),
  r("*", "employees/**", PAYROLL_READ),

  // Tax filing
  r("POST", "corporate-tax/returns/*/unfile", "tax.submit"),
  // A4: year-end CT accrual and deferred-tax adjustments post to the GL; returns filed outside
  // Ticked set the losses brought forward.
  r("POST", "corporate-tax/returns/*/accrue", "ledger.post"),
  r("POST", "companies/*/corporate-tax/deferred-tax", "ledger.post"),
  r("POST", "companies/*/corporate-tax/deferred-tax/*/reverse", "ledger.post"),
  r("MUT", "companies/*/corporate-tax/external-returns", "tax.submit"),
  r("MUT", "companies/*/corporate-tax/external-returns/*", "tax.submit"),
  r("PATCH", "vat-returns/*", "tax.submit"),
  r("POST", "vat-returns/*/ready", "tax.submit"),
  r("POST", "vat-returns/*/amend", "tax.submit"),
  r("POST", "vat-returns/*/submit", "tax.submit"),
  // VAT paid to / refunded by the FTA for a submitted return (posts Dr 2020 / Cr 1050 / bank).
  r("POST", "vat-returns/*/settlement", "tax.submit"),
  r("POST", "vat-returns/*/settlement/reverse", "tax.submit"),
  r("PATCH", "vat/autopilot/periods/*/status", "tax.submit"),
  r("POST", "vat/autopilot/adjustments", "tax.submit"),
  // T-700: saving the calculated snapshot to vat_return_periods (GET is a read-only preview).
  r("POST", "vat/autopilot/calculate/*", "tax.submit"),
  // T-134: generating or regenerating a return is the checker side of the workpaper flow.
  r("POST", "companies/*/vat-workpapers/*/generate-return", "tax.submit"),
  r("POST", "companies/*/vat-returns/generate", "tax.submit"),
  // T-134: the archive records filed returns (FTA reference, payment status); keeping it is tax work.
  r("MUT", "companies/*/tax-returns-archive", "tax.submit"),
  r("MUT", "tax-returns-archive/*", "tax.submit"),

  // Read-only computations and exports sent as POST
  r("POST", "companies/*/receipts/export-excel", "reports.read"),
  r("POST", "companies/*/invoices/check-similar", "reports.read"),
  r("POST", "companies/*/receipts/check-similar", "reports.read"),
  r("POST", "export/excel", "reports.read"),
  r("POST", "ocr/export-excel", "reports.read"),
];

/**
 * Prefixes that are never company-role checked here: identity endpoints,
 * NR firm/admin surfaces (own gates), public portals, signed webhooks and
 * per-user preferences. `POST /api/companies` creates a company (no role yet).
 */
const SKIP_PREFIXES = [
  "auth",
  "firm",
  "admin",
  "internal",
  "nra",
  "portal",
  "portal-invitations",
  "client-portal",
  "team-invitations",
  "invitations",
  "notifications",
  "notification-preferences",
  "onboarding",
  "push",
  "feedback",
  "client-errors",
  "analytics/event",
  "waitlist",
  "referrals",
  "csrf-token",
  "version",
  "webhooks/email-intake",
  "webhooks/stripe",
  "public/enquiries",
  "public/practice-quotes",
  "csp-report",
];

/** B1 client-owner practice routes: a company the caller does not belong to is a 404. */
function isPracticeOwnerRoute(method: string, path: string): boolean {
  const segs = splitPath(path);
  return (
    matchSegments(["companies", "*", "firm-staff-requests", "**"], segs) ||
    (method === "DELETE" && matchSegments(["companies", "*", "firm-staff", "*"], segs)) ||
    (method === "PATCH" && matchSegments(["companies", "*", "firm-links", "*"], segs))
  );
}

function splitPath(path: string): string[] {
  // Express matches literal route segments case-insensitively.
  return path.split("?")[0].toLowerCase().split("/").filter(Boolean);
}

function matchSegments(pattern: string[], segs: string[]): boolean {
  let i = 0;
  for (const tok of pattern) {
    if (tok === "**") return true;
    if (i >= segs.length) return false;
    if (tok !== "*" && tok !== segs[i]) return false;
    i++;
  }
  return i === segs.length;
}

/**
 * Routes whose own guard (requireScopedCompanyPermission, team ownership) decides reach. The
 * central check skips these families for every bypass actor (platform admin, NR firm staff), so
 * each route's own guard must run before body validation (strictBody): an invalid body must not
 * answer differently for a company the caller cannot reach than for a missing one.
 */
const SCOPED_PERMISSION_FAMILIES: string[][] = [
  ["companies", "*", "team", "**"],
  ["companies", "*", "einvoicing", "**"],
  ["companies", "*", "einvoice", "**"],
  ["invoices", "*", "einvoice", "**"],
];

function isScopedPermissionFamily(path: string): boolean {
  const segs = splitPath(path);
  return SCOPED_PERMISSION_FAMILIES.some((p) => matchSegments(p, segs));
}

function methodMatches(spec: MethodSpec, method: string): boolean {
  if (spec === "*") return true;
  if (spec === "READ") return READ_METHODS.has(method);
  if (spec === "MUT") return !READ_METHODS.has(method);
  return spec.split("|").includes(method);
}

const COMPILED = POLICY_RULES.map((rule) => ({ ...rule, segs: rule.pattern.split("/") }));

export function isPolicyExempt(path: string): boolean {
  const p = splitPath(path).join("/");
  if (p === "companies" || p === "") return true;
  return SKIP_PREFIXES.some((s) => p === s || p.startsWith(`${s}/`));
}

/**
 * Permission(s) required for `method path` (path relative to /api, e.g.
 * "/companies/<id>/team/<memberId>"). Returns null for exempt paths.
 */
export function resolvePermission(method: string, path: string): readonly Permission[] | null {
  if (isPolicyExempt(path) || isSignedProviderCallback(method, path)) return null;
  const rule = findPolicyRule(method, path);
  if (rule) return typeof rule.permission === "string" ? [rule.permission] : rule.permission;
  return READ_METHODS.has(method.toUpperCase()) ? ["reports.read"] : ["documents.write"];
}

/**
 * The first POLICY_RULES entry that matches `method path` (path relative to /api), or null when
 * the request falls to the method default. Exposed for the RBAC fall-through ratchet test; it
 * does not apply the exempt-path or signed-callback checks (see resolvePermission).
 */
export function findPolicyRule(method: string, path: string): PolicyRule | null {
  const m = method.toUpperCase();
  const segs = splitPath(path);
  for (const rule of COMPILED) {
    if (methodMatches(rule.methods, m) && matchSegments(rule.segs, segs)) return rule;
  }
  return null;
}

// ─── Company resolution ──────────────────────────────────────────────────

function requireId(value: unknown, parameter: "companyId" | "id"): string {
  const parsed = zUuid.safeParse(value);
  if (!parsed.success) throw new DomainError("INVALID_ID", 400, { parameter });
  return parsed.data;
}

function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new DomainError("INVALID_ID", 400);
  }
}

/** First path segment → SQL resolving the owning company of row $1. */
const RESOURCES: Record<string, string> = {
  accounts: "SELECT company_id FROM accounts WHERE id = $1",
  invoices: "SELECT company_id FROM invoices WHERE id = $1",
  receipts: "SELECT company_id FROM receipts WHERE id = $1",
  journal: "SELECT company_id FROM journal_entries WHERE id = $1",
  "journal-templates": "SELECT company_id FROM journal_templates WHERE id = $1",
  products: "SELECT company_id FROM products WHERE id = $1",
  employees: "SELECT company_id FROM employees WHERE id = $1",
  "payroll-runs": "SELECT company_id FROM payroll_runs WHERE id = $1",
  "payroll-items":
    "SELECT r.company_id FROM payroll_items i JOIN payroll_runs r ON r.id = i.payroll_run_id WHERE i.id = $1",
  "expense-claims": "SELECT company_id FROM expense_claims WHERE id = $1",
  bills: "SELECT company_id FROM vendor_bills WHERE id = $1",
  "fixed-assets": "SELECT company_id FROM fixed_assets WHERE id = $1",
  "budget-plans": "SELECT company_id FROM budget_plans WHERE id = $1",
  "budget-lines":
    "SELECT p.company_id FROM budget_lines l JOIN budget_plans p ON p.id = l.budget_id WHERE l.id = $1",
  "anomaly-alerts": "SELECT company_id FROM anomaly_alerts WHERE id = $1",
  "bank-transactions": "SELECT company_id FROM bank_transactions WHERE id = $1",
  quotes: "SELECT company_id FROM quotes WHERE id = $1",
  // Credit notes live in `invoices` (invoice_type = 'credit_note'); the legacy credit_notes table
  // is no longer what /api/credit-notes/:id addresses.
  "credit-notes": "SELECT company_id FROM invoices WHERE id = $1",
  "purchase-orders": "SELECT company_id FROM purchase_orders WHERE id = $1",
  "cost-centers": "SELECT company_id FROM cost_centers WHERE id = $1",
  "reconciliation-rules": "SELECT company_id FROM reconciliation_rules WHERE id = $1",
  "invoice-templates": "SELECT company_id FROM invoice_templates WHERE id = $1",
  "bank-connections": "SELECT company_id FROM bank_connections WHERE id = $1",
  "api-keys": "SELECT company_id FROM api_keys WHERE id = $1",
  webhooks: "SELECT company_id FROM webhook_endpoints WHERE id = $1",
  "recurring-invoices": "SELECT company_id FROM recurring_invoices WHERE id = $1",
  "reminder-settings": "SELECT company_id FROM reminder_settings WHERE id = $1",
  backups: "SELECT company_id FROM backups WHERE id = $1",
  "vat-returns": "SELECT company_id FROM vat_returns WHERE id = $1",
  "compliance-tasks": "SELECT company_id FROM compliance_tasks WHERE id = $1",
  documents: "SELECT company_id FROM documents WHERE id = $1",
  "tax-returns-archive": "SELECT company_id FROM tax_return_archive WHERE id = $1",
};

/** Deeper resource shapes: [path prefix segments, SQL]. The id follows the prefix. */
const NESTED_RESOURCES: Array<[string[], string]> = [
  [["corporate-tax", "returns"], "SELECT company_id FROM corporate_tax_returns WHERE id = $1"],
  [["chasing", "send"], "SELECT company_id FROM invoices WHERE id = $1"],
  [["chasing", "invoice"], "SELECT company_id FROM invoices WHERE id = $1"],
  [["integrations", "ecommerce"], "SELECT company_id FROM ecommerce_integrations WHERE id = $1"],
  [["vat", "autopilot", "periods"], "SELECT company_id FROM vat_return_periods WHERE id = $1"],
];

/** Routes that carry the company id as a later path parameter. */
const COMPANY_PARAM_PREFIXES: string[][] = [
  ["chasing", "bulk-send"],
  ["chasing", "overdue"],
  ["chasing", "queue"],
  ["chasing", "history"],
  ["chasing", "effectiveness"],
  ["chasing", "config"],
  ["chasing", "templates"],
  ["reports"],
  ["vat", "autopilot", "calculate"],
];

async function lookupCompany(sqlText: string, id: string): Promise<string> {
  const result = await pool.query<{ company_id: string | null }>(sqlText, [id]);
  const companyId = result.rows[0]?.company_id;
  if (!companyId) throw new DomainError("NOT_FOUND", 404, undefined, "Not found");
  return companyId;
}

function startsWith(segs: string[], prefix: string[]): boolean {
  return prefix.every((p, i) => segs[i] === p);
}

/**
 * How the company was found: named by the caller (URL / body / query) or
 * looked up from a tenant row id in the path. A non-member is told "Not found"
 * (404) for a row id, and "Company not found" (404) for a named company; both
 * are the same answer as a missing one (no existence oracle). The only 403 for
 * a non-member is a named company that the caller's own firm has as a client
 * (denyNonMember). Routes that always answer 404 regardless of source are the
 * practice-owner and e-invoice partner writes (see companyRolePolicy).
 */
export type CompanySource = "named" | "row";

// Literal endpoints that share a prefix with parameterized company or row routes.
const NON_COMPANY_READS = new Set([
  "api-keys/scopes",
  "corporate-tax/returns/template",
  "reports/catalog",
  "webhooks/events",
]);

const REQUIRED_COMPANY_INPUT = new Map<string, "body" | "query">([
  ["GET integrations/ecommerce", "query"],
  ["POST integrations/ecommerce/connect", "body"],
  ["GET integrations/ecommerce/transactions", "query"],
  ["GET period-lock/list", "query"],
  ["POST period-lock/unlock", "body"],
  ["POST vat/autopilot/adjustments", "body"],
]);

const SIGNED_CALLBACK_PATHS = new Set([
  "webhooks/email-intake",
  "webhooks/email-events/resend",
  "webhooks/email-events/smtp-dsn",
  "webhooks/stripe",
]);

/** These POST requests authenticate at the provider boundary, outside company roles. */
export function isSignedProviderCallback(method: string, path: string): boolean {
  if (method.toUpperCase() !== "POST") return false;
  const segs = splitPath(path);
  return (
    SIGNED_CALLBACK_PATHS.has(segs.join("/")) ||
    (segs[0] === "webhooks" &&
      ((segs[1] === "einvoice" &&
        segs.length === 4 &&
        (segs[3] === "inbound" ||
          RAW_WEBHOOK_PREFIXES.includes(`/api/${segs.slice(0, 3).join("/")}`))) ||
        (segs[1] === "invoice-payments" && segs.length === 3)))
  );
}

function namedInput(bodyId: unknown, queryId: unknown): string | null {
  const body = bodyId === undefined ? null : requireId(bodyId, "companyId");
  const query = queryId === undefined ? null : requireId(queryId, "companyId");
  if (body && query && body !== query) {
    throw new DomainError("INVALID_ID", 400, { parameter: "companyId" }, "Conflicting company IDs");
  }
  return body ?? query;
}

/** Null means the request is not scoped to one company. Invalid or missing targets throw. */
export async function resolveRequestCompanyWithSource(
  req: Request,
  path: string
): Promise<{ companyId: string; source: CompanySource } | null> {
  const named = (value: string) => ({
    companyId: requireId(decodePathSegment(value), "companyId"),
    source: "named" as const,
  });
  const row = async (sqlText: string, value: string) => ({
    companyId: await lookupCompany(sqlText, requireId(decodePathSegment(value), "id")),
    source: "row" as const,
  });
  const segs = splitPath(path);
  const route = segs.join("/");
  const method = req.method?.toUpperCase() ?? "GET";
  if (
    isPolicyExempt(path) ||
    (READ_METHODS.has(method) && NON_COMPANY_READS.has(route)) ||
    isSignedProviderCallback(method, path)
  ) {
    return null;
  }

  if (segs[0] === "companies" && segs[1]) return named(segs[1]);
  for (const prefix of COMPANY_PARAM_PREFIXES) {
    if (startsWith(segs, prefix) && segs[prefix.length]) return named(segs[prefix.length]);
  }
  // A period's PATCH status route addresses a row. Its GET routes name the company first.
  if (
    startsWith(segs, ["vat", "autopilot", "periods"]) &&
    segs[3] &&
    !(method === "PATCH" && segs[4] === "status")
  ) {
    return named(segs[3]);
  }
  for (const [prefix, sqlText] of NESTED_RESOURCES) {
    if (!startsWith(segs, prefix) || !segs[prefix.length]) continue;
    if (
      (method === "POST" && route === "integrations/ecommerce/connect") ||
      (READ_METHODS.has(method) && route === "integrations/ecommerce/transactions")
    )
      continue;
    return row(sqlText, segs[prefix.length]);
  }
  if (segs[1] && Object.hasOwn(RESOURCES, segs[0])) return row(RESOURCES[segs[0]], segs[1]);

  const input = {
    body: (req.body as Record<string, unknown> | undefined)?.companyId,
    query: (req.query as Record<string, unknown> | undefined)?.companyId,
  };
  const requiredSource = REQUIRED_COMPANY_INPUT.get(
    `${method === "HEAD" ? "GET" : method} ${route}`
  );
  if (requiredSource && input[requiredSource] === undefined) {
    throw new DomainError("INVALID_ID", 400, { parameter: "companyId" }, "Company ID required");
  }
  const companyId = namedInput(input.body, input.query);
  return companyId ? { companyId, source: "named" } : null;
}

function isUnresolvedTarget(err: unknown): err is DomainError {
  return err instanceof DomainError && (err.code === "INVALID_ID" || err.code === "NOT_FOUND");
}

/** Context for downstream policy/observers, which cannot authorize or reject a resource lookup. */
export async function resolveRequestCompany(req: Request, path: string): Promise<string | null> {
  try {
    return (await resolveRequestCompanyWithSource(req, path))?.companyId ?? null;
  } catch (err) {
    if (isUnresolvedTarget(err)) return null;
    throw err;
  }
}

// ─── Membership ──────────────────────────────────────────────────────────

/** The caller's normalised role in a company, or null when not a member. */
export async function getCompanyRole(
  userId: string,
  companyId: string,
  tx?: Pick<AppDatabase, "select">
): Promise<CompanyRole | null> {
  const membership = await storage.getUserRole(companyId, userId, tx);
  return membership ? normalizeCompanyRole(membership.role) : null;
}

function bypassesCompanyRoles(user: Pick<Express.User, "isAdmin" | "firmRole">): boolean {
  return user.isAdmin === true || isNraFirmRole(user.firmRole);
}

/**
 * Does this user hold `permission` in the company right now? Admins and NR firm staff bypass
 * the role check as in the central policy, but only for a company they can reach
 * (`hasCompanyAccess`: membership or NR client assignment); everyone else needs a membership whose role carries it. For
 * code that acts for a user outside a request (receipt auto-post, the template scheduler).
 * Pass `user` when the request already has it; otherwise the row is loaded (a missing user fails).
 */
export async function userHoldsCompanyPermission(
  userId: string,
  companyId: string,
  permission: Permission,
  user?: Pick<Express.User, "isAdmin" | "firmRole">
): Promise<boolean> {
  const actor = user ?? (await storage.getUser(userId));
  if (!actor) return false;
  if (bypassesCompanyRoles(actor)) {
    // The bypass is for staff who can reach this company (NR client assignment); an unassigned
    // firm admin or a platform admin who is not a member must not keep posting here.
    return storage.hasCompanyAccess(userId, companyId, actor.firmRole ?? null);
  }
  const role = await getCompanyRole(userId, companyId);
  return !!role && roleHasAnyPermission(role, [permission]);
}

function deny(
  res: Response,
  code: "PERMISSION_DENIED" | "COMPANY_ACCESS_DENIED",
  details: Record<string, unknown>
): void {
  res.status(403).json({
    message:
      code === "PERMISSION_DENIED"
        ? "Your role in this company does not allow this action"
        : "Access denied to this company",
    code,
    details,
  });
}

/**
 * A caller with no membership in the named company. Tenancy: a company the caller has no link to
 * is a 404 "Company not found", exactly like a missing one (never a 403). An actor with a real
 * firm link to it (staff of the firm that has it as a client, e.g. external practice staff not
 * yet granted a company role) keeps the 403, as firm routes do (denyClientAccess).
 */
async function denyNonMember(
  res: Response,
  user: ScopedCompanyActor,
  companyId: string,
  details: Record<string, unknown>
): Promise<void> {
  if (!(await isFirmClientOf(user, companyId))) {
    throw new DomainError("NOT_FOUND", 404, undefined, "Company not found");
  }
  deny(res, "COMPANY_ACCESS_DENIED", details);
}

export { assertCompanyReachable } from "./company-reachable";

// ─── Central middleware ──────────────────────────────────────────────────

export async function companyRolePolicy(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const mode = rbacMode();
  try {
    if (mode === "off") return next();
    const permissions = resolvePermission(req.method, req.path);
    if (!permissions) return next();

    const auth = await authenticateRequest(req);
    if (res.writableEnded || res.destroyed) return;
    if (!auth || "code" in auth) return next(); // route's authMiddleware answers 401
    const user = auth.user;
    const resolved = await resolveRequestCompanyWithSource(req, req.path);
    if (res.writableEnded || res.destroyed) return;
    if (!resolved) return next();
    if (bypassesCompanyRoles(user)) {
      // Bypass actors skip the role check, not tenancy. A company they cannot reach (a missing
      // row or company, or another tenant's) answers the same 404 here, before body validators
      // (strictBody) or requireCustomer can tell an existing foreign row from a missing one.
      // Scoped-permission families (team, e-invoicing) answer through their own guards
      // (requireScopedCompanyPermission, assertCompanyReachable, team ownership), including the
      // deliberate platform-admin reach and the firm-linked 403s; leave them exactly as they are.
      if (isScopedPermissionFamily(req.path)) return next();
      if (!(await storage.hasCompanyAccess(user.id, resolved.companyId, user.firmRole))) {
        if (mode === "report") {
          log.warn(
            { requestId: req.id, method: req.method },
            "RBAC (report mode): bypass actor cannot reach this company"
          );
          return next();
        }
        throw new DomainError(
          "NOT_FOUND",
          404,
          undefined,
          resolved.source === "row" ? "Not found" : "Company not found"
        );
      }
      return next();
    }
    const { companyId } = resolved;

    // Defence in depth (STEP5): a portal customer never reaches company routes. The membership
    // lookup below already finds no role for them (storage.getUserRole ignores client_portal).
    if (user.userType === "client_portal") {
      log.info({ requestId: req.id, method: req.method }, "Portal user denied");
      res.status(403).json({
        message: "Customer portal accounts cannot use the company app",
        code: "PORTAL_USER_APP_DENIED",
      });
      return;
    }

    const role = await getCompanyRole(user.id, companyId);
    if (res.writableEnded || res.destroyed) return;
    const allowed = !!role && roleHasAnyPermission(role, permissions);
    if (allowed) {
      req.companyRole = role!;
      req.companyRoleCompanyId = companyId;
      return next();
    }
    const details = { permission: permissions[0], permissions, role, companyId };
    if (mode === "report") {
      log.warn(
        { requestId: req.id, method: req.method, permissions, role },
        "RBAC (report mode): request would be denied"
      );
      return next();
    }
    log.info({ requestId: req.id, method: req.method, permissions, role }, "RBAC denied");
    if (
      !role &&
      (resolved.source === "row" ||
        isPracticeOwnerRoute(req.method, req.path) ||
        (req.method === "POST" &&
          matchSegments(["companies", "*", "einvoice", "partner", "**"], splitPath(req.path))))
    ) {
      // Keep tenant-scoped resources and appointment writes behind the same 404 boundary.
      throw new DomainError("NOT_FOUND", 404, undefined, "Not found");
    }
    if (!role) await denyNonMember(res, user, companyId, details);
    else deny(res, "PERMISSION_DENIED", details);
  } catch (err) {
    if (res.writableEnded || res.destroyed) return;
    if (mode === "report" && isUnresolvedTarget(err)) {
      log.warn(
        { requestId: req.id, method: req.method, code: err.code },
        "RBAC (report mode): target could not be resolved"
      );
      return next();
    }
    next(err);
  }
}

/**
 * Route-level guard: `router.post(path, authMiddleware, requirePermission("payments.release"), h)`.
 * Reads the company from the URL (`:companyId`), else the body/query. Always
 * enforced (independent of RBAC_ENFORCE); admins and NR firm staff pass.
 */
export function requirePermission(...permissions: [Permission, ...Permission[]]): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    (async () => {
      if (!req.user) {
        res.status(401).json({ message: "Authentication required", code: "AUTH_REQUIRED" });
        return;
      }
      const pathCompanyId = req.params?.companyId;
      const companyId =
        pathCompanyId === undefined
          ? namedInput(
              (req.body as Record<string, unknown> | undefined)?.companyId,
              (req.query as Record<string, unknown> | undefined)?.companyId
            )
          : requireId(pathCompanyId, "companyId");
      if (!companyId) {
        res.status(400).json({ message: "Company ID required", code: "COMPANY_REQUIRED" });
        return;
      }
      if (bypassesCompanyRoles(req.user)) return next();
      const role = await getCompanyRole(req.user.id, companyId);
      if (!role) return denyNonMember(res, req.user, companyId, { companyId });
      if (!roleHasAnyPermission(role, permissions)) {
        return deny(res, "PERMISSION_DENIED", { permission: permissions[0], permissions, role });
      }
      req.companyRole = role;
      req.companyRoleCompanyId = companyId;
      next();
    })().catch(next);
  };
}

type ScopedCompanyActor = Pick<Express.User, "id" | "isAdmin" | "userType" | "firmRole">;

/** Binding a customer requires independent company authority. */
export async function assertDirectCompanyPermission(
  user: ScopedCompanyActor,
  companyId: string,
  permission: Permission
): Promise<void> {
  if (!zUuid.safeParse(companyId).success) throw new DomainError("INVALID_ID", 400);
  if (user.userType === "client_portal") throw new DomainError("PORTAL_USER_APP_DENIED", 403);
  const [membership] = await db
    .select({
      role: companyUsers.role,
      generated: exists(
        db
          .select({ id: firmCompanyGrants.id })
          .from(firmCompanyGrants)
          .where(
            and(
              eq(firmCompanyGrants.companyId, companyId),
              eq(firmCompanyGrants.userId, user.id),
              recordedFirmOrigin()
            )
          )
      ).mapWith(Boolean),
    })
    .from(companyUsers)
    .where(and(eq(companyUsers.companyId, companyId), eq(companyUsers.userId, user.id)));
  const rawRole = membership?.generated
    ? await historicDirectCompanyRole(companyId, user.id)
    : membership?.role;
  const role = rawRole ? normalizeCompanyRole(rawRole) : null;
  if (role && roleHasAnyPermission(role, [permission])) return;
  if (!membership && !(await storage.hasCompanyAccess(user.id, companyId, user.firmRole))) {
    throw new DomainError("NOT_FOUND", 404, undefined, "Company not found");
  }
  throw new DomainError("PERMISSION_DENIED", 403, { companyId, permission, role });
}

type ScopedPermissionFailure =
  | { code: "PORTAL_USER_APP_DENIED" }
  | { code: "COMPANY_ACCESS_DENIED" }
  | { code: "PERMISSION_DENIED"; role: CompanyRole };

/** Permission check for actions that also require an active firm or direct company scope. */
export async function scopedCompanyPermissionFailure(
  user: ScopedCompanyActor,
  companyId: string,
  permission: Permission,
  conn: Pick<AppDatabase, "select"> = db,
  lock?: "share"
): Promise<ScopedPermissionFailure | null> {
  if (user.userType === "client_portal") return { code: "PORTAL_USER_APP_DENIED" };
  const provenance = and(
    eq(firmCompanyGrants.userId, user.id),
    eq(firmCompanyGrants.companyId, companyId)
  );
  const grantQuery = conn
    .select({ firmId: firmCompanyGrants.firmId, generated: sql<boolean>`${recordedFirmOrigin()}` })
    .from(firmCompanyGrants)
    .where(provenance);
  const grants = await (lock ? grantQuery.for(lock) : grantQuery);
  const generated = grants.find((row) => row.generated);
  const historicRole = generated ? await historicDirectCompanyRole(companyId, user.id, conn) : null;
  const grant = generated && generated.firmId !== NR_FIRM_ID ? generated : undefined;
  const firmScoped = isNraFirmRole(user.firmRole);
  const nrRole = isFirmRole(user.firmRole) ? user.firmRole : undefined;
  if (nrRole && (firmScoped || generated?.firmId === NR_FIRM_ID)) {
    const firm = await resolveFirmContext(user, conn);
    if (firm && (await canAccessFirmClient(firm, companyId, conn, lock))) {
      if (firmScoped) return null;
      const role = FIRM_ROLE_COMPANY_ROLE[nrRole];
      if (!roleHasAnyPermission(role, [permission])) return { code: "PERMISSION_DENIED", role };
    } else if (generated && !historicRole) {
      return { code: "COMPANY_ACCESS_DENIED" };
    }
  } else if (!grants.length && user.isAdmin && !nrRole) {
    return null;
  } else if (generated && !grant && !historicRole) {
    return { code: "COMPANY_ACCESS_DENIED" };
  }

  // A legacy invitation may prove an independent role despite an unchanged old firm marker.
  if (historicRole) {
    const role = normalizeCompanyRole(historicRole);
    return roleHasAnyPermission(role, [permission]) ? null : { code: "PERMISSION_DENIED", role };
  }

  // Validate firm and link before locking company_users, following link revocation's lock order.
  const firmAuthority = grant
    ? conn
        .select({ role: firmMembers.role, accessLevel: firmClientLinks.accessLevel })
        .from(firms)
        .innerJoin(firmMembers, eq(firmMembers.firmId, firms.id))
        .innerJoin(
          firmClientLinks,
          and(
            eq(firmClientLinks.firmId, firms.id),
            eq(firmClientLinks.companyId, companyId),
            // B1: a link outside its active dates grants nothing, whatever company_users says.
            linkInForce()
          )
        )
        .where(
          and(
            eq(firms.id, grant.firmId),
            eq(firms.status, "active"),
            eq(firmMembers.userId, user.id)
          )
        )
        .limit(1)
    : null;
  const [authority] = firmAuthority ? await (lock ? firmAuthority.for(lock) : firmAuthority) : [];
  if (grant && !isFirmRole(authority?.role)) return { code: "COMPANY_ACCESS_DENIED" };

  // For legacy NR roles, a recorded direct grant or an accepted company invitation
  // establishes independent access. Unlinked customer accounts also have direct roles.
  const directScope =
    firmScoped && !grants.length
      ? or(
          acceptedCompanyInvite(companyId, user.id),
          exists(
            conn
              .select({ id: companies.id })
              .from(companies)
              .where(
                and(
                  eq(companies.id, companyId),
                  eq(companies.companyType, "customer"),
                  isNull(companies.deletedAt),
                  notExists(
                    conn
                      .select({ id: firmClientLinks.id })
                      .from(firmClientLinks)
                      .where(eq(firmClientLinks.companyId, companies.id))
                  )
                )
              )
          )
        )
      : undefined;
  const query = conn
    .select({ role: companyUsers.role })
    .from(companyUsers)
    .where(
      and(
        eq(companyUsers.companyId, companyId),
        eq(companyUsers.userId, user.id),
        directScope,
        // If a grant arrived after discovery, do not read its new membership as independent.
        generated
          ? undefined
          : notExists(
              conn
                .select({ id: firmCompanyGrants.id })
                .from(firmCompanyGrants)
                .where(and(provenance, recordedFirmOrigin()))
            )
      )
    )
    .limit(1);
  const [membership] = await (lock ? query.for(lock) : query);
  const role = membership ? normalizeCompanyRole(membership.role) : null;
  if (!role) return { code: "COMPANY_ACCESS_DENIED" };
  if (isFirmRole(authority?.role)) {
    if (!firmRoleSeesAllClients(authority.role)) {
      const assignment = conn
        .select({ userId: firmStaffAssignments.userId })
        .from(firmStaffAssignments)
        .where(
          and(
            eq(firmStaffAssignments.companyId, companyId),
            eq(firmStaffAssignments.userId, user.id)
          )
        )
        .limit(1);
      const [assigned] = await (lock ? assignment.for(lock) : assignment);
      if (!assigned) return { code: "COMPANY_ACCESS_DENIED" };
    }
    const currentRole = companyRoleForLink(authority.role, authority.accessLevel);
    if (!roleHasAnyPermission(currentRole, [permission])) {
      return { code: "PERMISSION_DENIED", role: currentRole };
    }
  }
  return roleHasAnyPermission(role, [permission]) ? null : { code: "PERMISSION_DENIED", role };
}

/**
 * True when the company is a client of any firm the user is an active member of (or of the NR
 * firm for NR firm roles and platform admins). A user can belong to several firms: only
 * `uniq_firm_members_firm_user` (firm_id, user_id) is unique, so every active membership is
 * checked, not just the oldest one that resolveFirmContext picks by default.
 */
async function isFirmClientOf(user: ScopedCompanyActor, companyId: string): Promise<boolean> {
  const firm = await resolveFirmContext(user);
  if (firm && (await isFirmClient(firm, companyId))) return true;
  if (firm && (firm.platformAdmin || isFirmRole(user.firmRole))) return false;
  const memberships = await db
    .select({ firmId: firmMembers.firmId })
    .from(firmMembers)
    .innerJoin(firms, eq(firms.id, firmMembers.firmId))
    .where(and(eq(firmMembers.userId, user.id), eq(firms.status, "active")));
  for (const { firmId } of memberships) {
    if (firm && firm.firmId === firmId) continue;
    const ctx = await resolveFirmContext(user, db, firmId);
    if (ctx && ctx.firmId === firmId && (await isFirmClient(ctx, companyId))) return true;
  }
  return false;
}

export async function assertScopedCompanyPermission(
  user: ScopedCompanyActor | undefined,
  companyId: string | undefined,
  permission: Permission
): Promise<void> {
  if (!user) throw new DomainError("AUTH_REQUIRED", 401);
  if (!companyId || !zUuid.safeParse(companyId).success)
    throw new DomainError("COMPANY_REQUIRED", 400);
  const failure = await scopedCompanyPermissionFailure(user, companyId, permission);
  if (!failure) return;
  // Tenancy: a company the caller cannot reach at all is a 404, same as a missing one (never a
  // 403). A caller who can reach it (a member, or firm staff on a linked client) but lacks the
  // scoped authority keeps the 403.
  if (failure.code === "COMPANY_ACCESS_DENIED") {
    // Same rule as denyClientAccess: firm staff on a client of their own firm get 403.
    // A member is decided without the firm lookup; only non-members need it.
    const reachable =
      (await storage.hasCompanyAccess(user.id, companyId, user.firmRole)) ||
      (await isFirmClientOf(user, companyId));
    if (!reachable) {
      throw new DomainError("NOT_FOUND", 404, undefined, "Company not found");
    }
  }
  const details = { companyId, permission, role: "role" in failure ? failure.role : null };
  throw new DomainError(failure.code, 403, details);
}

/** Always enforce the named company's permission, including assignment for legacy firm staff. */
export function requireScopedCompanyPermission(permission: Permission): RequestHandler {
  return (req, _res, next) => {
    void assertScopedCompanyPermission(req.user, req.params.companyId, permission).then(
      () => next(),
      next
    );
  };
}

/**
 * Maker-checker: the approver must not be the person who prepared the item.
 * `allowSingleOwner` lets a company with a single member approve its own
 * work (callers decide that with companyHasSingleMember). Throws
 * DomainError("SAME_ACTOR_APPROVAL", 403).
 */
export function assertDifferentActor(
  makerId: string | null | undefined,
  checkerId: string,
  opts: { allowSingleOwner?: boolean } = {}
): void {
  if (!makerId || makerId !== checkerId) return;
  if (opts.allowSingleOwner) return;
  throw new DomainError(
    "SAME_ACTOR_APPROVAL",
    403,
    { makerId, checkerId },
    "The person who prepared this item cannot also approve it"
  );
}

/** True when exactly one user belongs to the company (solo-owner businesses). */
export async function companyHasSingleMember(companyId: string): Promise<boolean> {
  const members = await storage.getCompanyUsersByCompanyId(companyId);
  return members.length === 1;
}
