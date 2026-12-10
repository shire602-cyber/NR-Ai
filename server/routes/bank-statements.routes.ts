import { assertUploadSize } from "../http/upload-errors";
import type { Express, Request, Response } from "express";
import { z } from "zod";
import { authMiddleware, requireCustomer } from "../middleware/auth";
import { asyncHandler } from "../middleware/errorHandler";
import { strictBody } from "../http/strict-body";
import { parsedBody } from "../http/parsed-body";
import {
  assertDifferentActor,
  companyHasSingleMember,
  requirePermission,
} from "../middleware/companyRolePolicy";
import { DomainError } from "../errors";
import { storage } from "../storage";
import { assertCompanyReachable } from "../middleware/company-reachable";
import { db } from "../db";
import { and, desc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import {
  FX_REVALUATION_REVERSAL_SOURCE,
  FX_REVALUATION_SOURCE,
  FX_REVALUATION_UNDO_SOURCE,
} from "../services/fx/revaluation";
import { getSuggestionsForTransaction } from "../services/auto-reconcile.service";
import { createLogger } from "../config/logger";
import { createAndEmitNotification } from "../services/socket.service";
import { notificationCopy } from "../../shared/server-copy";
import { bankStatementCopy, statementRecognized } from "../../shared/bank-statement-copy";
import {
  looksBinary,
  parseBankCsvText,
  toLegacyTransactions,
  type BankParseResult,
  type ParseOptions,
} from "../services/bank-statement-parser.service";
import {
  assertStatementDatesValid,
  importStatementRows,
  parseStatementCsv,
  statementImportChoice,
} from "../services/bank-import.service";
import {
  applyMatch,
  assertLinkableGlAccount,
  buildReconciliationStatement,
  confirmPendingEntry,
  createBankGlAccount,
  dbFils,
  editTransaction,
  getMatches,
  setExcluded,
  softDeleteTransaction,
  syncUnreconciledGlLink,
  undoImportBatch,
  unmatchTransaction,
  reconciliationSheets,
  renderReconciliationPdf,
  type MatchTarget,
} from "../services/bank-reconciliation.service";
import { sendTabular } from "../reporting/http";
import { fromFils, tryToFils } from "../../shared/money";
import {
  bankAccountCreateBody,
  bankAccountRelinkBody,
  bankAccountUpdateBody,
  bankCreateEntryBody,
  bankMatchBody,
  bankTransactionDeleteBody,
  bankTransactionEditBody,
  bankTransactionExcludeBody,
  reconciliationStatementBody,
  UAE_BANK_SUGGESTIONS,
  type BankAccountCreateBody,
  type BankAccountUpdateBody,
  type BankCreateEntryBody,
  type BankMatchBody,
  type ReconciliationStatementBody,
} from "../../shared/validators/banking";
import { zDate } from "../../shared/validators/primitives";
import {
  bankImportBatches,
  bankReconciliations,
  bankTransactions,
  type BankReconciliation,
} from "../../shared/schema";

const log = createLogger("bank-statements");

/**
 * T-511: another bank account on the same GL account holds a different currency. bankCurrencyOf
 * resolves one currency per GL account, so a shared GL account must agree.
 */
async function assertNoGlCurrencyClash(
  companyId: string,
  glAccountId: string,
  currency: string,
  excludeBankId: string | null
): Promise<void> {
  const clash = await db.execute(
    sql`SELECT 1 FROM bank_accounts
         WHERE company_id = ${companyId} AND gl_account_id = ${glAccountId}
           AND (${excludeBankId}::uuid IS NULL OR id <> ${excludeBankId}::uuid)
           AND UPPER(currency) <> UPPER(${currency}) LIMIT 1`
  );
  if (clash.rows.length) {
    throw new DomainError(
      "BANK_ACCOUNT_GL_CURRENCY_CONFLICT",
      409,
      { reason: "gl_account_shared" },
      "Another bank account on this ledger account holds a different currency"
    );
  }
}

/**
 * T-511: linking a bank account (create or relink) to a GL account must not mix currencies: the
 * GL account may not be shared with a different-currency bank account, and its posted lines must
 * all be in the account's currency (untagged lines count as the company base currency, except
 * FX revaluation entries: they post untagged base-only lines on foreign bank GLs by design).
 */
async function assertGlFitsCurrency(
  companyId: string,
  glAccountId: string,
  currency: string,
  excludeBankId: string | null
): Promise<void> {
  await assertNoGlCurrencyClash(companyId, glAccountId, currency, excludeBankId);
  const mixed = await db.execute(
    sql`SELECT 1 FROM journal_lines jl
          JOIN journal_entries je ON je.id = jl.entry_id
          JOIN companies c ON c.id = je.company_id
         WHERE je.company_id = ${companyId} AND jl.account_id = ${glAccountId}
           AND je.status = 'posted'
           AND je.source NOT IN (${FX_REVALUATION_SOURCE}, ${FX_REVALUATION_REVERSAL_SOURCE},
                                 ${FX_REVALUATION_UNDO_SOURCE})
           AND UPPER(COALESCE(NULLIF(TRIM(jl.foreign_currency), ''), c.base_currency))
               <> UPPER(${currency}) LIMIT 1`
  );
  if (mixed.rows.length) {
    throw new DomainError(
      "BANK_ACCOUNT_GL_CURRENCY_CONFLICT",
      409,
      { reason: "posted_journal_lines_other_currency" },
      "This ledger account already has postings in a different currency"
    );
  }
}

/**
 * T-511: a bank account's currency is fixed once it has history. Imported lines, matches and
 * foreign-currency payment posting (bankCurrencyOf) assume it never changes, so a different
 * currency is refused when the account has statement lines (including legacy lines that only
 * carry the cached GL id) or the GL account it will be linked to after this request (or the one
 * it is leaving) has a posted line. Another bank account on the target GL account must agree.
 * Callers run this before any write.
 *
 * Accepted for now (TOCTOU): the checks and the later update are not one transaction, so a line
 * imported or posted between them can slip through.
 */
async function assertCurrencyChangeAllowed(
  companyId: string,
  existing: { id: string; glAccountId: string | null },
  newCurrency: string,
  targetGlId: string | null
): Promise<void> {
  const locked = (reason: string) =>
    new DomainError(
      "BANK_ACCOUNT_CURRENCY_LOCKED",
      409,
      { reason },
      "The currency of a bank account cannot change once it has transactions or postings"
    );
  const hasLines = await db.execute(
    sql`SELECT 1 FROM bank_transactions
         WHERE company_id = ${companyId}
           AND (bank_statement_account_id = ${existing.id}
                OR (${existing.glAccountId}::uuid IS NOT NULL
                    AND bank_account_id = ${existing.glAccountId}::uuid
                    AND bank_statement_account_id IS NULL))
         LIMIT 1`
  );
  if (hasLines.rows.length) throw locked("bank_transactions");
  // "Any posted line" applies to the GL the account is leaving (its own history). A different
  // target GL is judged by assertGlFitsCurrency (lines in the new currency are fine there).
  if (existing.glAccountId) {
    const posted = await db.execute(
      sql`SELECT 1 FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
           WHERE je.company_id = ${companyId} AND jl.account_id = ${existing.glAccountId}
             AND je.status = 'posted' LIMIT 1`
    );
    if (posted.rows.length) throw locked("posted_journal_lines");
  }
  if (targetGlId) await assertNoGlCurrencyClash(companyId, targetGlId, newCurrency, existing.id);
}

// ─── Statement parsing schemas (R06-23, parser from W1-E) ────────────────────

const columnIndex = z.number().int().min(0).max(200).nullable().optional();

const statementSourceShape = {
  csvContent: z.string().optional(),
  fileBase64: z.string().optional(),
  fileName: z.string().max(255).optional(),
  expectedKind: z.literal("csv").optional(),
  delimiter: z.enum([",", ";", "\t", "|"]).optional(),
  decimalSeparator: z.enum([".", ","]).optional(),
  dateOrder: z.enum(["DMY", "MDY", "YMD"]).optional(),
  headerRow: z.number().int().min(1).max(10000).optional(),
  format: z
    .enum([
      "emiratesnbd",
      "adcb",
      "fab",
      "mashreq",
      "mashreqneo",
      "rakbank",
      "cbd",
      "wio",
      "generic",
    ])
    .optional(),
  mapping: z
    .object({
      date: columnIndex,
      description: columnIndex,
      reference: columnIndex,
      debit: columnIndex,
      credit: columnIndex,
      amount: columnIndex,
      direction: columnIndex,
      balance: columnIndex,
    })
    .strict()
    .optional(),
};

const hasStatementSource = (v: { csvContent?: string; fileBase64?: string }) =>
  Boolean(v.csvContent?.trim() || v.fileBase64?.trim());
const statementSourceMessage = {
  message: bankStatementCopy.en,
};

const bankStatementImportSchema = z
  .object({
    bankAccountId: z.string().guid("bankAccountId must be a valid UUID"),
    ...statementSourceShape,
    /** Import rows even when they match transactions already on the account. */
    allowDuplicates: z.boolean().optional(),
    /** Proceed although the preview flagged an ambiguity (assumed DD/MM, decimal point). */
    acknowledgeAmbiguity: z.boolean().optional(),
  })
  .refine(hasStatementSource, statementSourceMessage);

const bankStatementPreviewSchema = z
  .object({
    bankAccountId: z.string().guid().optional(),
    ...statementSourceShape,
  })
  .refine(hasStatementSource, statementSourceMessage);

/** O04: lightweight CSV preview without persisting.  Validated by strictBody. */
const bankCsvImportPreviewSchema = z.object({ csvContent: z.string().min(1) }).strict();

const unmatchBody = z.object({ reason: z.string().trim().max(500).optional() }).strict();
const emptyBody = z.object({}).strict();

/**
 * Synchronous CSV helper kept for existing callers/tests: parses CSV text and returns the
 * valid transactions plus row error messages.
 * S05: `skippedRows` counts rows ignored (blank, summary, zero-value) so callers can surface
 * the information to the user rather than silently dropping rows.
 */
export function parseBankCsv(csvContent: string) {
  const result = parseBankCsvText(csvContent);
  const legacy = toLegacyTransactions(result);
  return { ...legacy, skippedRows: result.ignored.length };
}

type StatementRequestBody = {
  csvContent?: string;
  fileBase64?: string;
  fileName?: string;
  delimiter?: string;
  decimalSeparator?: "." | ",";
  dateOrder?: "DMY" | "MDY" | "YMD";
  headerRow?: number;
  format?: ParseOptions["format"];
  mapping?: ParseOptions["mapping"];
};

function statementBytes(body: StatementRequestBody): Buffer {
  const bytes = body.fileBase64?.trim()
    ? Buffer.from(body.fileBase64, "base64")
    : Buffer.from(body.csvContent ?? "", "utf8");
  assertUploadSize(bytes.length);
  return bytes;
}

function statementOptions(body: StatementRequestBody): ParseOptions {
  const options: ParseOptions = {};
  if (body.delimiter) options.delimiter = body.delimiter;
  if (body.decimalSeparator) options.decimalSeparator = body.decimalSeparator;
  if (body.dateOrder) options.dateOrder = body.dateOrder;
  if (body.headerRow) options.headerRow = body.headerRow;
  if (body.format) options.format = body.format;
  if (body.mapping) options.mapping = body.mapping;
  return options;
}

function summarizeRowErrors(parsed: BankParseResult): string[] {
  return parsed.rows
    .filter((r) => r.errors.length > 0)
    .map((r) => `Row ${r.rowIndex}: ${r.errors.join("; ")}`);
}

function actor(req: Request): string {
  return (req as Request & { user: { id: string } }).user.id;
}

async function assertAccess(req: Request, companyId: string): Promise<void> {
  await assertCompanyReachable(req.user!, companyId);
}

async function ownedBankAccount(companyId: string, accountId: string) {
  const account = await storage.getBankAccountById(accountId, companyId);
  if (!account)
    throw new DomainError("BANK_ACCOUNT_NOT_FOUND", 404, undefined, "Bank account not found");
  return account;
}

function idempotencyKeyOf(req: Request, bodyKey?: string): string | undefined {
  const header = req.header("idempotency-key");
  const key = bodyKey ?? (typeof header === "string" ? header.trim() : undefined);
  if (key && !/^[A-Za-z0-9:_\-.]{8,120}$/.test(key))
    throw new DomainError("INVALID_IDEMPOTENCY_KEY", 400);
  return key || undefined;
}

/** Match request body -> match target. */
function targetFromBody(body: BankMatchBody): MatchTarget {
  if (body.allocations) {
    return {
      kind: "split",
      allocations: body.allocations.map((a) => ({ type: a.type, id: a.id, amountFils: a.amount })),
    };
  }
  const id = body.matchedId as string;
  switch (body.matchedType) {
    case "invoice":
      return { kind: "invoice", id, amountFils: body.amount, exchangeRate: body.exchangeRate };
    case "bill":
      return { kind: "bill", id, amountFils: body.amount, exchangeRate: body.exchangeRate };
    case "receipt":
      return { kind: "receipt", id };
    case "transfer":
      return {
        kind: "transfer",
        id,
        counterpartTransactionId: body.counterpartTransactionId,
        otherAmountFils: body.otherAmount,
      };
    default:
      return { kind: "journal", id };
  }
}

function statementQuery(req: Request): ReconciliationStatementBody {
  const q = req.query as Record<string, unknown>;
  const parsed = reconciliationStatementBody.safeParse({
    periodEnd: q.periodEnd,
    ...(q.periodStart ? { periodStart: q.periodStart } : {}),
    statementClosingBalance: q.statementClosingBalance,
  });
  if (!parsed.success)
    throw new DomainError(
      "VALIDATION_ERROR",
      400,
      parsed.error.flatten().fieldErrors,
      "periodEnd (YYYY-MM-DD) and statementClosingBalance are required"
    );
  return parsed.data;
}

/**
 * T-661: bank line lists are filtered, counted and paged in SQL (never all lines in Node).
 * Without `limit` a list returns every matching line from `offset` on (T-732: an `offset` alone is
 * applied, never ignored); with `limit` (clamped to 1..BANK_LINES_MAX_PAGE) and `offset` it pages.
 * The cap applies only to paged requests (the default stays "all rows" because older callers
 * still read the bare array; the bank page, dashboard strip and counterpart lookup now page or
 * use /report). The response is a bare array; `X-Total-Count` always carries the full filtered
 * count. Filters: bankAccountId, matchStatus, reconciled=true|false, from/to, search (text, or an
 * amount in major units matched exactly in fils), ids (comma list, max 100), and the transfer
 * counterpart pair direction=credit|debit + absAmount. Read-only: no reconciliation state is
 * touched here. A bad value is INVALID_LIST_QUERY (a neutral code, not the report-options copy).
 */
export const BANK_LINES_MAX_PAGE = 500;
const MATCH_STATUSES = new Set(["matched", "suggested", "unmatched"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function pageParams(req: Request): { limit: number | null; offset: number } {
  const int = (v: unknown) => (typeof v === "string" && /^\d+$/.test(v) ? Number(v) : null);
  const rawLimit = int(req.query.limit);
  const limit = rawLimit === null ? null : Math.min(Math.max(rawLimit, 1), BANK_LINES_MAX_PAGE);
  const offset = int(req.query.offset) ?? 0;
  if (!Number.isSafeInteger(offset) || offset > 2_147_483_647)
    throw new DomainError("INVALID_LIST_QUERY", 400, { field: "offset" }, "offset is out of range");
  return { limit, offset };
}

const MAX_IDS = 100;

function queryText(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

async function pagedBankLines(
  req: Request,
  res: Response,
  companyId: string,
  extra: SQL[]
): Promise<void> {
  const { limit, offset } = pageParams(req);
  const where: SQL[] = [
    eq(bankTransactions.companyId, companyId),
    isNull(bankTransactions.deletedAt),
    ...extra,
  ];
  const bankAccountId = queryText(req.query.bankAccountId);
  if (bankAccountId) {
    if (!UUID_RE.test(bankAccountId)) {
      res.setHeader("X-Total-Count", "0");
      res.json([]);
      return;
    }
    where.push(eq(bankTransactions.bankStatementAccountId, bankAccountId));
  }
  const status = queryText(req.query.matchStatus);
  if (status) {
    if (!MATCH_STATUSES.has(status))
      throw new DomainError(
        "INVALID_LIST_QUERY",
        400,
        { field: "matchStatus" },
        "matchStatus must be one of matched, suggested, unmatched"
      );
    where.push(eq(bankTransactions.matchStatus, status));
  }
  const reconciled = queryText(req.query.reconciled);
  if (reconciled) {
    if (reconciled !== "true" && reconciled !== "false")
      throw new DomainError(
        "INVALID_LIST_QUERY",
        400,
        { field: "reconciled" },
        "reconciled must be true or false"
      );
    where.push(eq(bankTransactions.isReconciled, reconciled === "true"));
  }
  const idsParam = queryText(req.query.ids);
  if (idsParam) {
    const ids = idsParam.split(",").map((s) => s.trim());
    if (ids.length > MAX_IDS)
      throw new DomainError(
        "INVALID_LIST_QUERY",
        400,
        { field: "ids" },
        `ids takes at most ${MAX_IDS} values`
      );
    // A value that is not a UUID can match nothing; the company filter hides other tenants' ids.
    const valid = ids.filter((id) => UUID_RE.test(id));
    if (valid.length === 0) {
      res.setHeader("X-Total-Count", "0");
      res.json([]);
      return;
    }
    where.push(inArray(bankTransactions.id, valid));
  }
  // Transfer counterparts: the opposite side, optionally the exact amount (major units).
  const direction = queryText(req.query.direction);
  if (direction) {
    if (direction !== "credit" && direction !== "debit")
      throw new DomainError(
        "INVALID_LIST_QUERY",
        400,
        { field: "direction" },
        "direction must be credit or debit"
      );
    where.push(
      direction === "credit"
        ? sql`${bankTransactions.amount} > 0`
        : sql`${bankTransactions.amount} < 0`
    );
  }
  const absAmount = queryText(req.query.absAmount);
  if (absAmount) {
    const absFils = tryToFils(absAmount);
    if (absFils === null)
      throw new DomainError(
        "INVALID_LIST_QUERY",
        400,
        { field: "absAmount" },
        "absAmount must be a decimal amount with at most 2 decimals"
      );
    where.push(sql`ROUND(ABS(${bankTransactions.amount}) * 100) = ${Math.abs(absFils)}`);
  }
  const from = queryText(req.query.from);
  const to = queryText(req.query.to);
  const fromIso = from ? zDate.safeParse(from) : null;
  const toIso = to ? zDate.safeParse(to) : null;
  if ((fromIso && !fromIso.success) || (toIso && !toIso.success))
    throw new DomainError("INVALID_REPORT_DATE", 400);
  if (fromIso?.success)
    where.push(sql`${bankTransactions.transactionDate}::date >= ${fromIso.data}::date`);
  if (toIso?.success)
    where.push(sql`${bankTransactions.transactionDate}::date <= ${toIso.data}::date`);
  const search = queryText(req.query.search);
  if (search) {
    const like = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    // T-732: a search that reads as an amount ("1,250.50", "42") also matches the line's amount,
    // exactly, in integer fils (no float math, no substring: 125.05 never matches 1250.50).
    const amountFils = tryToFils(search.replace(/,/g, ""));
    const amountMatch =
      amountFils === null
        ? sql``
        : sql` OR ROUND(ABS(${bankTransactions.amount}) * 100) = ${Math.abs(amountFils)}`;
    where.push(
      sql`(${bankTransactions.description} ILIKE ${like} OR COALESCE(${bankTransactions.reference}, '') ILIKE ${like}${amountMatch})`
    );
  }
  const cond = and(...where);
  const [rows, [{ total }]] = await Promise.all([
    (() => {
      const q = db
        .select()
        .from(bankTransactions)
        .where(cond)
        .orderBy(desc(bankTransactions.transactionDate), desc(bankTransactions.id));
      if (limit !== null) return q.limit(limit).offset(offset);
      return offset > 0 ? q.offset(offset) : q;
    })(),
    db
      .select({ total: sql<number>`count(*)::int` })
      .from(bankTransactions)
      .where(cond),
  ]);
  res.setHeader("X-Total-Count", String(total));
  res.json(rows);
}

export function registerBankStatementRoutes(app: Express) {
  // ─────────────────────────────────────────────────────────────
  // Bank account management (R06-01, R06-17)
  // ─────────────────────────────────────────────────────────────

  app.get(
    "/api/companies/:companyId/bank-accounts",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await assertAccess(req, companyId);
      const accounts = await storage.getBankAccountsByCompanyId(companyId);
      res.json(accounts);
    })
  );

  /** Bank names are free text; this list only feeds the form's suggestions. */
  app.get(
    "/api/companies/:companyId/bank-accounts/bank-name-suggestions",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      await assertAccess(req, req.params.companyId);
      res.json({ suggestions: UAE_BANK_SUGGESTIONS });
    })
  );

  /**
   * Create a managed bank account. Without glAccountId a dedicated GL account (asset, sub_type
   * bank, code 1021-1029) is created, so every line imported later can be reconciled (R06-01).
   */
  app.post(
    "/api/companies/:companyId/bank-accounts",
    authMiddleware,
    requireCustomer,
    strictBody(bankAccountCreateBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await assertAccess(req, companyId);
      const body = parsedBody<BankAccountCreateBody>(req);
      const currency = body.currency ?? "AED";
      let gl;
      if (body.glAccountId) {
        gl = await assertLinkableGlAccount(companyId, body.glAccountId);
        await assertGlFitsCurrency(companyId, gl.id, currency, null);
      } else {
        gl = await createBankGlAccount(companyId, { nameEn: body.nameEn, currency });
      }
      const account = await storage.createBankAccount({
        companyId,
        nameEn: body.nameEn,
        bankName: body.bankName,
        accountNumber: body.accountNumber || null,
        iban: body.iban || null,
        currency,
        glAccountId: gl.id,
        isActive: true,
        openingBalance:
          body.openingBalance !== undefined ? Number(fromFils(body.openingBalance)) : 0,
        openingBalanceDate: body.openingBalanceDate ?? null,
      });
      res
        .status(201)
        .json({ ...account, glAccount: { id: gl.id, code: gl.code, nameEn: gl.nameEn } });
    })
  );

  async function relink(req: Request, companyId: string, accountId: string, glAccountId: string) {
    const existing = await ownedBankAccount(companyId, accountId);
    const gl = await assertLinkableGlAccount(companyId, glAccountId);
    await assertGlFitsCurrency(companyId, gl.id, existing.currency, existing.id);
    const updated = await storage.updateBankAccount(existing.id, { glAccountId: gl.id });
    const relinked = await syncUnreconciledGlLink(companyId, existing.id, gl.id);
    const { recordAudit } = await import("../services/audit.service");
    await recordAudit({
      userId: actor(req),
      companyId,
      action: "bank.account_relink",
      entityType: "bank_account",
      entityId: existing.id,
      before: { glAccountId: existing.glAccountId },
      after: { glAccountId: gl.id, relinkedUnreconciled: relinked },
      req,
    });
    return { ...updated, relinkedTransactions: relinked };
  }

  app.patch(
    "/api/companies/:companyId/bank-accounts/:accountId",
    authMiddleware,
    requireCustomer,
    strictBody(bankAccountUpdateBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, accountId } = req.params;
      await assertAccess(req, companyId);
      const existing = await ownedBankAccount(companyId, accountId);
      const body = parsedBody<BankAccountUpdateBody>(req);
      // Every guard runs before any write, so a refusal (409, or a 422 from the GL link check)
      // leaves the currency untouched. The checks use the GL account the request will leave
      // the bank account linked to.
      const glChange = !!body.glAccountId && body.glAccountId !== existing.glAccountId;
      const currencyChange =
        body.currency !== undefined &&
        body.currency.toUpperCase() !== (existing.currency ?? "").toUpperCase();
      const effectiveCurrency = body.currency ?? existing.currency;
      if (glChange) await assertLinkableGlAccount(companyId, body.glAccountId!);
      if (currencyChange) {
        await assertCurrencyChangeAllowed(
          companyId,
          existing,
          body.currency!,
          glChange ? body.glAccountId! : existing.glAccountId
        );
      }
      if (glChange) {
        await assertGlFitsCurrency(companyId, body.glAccountId!, effectiveCurrency, existing.id);
      }
      const patch = {
        ...(body.nameEn !== undefined && { nameEn: body.nameEn }),
        ...(body.bankName !== undefined && { bankName: body.bankName }),
        ...(body.accountNumber !== undefined && { accountNumber: body.accountNumber || null }),
        ...(body.iban !== undefined && { iban: body.iban || null }),
        ...(body.currency !== undefined && { currency: body.currency }),
        ...(body.isActive !== undefined && { isActive: body.isActive }),
        ...(body.openingBalance !== undefined && {
          openingBalance: Number(fromFils(body.openingBalance)),
        }),
        ...(body.openingBalanceDate !== undefined && {
          openingBalanceDate: body.openingBalanceDate,
        }),
      };
      let updated = Object.keys(patch).length
        ? await storage.updateBankAccount(existing.id, patch)
        : existing;
      if (body.glAccountId && body.glAccountId !== existing.glAccountId) {
        updated = await relink(req, companyId, accountId, body.glAccountId);
      }
      res.json(updated);
    })
  );

  /** Relink to another GL account; unreconciled lines follow (R06-01, R06-22). */
  app.post(
    "/api/companies/:companyId/bank-accounts/:accountId/relink",
    authMiddleware,
    requireCustomer,
    requirePermission("settings.company"),
    strictBody(bankAccountRelinkBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, accountId } = req.params;
      await assertAccess(req, companyId);
      res.json(await relink(req, companyId, accountId, req.body.glAccountId));
    })
  );

  // ─────────────────────────────────────────────────────────────
  // Statement import (parser: services/bank-statement-parser.service.ts)
  // ─────────────────────────────────────────────────────────────

  app.post(
    "/api/companies/:companyId/bank-statements/preview",
    authMiddleware,
    requireCustomer,
    strictBody(bankStatementPreviewSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await assertAccess(req, companyId);

      let parsed: BankParseResult;
      try {
        parsed = parseStatementCsv(statementBytes(req.body), statementOptions(req.body));
      } catch (err) {
        if (err instanceof DomainError) throw err;
        log.warn({ err: (err as Error).message }, "Bank statement preview failed to parse");
        return res
          .status(400)
          .json({ message: "Could not read the statement file", code: "STATEMENT_UNREADABLE" });
      }

      const errorRows = parsed.rows.filter((r) => r.errors.length > 0);
      const validRows = parsed.rows.length - errorRows.length;
      res.json({
        kind: parsed.kind,
        detectedFormat: parsed.format,
        detectedFormatLabel: validRows > 0 ? statementRecognized.en : null,
        delimiter: parsed.delimiter,
        decimalSeparator: parsed.decimalSeparator,
        dateOrder: parsed.dateOrder,
        headerRow: parsed.headerRowIndex,
        headers: parsed.headers,
        mapping: parsed.mapping,
        fileFingerprint: parsed.fileFingerprint,
        accountHint: parsed.accountHint,
        currency: parsed.currency,
        totalRows: parsed.rows.length,
        validRows,
        errorRows: errorRows.length,
        ignoredRows: parsed.ignored.length,
        // T-1071: the lines the parser skipped, so the import screen can show them before confirm.
        ignoredList: parsed.ignored.slice(0, 50).map((r) => ({
          rowIndex: r.rowIndex,
          reason: r.reason,
          raw: r.raw.slice(0, 200),
        })),
        firstInvalidDateRow: parsed.rows.find((row) => row.date === null)?.rowIndex ?? null,
        sampleRows: parsed.rows.slice(0, 10).map((r) => ({
          rowIndex: r.rowIndex,
          date: r.date ? r.date.toISOString().slice(0, 10) : null,
          description: r.description,
          debit: r.debit,
          credit: r.credit,
          amount: r.amount,
          balance: r.balance,
          reference: r.reference,
          errors: r.errors,
          raw: r.raw,
        })),
        errors: errorRows
          .slice(0, 50)
          .map((r) => ({ rowIndex: r.rowIndex, errors: r.errors, raw: r.raw })),
        warnings: parsed.warnings,
        requiresChoice: parsed.warnings.some((w) => w.requiresChoice),
      });
    })
  );

  /**
   * O04: Parse a CSV and return a lightweight preview without writing to the DB.
   * Body: { csvContent: string }
   * Response: { transactionCount, skippedRows, format, preview: first 5 rows }
   */
  app.post(
    "/api/companies/:companyId/bank-statements/import-preview",
    authMiddleware,
    requireCustomer,
    strictBody(bankCsvImportPreviewSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await assertAccess(req, companyId);
      const { csvContent } = req.body as { csvContent: string };
      // csvContent is a JS string: PDF magic survives UTF-8, but PNG/JPEG magic bytes (0x89, 0xFF)
      // become code points, so also test the Latin-1 bytes when every character fits in one byte.
      const utf8 = Buffer.from(csvContent, "utf8");
      const singleByte = Array.from(csvContent).every((c) => c.charCodeAt(0) <= 0xff);
      if (looksBinary(utf8) || (singleByte && looksBinary(Buffer.from(csvContent, "latin1")))) {
        throw new DomainError(
          "STATEMENT_CSV_REQUIRED",
          400,
          undefined,
          "Choose a bank CSV export."
        );
      }
      const { transactions, format, errors, skippedRows } = parseBankCsv(csvContent);
      res.json({
        transactionCount: transactions.length,
        skippedRows,
        format,
        parseErrors: errors.length > 0 ? errors.slice(0, 5) : undefined,
        preview: transactions.slice(0, 5).map((t) => ({
          date: t.date instanceof Date ? t.date.toISOString().slice(0, 10) : String(t.date),
          description: t.description,
          debit: t.debit,
          credit: t.credit,
        })),
      });
    })
  );

  /**
   * Import a CSV statement into a managed bank account.
   * Every import is a batch (history + undo) with an opening-balance continuity check.
   */
  app.post(
    "/api/companies/:companyId/bank-statements/import",
    authMiddleware,
    requireCustomer,
    strictBody(bankStatementImportSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      const userId = actor(req);
      await assertAccess(req, companyId);
      const { bankAccountId, allowDuplicates, acknowledgeAmbiguity } = req.body;
      const bankAccount = await ownedBankAccount(companyId, bankAccountId);

      let parsedFile: BankParseResult;
      try {
        parsedFile = parseStatementCsv(statementBytes(req.body), statementOptions(req.body));
      } catch (err) {
        if (err instanceof DomainError) throw err;
        log.warn({ err: (err as Error).message }, "Bank statement import failed to parse");
        return res
          .status(400)
          .json({ message: "Could not read the statement file", code: "STATEMENT_UNREADABLE" });
      }
      assertStatementDatesValid(parsedFile);
      const format = parsedFile.format;
      const parseErrors = summarizeRowErrors(parsedFile);
      const validRows = parsedFile.rows.filter((r) => r.errors.length === 0 && r.date);

      if (validRows.length === 0) {
        return res.status(400).json({
          code: "NO_VALID_TRANSACTIONS",
          message: "No valid transactions found in the statement",
          parseErrors,
          warnings: parsedFile.warnings,
          detectedFormat: format,
        });
      }

      const choice = statementImportChoice(parsedFile, acknowledgeAmbiguity);
      if (choice) return res.status(409).json(choice);

      const result = await importStatementRows({
        companyId,
        bankAccountId: bankAccount.id,
        rows: parsedFile.rows,
        kind: parsedFile.kind,
        fileFingerprint: parsedFile.fileFingerprint,
        source: parsedFile.kind,
        fileName: req.body.fileName ?? null,
        format,
        actorId: userId,
        allowDuplicates: Boolean(allowDuplicates),
      });
      const created = result.imported;
      const duplicateSkips = result.plan.skipped.filter((s) => s.reason !== "invalid_row");
      const skippedDuplicates = duplicateSkips.length;

      createAndEmitNotification({
        userId,
        companyId,
        type: "bank_import",
        ...notificationCopy(
          "notification.bankStatementImported.title",
          // A re-import that adds nothing (or skips some rows) says so, instead of "0 imported".
          created.length === 0 && skippedDuplicates > 0
            ? "notification.bankStatementNothingNew.message"
            : skippedDuplicates > 0
              ? "notification.bankStatementImportedSkipped.message"
              : "notification.bankStatementImported.message",
          {
            count: created.length,
            skipped: skippedDuplicates,
            bank: bankAccount.bankName,
          }
        ),
        priority: "normal",
        relatedEntityType: "bank_statement",
        actionUrl: "/bank-reconciliation",
      }).catch(() => {});

      res.status(201).json({
        imported: created.length,
        batchId: result.batchId,
        continuityWarning: result.continuityWarning,
        skippedDuplicates,
        skipped: result.plan.skipped.slice(0, 200).map(({ rowIndex, reason, detail }) => ({
          rowIndex,
          reason,
          detail,
        })),
        fileAlreadyImported: result.plan.fileAlreadyImported,
        fileFingerprint: parsedFile.fileFingerprint,
        detectedFormat: format,
        dateOrder: parsedFile.dateOrder,
        decimalSeparator: parsedFile.decimalSeparator,
        warnings: parsedFile.warnings.length > 0 ? parsedFile.warnings : undefined,
        parseErrors: parseErrors.length > 0 ? parseErrors : undefined,
        message:
          skippedDuplicates > 0
            ? `Imported ${created.length} new transaction(s); skipped ${skippedDuplicates} duplicate(s).`
            : `Imported ${created.length} transaction(s).`,
      });
    })
  );

  /** Import history per file (R06-22). */
  app.get(
    "/api/companies/:companyId/bank-statements/imports",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await assertAccess(req, companyId);
      const bankAccountId =
        typeof req.query.bankAccountId === "string" ? req.query.bankAccountId : null;
      const rows = await db
        .select()
        .from(bankImportBatches)
        .where(
          bankAccountId && /^[0-9a-f-]{36}$/i.test(bankAccountId)
            ? and(
                eq(bankImportBatches.companyId, companyId),
                eq(bankImportBatches.bankAccountId, bankAccountId)
              )
            : eq(bankImportBatches.companyId, companyId)
        )
        .orderBy(desc(bankImportBatches.createdAt))
        .limit(200);
      res.json(rows);
    })
  );

  /** Undo an import: removes its unreconciled rows (reconciled rows stay). */
  app.post(
    "/api/companies/:companyId/bank-statements/imports/:batchId/undo",
    authMiddleware,
    requireCustomer,
    strictBody(emptyBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, batchId } = req.params;
      await assertAccess(req, companyId);
      res.json(await undoImportBatch({ companyId, batchId, actorId: actor(req), req }));
    })
  );

  // ─────────────────────────────────────────────────────────────
  // Reconciliation
  // ─────────────────────────────────────────────────────────────

  app.get(
    "/api/companies/:companyId/bank-statements/unreconciled",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await assertAccess(req, companyId);
      await pagedBankLines(req, res, companyId, [
        eq(bankTransactions.isReconciled, false),
        isNull(bankTransactions.excludedAt),
      ]);
    })
  );

  /**
   * Match a bank line (R06-03, R06-05, R06-13, R06-21): invoice, bill, cash-side journal, receipt,
   * transfer, or a split across invoices / bills. Repeating the same match is a no-op.
   */
  app.post(
    "/api/companies/:companyId/bank-statements/:tid/match",
    authMiddleware,
    requireCustomer,
    requirePermission("ledger.post"),
    strictBody(bankMatchBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, tid } = req.params;
      await assertAccess(req, companyId);
      const body = parsedBody<BankMatchBody>(req);
      const result = await applyMatch({
        companyId,
        transactionId: tid,
        actorId: actor(req),
        target: targetFromBody(body),
        idempotencyKey: idempotencyKeyOf(req, body.idempotencyKey),
        req,
      });
      res.status(result.status === "replayed" ? 200 : 201).json({
        ...result.transaction,
        status: result.status,
        replayed: result.status === "replayed",
        matches: result.matches,
        journalEntryIds: result.journalEntryIds,
      });
    })
  );

  /**
   * Create a journal entry from a bank line through the ledger kernel: contra account, optional
   * 5% VAT split, bank fee and FX difference lines; postingMode draft creates an entry for review.
   */
  app.post(
    "/api/companies/:companyId/bank-statements/:tid/create-entry",
    authMiddleware,
    requireCustomer,
    requirePermission("ledger.post"),
    strictBody(bankCreateEntryBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, tid } = req.params;
      await assertAccess(req, companyId);
      const body = parsedBody<BankCreateEntryBody>(req);
      const result = await applyMatch({
        companyId,
        transactionId: tid,
        actorId: actor(req),
        idempotencyKey: idempotencyKeyOf(req, body.idempotencyKey),
        req,
        target: {
          kind: "entry",
          accountId: body.accountId,
          memo: body.memo ?? null,
          vatTreatment: body.vatTreatment,
          vatAmountFils: body.vatAmount,
          bankFeeFils: body.bankFee,
          bankFeeAccountId: body.bankFeeAccountId,
          contraAmountFils: body.contraAmount,
          costCenterId: body.costCenterId ?? null,
          postingMode: body.postingMode,
        },
      });
      const entryId = result.journalEntryIds[0] ?? null;
      const journalEntry = entryId ? await storage.getJournalEntry(entryId, companyId) : null;
      res.status(result.status === "replayed" ? 200 : 201).json({
        status: result.status,
        replayed: result.status === "replayed",
        journalEntry,
        bankTransaction: result.transaction,
        matches: result.matches,
      });
    })
  );

  /** Post the draft entry a review rule or create-entry draft left on the line. */
  app.post(
    "/api/companies/:companyId/bank-statements/:tid/confirm-entry",
    authMiddleware,
    requireCustomer,
    requirePermission("ledger.post"),
    strictBody(emptyBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, tid } = req.params;
      await assertAccess(req, companyId);
      const result = await confirmPendingEntry({
        companyId,
        transactionId: tid,
        actorId: actor(req),
        req,
      });
      res.json({
        ...result.transaction,
        matches: result.matches,
        journalEntryIds: result.journalEntryIds,
      });
    })
  );

  /**
   * Unmatch (R06-02): reverse what the match created (entries via reverseBySource, invoice / bill
   * payments) and put the line back on the worklist.
   */
  app.delete(
    "/api/companies/:companyId/bank-statements/:tid/match",
    authMiddleware,
    requireCustomer,
    requirePermission("ledger.post"),
    strictBody(unmatchBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, tid } = req.params;
      await assertAccess(req, companyId);
      const result = await unmatchTransaction({
        companyId,
        transactionId: tid,
        actorId: actor(req),
        reason: req.body?.reason,
        req,
      });
      res.json({
        ...result.transaction,
        reversedEntryIds: result.reversedEntryIds,
        reversedPayments: result.reversedPayments,
        unmatchedTransactionIds: result.unmatchedTransactionIds,
      });
    })
  );

  app.get(
    "/api/companies/:companyId/bank-statements/:tid/matches",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, tid } = req.params;
      await assertAccess(req, companyId);
      const txn = await storage.getBankTransactionById(tid, companyId);
      if (!txn) throw new DomainError("BANK_TRANSACTION_NOT_FOUND", 404);
      res.json(await getMatches(companyId, tid, ["pending", "active", "reversed"]));
    })
  );

  /** All lines (optionally one bank account; excluded rows with includeExcluded=true). */
  app.get(
    "/api/companies/:companyId/bank-statements/transactions",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await assertAccess(req, companyId);
      await pagedBankLines(
        req,
        res,
        companyId,
        req.query.includeExcluded === "true" ? [] : [isNull(bankTransactions.excludedAt)]
      );
    })
  );

  /**
   * T-776: per-period bank reconciliation aggregate for the Reports comparison. One SQL query with
   * conditional aggregates for the current and previous range (counts and absolute values in major
   * units, summed as integer fils); the page no longer loads every bank line.
   */
  app.get(
    "/api/companies/:companyId/bank-statements/comparison-aggregate",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await assertAccess(req, companyId);
      const parse = (key: string) => {
        const raw = queryText(req.query[key]);
        const parsed = raw ? zDate.safeParse(raw) : null;
        if (!parsed || !parsed.success)
          throw new DomainError("INVALID_REPORT_DATE", 400, { field: key });
        return parsed.data;
      };
      const ranges = {
        current: { from: parse("currentFrom"), to: parse("currentTo") },
        previous: { from: parse("previousFrom"), to: parse("previousTo") },
      };
      const fils = sql`ROUND(ABS(${bankTransactions.amount}) * 100)`;
      const date = sql`${bankTransactions.transactionDate}::date`;
      const isRec = sql`${bankTransactions.isReconciled}`;
      const isSug = sql`(NOT ${bankTransactions.isReconciled} AND ${bankTransactions.matchStatus} = 'suggested')`;
      const periodCols = (name: "current" | "previous") => {
        const r = ranges[name];
        const inRange = sql`(${date} >= ${r.from}::date AND ${date} <= ${r.to}::date)`;
        return {
          total: sql<number>`(count(*) FILTER (WHERE ${inRange}))::int`,
          recCount: sql<number>`(count(*) FILTER (WHERE ${inRange} AND ${isRec}))::int`,
          recFils: sql<string>`COALESCE(SUM(${fils}) FILTER (WHERE ${inRange} AND ${isRec}), 0)::text`,
          unrecCount: sql<number>`(count(*) FILTER (WHERE ${inRange} AND NOT ${isRec}))::int`,
          unrecFils: sql<string>`COALESCE(SUM(${fils}) FILTER (WHERE ${inRange} AND NOT ${isRec}), 0)::text`,
          sugCount: sql<number>`(count(*) FILTER (WHERE ${inRange} AND ${isSug}))::int`,
          sugFils: sql<string>`COALESCE(SUM(${fils}) FILTER (WHERE ${inRange} AND ${isSug}), 0)::text`,
        };
      };
      const cur = periodCols("current");
      const prev = periodCols("previous");
      const [agg] = await db
        .select({
          cTotal: cur.total,
          cRecCount: cur.recCount,
          cRecFils: cur.recFils,
          cUnrecCount: cur.unrecCount,
          cUnrecFils: cur.unrecFils,
          cSugCount: cur.sugCount,
          cSugFils: cur.sugFils,
          pTotal: prev.total,
          pRecCount: prev.recCount,
          pRecFils: prev.recFils,
          pUnrecCount: prev.unrecCount,
          pUnrecFils: prev.unrecFils,
          pSugCount: prev.sugCount,
          pSugFils: prev.sugFils,
        })
        .from(bankTransactions)
        .where(
          and(
            eq(bankTransactions.companyId, companyId),
            isNull(bankTransactions.deletedAt),
            isNull(bankTransactions.excludedAt)
          )
        );
      const major = (f: string) => Number(fromFils(Number(f)));
      res.json({
        current: {
          total: agg.cTotal,
          reconciledCount: agg.cRecCount,
          reconciledValue: major(agg.cRecFils),
          unreconciledCount: agg.cUnrecCount,
          unreconciledValue: major(agg.cUnrecFils),
          suggestedCount: agg.cSugCount,
          suggestedValue: major(agg.cSugFils),
        },
        previous: {
          total: agg.pTotal,
          reconciledCount: agg.pRecCount,
          reconciledValue: major(agg.pRecFils),
          unreconciledCount: agg.pUnrecCount,
          unreconciledValue: major(agg.pUnrecFils),
          suggestedCount: agg.pSugCount,
          suggestedValue: major(agg.pSugFils),
        },
      });
    })
  );

  app.get(
    "/api/companies/:companyId/bank-statements/:tid/suggestions",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, tid } = req.params;
      await assertAccess(req, companyId);
      const txn = await storage.getBankTransactionById(tid, companyId);
      if (!txn || txn.deletedAt) throw new DomainError("BANK_TRANSACTION_NOT_FOUND", 404);
      res.json(await getSuggestionsForTransaction(companyId, tid, 5));
    })
  );

  // ─── Edit / exclude / restore / delete (R06-22) ───────────────

  app.patch(
    "/api/companies/:companyId/bank-statements/:tid",
    authMiddleware,
    requireCustomer,
    strictBody(bankTransactionEditBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, tid } = req.params;
      await assertAccess(req, companyId);
      res.json(
        await editTransaction({
          companyId,
          transactionId: tid,
          actorId: actor(req),
          patch: req.body,
          req,
        })
      );
    })
  );

  app.post(
    "/api/companies/:companyId/bank-statements/:tid/exclude",
    authMiddleware,
    requireCustomer,
    strictBody(bankTransactionExcludeBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, tid } = req.params;
      await assertAccess(req, companyId);
      res.json(
        await setExcluded({
          companyId,
          transactionId: tid,
          actorId: actor(req),
          exclude: true,
          reason: req.body.reason,
          req,
        })
      );
    })
  );

  app.post(
    "/api/companies/:companyId/bank-statements/:tid/restore",
    authMiddleware,
    requireCustomer,
    strictBody(emptyBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, tid } = req.params;
      await assertAccess(req, companyId);
      res.json(
        await setExcluded({
          companyId,
          transactionId: tid,
          actorId: actor(req),
          exclude: false,
          req,
        })
      );
    })
  );

  app.delete(
    "/api/companies/:companyId/bank-statements/:tid",
    authMiddleware,
    requireCustomer,
    strictBody(bankTransactionDeleteBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, tid } = req.params;
      await assertAccess(req, companyId);
      const row = await softDeleteTransaction({
        companyId,
        transactionId: tid,
        actorId: actor(req),
        reason: req.body.reason,
        req,
      });
      res.json({ id: row.id, deletedAt: row.deletedAt });
    })
  );

  /**
   * Summary counts (R06-18): excluded / deleted rows are not part of the worklist; reconciled =
   * matched (one invariant, enforced by the database).
   */
  app.get(
    "/api/companies/:companyId/bank-statements/report",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await assertAccess(req, companyId);
      const { from, to, bankAccountId } = req.query;
      const fromIso = typeof from === "string" ? zDate.safeParse(from) : null;
      const toIso = typeof to === "string" ? zDate.safeParse(to) : null;
      if ((fromIso && !fromIso.success) || (toIso && !toIso.success))
        throw new DomainError("INVALID_REPORT_DATE", 400);
      const where: SQL[] = [
        eq(bankTransactions.companyId, companyId),
        isNull(bankTransactions.deletedAt),
        isNull(bankTransactions.excludedAt),
      ];
      if (bankAccountId && typeof bankAccountId === "string")
        where.push(
          UUID_RE.test(bankAccountId)
            ? eq(bankTransactions.bankStatementAccountId, bankAccountId)
            : sql`false` // not a bank account id: an empty report, never a 22P02 500
        );
      if (fromIso?.success)
        where.push(sql`${bankTransactions.transactionDate}::date >= ${fromIso.data}::date`);
      if (toIso?.success)
        where.push(sql`${bankTransactions.transactionDate}::date <= ${toIso.data}::date`);
      // One aggregate query; amounts are summed as integer fils (numeric(15,2) * 100, half up).
      const fils = sql`ROUND(ABS(${bankTransactions.amount}) * 100)`;
      const isRec = sql`(${bankTransactions.isReconciled} AND ${bankTransactions.matchStatus} = 'matched')`;
      const isUnrec = sql`NOT ${bankTransactions.isReconciled}`;
      const [agg] = await db
        .select({
          total: sql<number>`count(*)::int`,
          reconciled: sql<number>`(count(*) FILTER (WHERE ${isRec}))::int`,
          unreconciled: sql<number>`(count(*) FILTER (WHERE ${isUnrec}))::int`,
          suggested: sql<number>`(count(*) FILTER (WHERE ${isUnrec} AND ${bankTransactions.matchStatus} = 'suggested'))::int`,
          credits: sql<string>`COALESCE(SUM(${fils}) FILTER (WHERE ${bankTransactions.amount} > 0), 0)::text`,
          debits: sql<string>`COALESCE(SUM(${fils}) FILTER (WHERE ${bankTransactions.amount} < 0), 0)::text`,
          recCredits: sql<string>`COALESCE(SUM(${fils}) FILTER (WHERE ${isRec} AND ${bankTransactions.amount} > 0), 0)::text`,
          recDebits: sql<string>`COALESCE(SUM(${fils}) FILTER (WHERE ${isRec} AND ${bankTransactions.amount} < 0), 0)::text`,
        })
        .from(bankTransactions)
        .where(and(...where));
      const totalCredits = Number(agg.credits);
      const totalDebits = Number(agg.debits);
      const reconciledCredits = Number(agg.recCredits);
      const reconciledDebits = Number(agg.recDebits);
      const counts = {
        total: agg.total,
        reconciled: agg.reconciled,
        unreconciled: agg.unreconciled,
        suggested: agg.suggested,
      };
      const n = (f: number) => Number(fromFils(f));

      res.json({
        period: { from: from || null, to: to || null },
        summary: {
          totalTransactions: counts.total,
          reconciledCount: counts.reconciled,
          unreconciledCount: counts.unreconciled,
          suggestedCount: counts.suggested,
          reconciledPct:
            counts.total > 0 ? Math.round((counts.reconciled / counts.total) * 100) : 0,
        },
        amounts: {
          totalCredits: n(totalCredits),
          totalDebits: n(totalDebits),
          netAmount: n(totalCredits - totalDebits),
          reconciledCredits: n(reconciledCredits),
          reconciledDebits: n(reconciledDebits),
          unreconciledCredits: n(totalCredits - reconciledCredits),
          unreconciledDebits: n(totalDebits - reconciledDebits),
        },
      });
    })
  );

  // ─────────────────────────────────────────────────────────────
  // Reconciliation statement + sign-off (R06-20)
  // ─────────────────────────────────────────────────────────────

  app.get(
    "/api/companies/:companyId/bank-accounts/:accountId/reconciliation-statement",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, accountId } = req.params;
      await assertAccess(req, companyId);
      const q = statementQuery(req);
      res.json(
        await buildReconciliationStatement({
          companyId,
          bankAccountId: accountId,
          periodEnd: q.periodEnd,
          periodStart: q.periodStart ?? null,
          statementClosingBalanceFils: q.statementClosingBalance,
        })
      );
    })
  );

  app.get(
    "/api/companies/:companyId/bank-accounts/:accountId/reconciliations",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, accountId } = req.params;
      await assertAccess(req, companyId);
      await ownedBankAccount(companyId, accountId);
      const rows = await db
        .select()
        .from(bankReconciliations)
        .where(
          and(
            eq(bankReconciliations.companyId, companyId),
            eq(bankReconciliations.bankAccountId, accountId)
          )
        )
        .orderBy(desc(bankReconciliations.periodEnd));
      res.json(rows.map((r: BankReconciliation) => ({ ...r, snapshot: undefined })));
    })
  );

  /** Save a statement snapshot (draft) for sign-off. */
  app.post(
    "/api/companies/:companyId/bank-accounts/:accountId/reconciliations",
    authMiddleware,
    requireCustomer,
    strictBody(reconciliationStatementBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, accountId } = req.params;
      await assertAccess(req, companyId);
      const body = parsedBody<ReconciliationStatementBody>(req);
      const statement = await buildReconciliationStatement({
        companyId,
        bankAccountId: accountId,
        periodEnd: body.periodEnd,
        periodStart: body.periodStart ?? null,
        statementClosingBalanceFils: body.statementClosingBalance,
      });
      const [row] = await db
        .insert(bankReconciliations)
        .values({
          companyId,
          bankAccountId: accountId,
          periodStart: body.periodStart ?? null,
          periodEnd: body.periodEnd,
          statementClosingBalance: Number(fromFils(statement.statementClosingBalanceFils)),
          glBalance: Number(fromFils(statement.glBalanceFils)),
          difference: Number(fromFils(statement.differenceFils)),
          snapshot: statement,
          status: "draft",
          createdBy: actor(req),
        })
        .returning();
      res.status(201).json({ ...row, statement });
    })
  );

  async function ownedReconciliation(companyId: string, id: string): Promise<BankReconciliation> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
      throw new DomainError("RECONCILIATION_NOT_FOUND", 404);
    const [row] = await db
      .select()
      .from(bankReconciliations)
      .where(and(eq(bankReconciliations.id, id), eq(bankReconciliations.companyId, companyId)));
    if (!row)
      throw new DomainError("RECONCILIATION_NOT_FOUND", 404, undefined, "Reconciliation not found");
    return row as BankReconciliation;
  }

  /**
   * Sign-off: recomputed now; only a zero difference can be signed (422 RECONCILIATION_DIFFERENCE),
   * by someone other than the preparer unless the company has a single member.
   */
  app.post(
    "/api/companies/:companyId/bank-reconciliations/:reconciliationId/sign-off",
    authMiddleware,
    requireCustomer,
    requirePermission("ledger.post"),
    strictBody(emptyBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, reconciliationId } = req.params;
      await assertAccess(req, companyId);
      const rec = await ownedReconciliation(companyId, reconciliationId);
      if (rec.status === "signed_off") throw new DomainError("RECONCILIATION_SIGNED_OFF", 409);
      assertDifferentActor(rec.createdBy, actor(req), {
        allowSingleOwner: await companyHasSingleMember(companyId),
      });
      const statement = await buildReconciliationStatement({
        companyId,
        bankAccountId: rec.bankAccountId,
        periodEnd: rec.periodEnd,
        periodStart: rec.periodStart,
        statementClosingBalanceFils: dbFils(rec.statementClosingBalance),
      });
      if (statement.differenceFils !== 0) {
        throw new DomainError(
          "RECONCILIATION_DIFFERENCE",
          422,
          { difference: fromFils(statement.differenceFils), warnings: statement.warnings },
          "The statement does not reconcile; resolve the difference before signing off"
        );
      }
      const [row] = await db
        .update(bankReconciliations)
        .set({
          status: "signed_off",
          signedOffBy: actor(req),
          signedOffAt: new Date(),
          snapshot: statement,
          glBalance: Number(fromFils(statement.glBalanceFils)),
          difference: 0,
        })
        .where(and(eq(bankReconciliations.id, rec.id), eq(bankReconciliations.status, "draft")))
        .returning();
      if (!row) throw new DomainError("RECONCILIATION_SIGNED_OFF", 409);
      const { recordAudit } = await import("../services/audit.service");
      await recordAudit({
        userId: actor(req),
        companyId,
        action: "bank.reconciliation_sign_off",
        entityType: "bank_reconciliation",
        entityId: rec.id,
        after: { periodEnd: rec.periodEnd, glBalance: statement.totals.glBalance },
        req,
      });
      res.json({ ...row, statement });
    })
  );

  app.get(
    "/api/companies/:companyId/bank-reconciliations/:reconciliationId/export",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, reconciliationId } = req.params;
      await assertAccess(req, companyId);
      const rec = await ownedReconciliation(companyId, reconciliationId);
      const statement = rec.snapshot as unknown as Awaited<
        ReturnType<typeof buildReconciliationStatement>
      >;
      const company = await storage.getCompany(companyId);
      const format =
        req.query.format === "xlsx" ? "xlsx" : req.query.format === "csv" ? "csv" : "pdf";
      const base = `bank-reconciliation-${statement.bankAccountName}-${rec.periodEnd}`;
      if (format === "pdf") {
        const signer = rec.signedOffBy ? await storage.getUser(rec.signedOffBy) : undefined;
        const pdf = await renderReconciliationPdf(statement, {
          companyName: company?.name ?? "",
          locale: (company as { locale?: string | null } | undefined)?.locale ?? null,
          status: rec.status,
          signedOffBy: signer?.name ?? signer?.email ?? null,
          signedOffAt: rec.signedOffAt ? rec.signedOffAt.toISOString() : null,
        });
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="${base.replace(/[^A-Za-z0-9._-]+/g, "-")}.pdf"`
        );
        return res.send(pdf);
      }
      await sendTabular(res, format, base, reconciliationSheets(statement, rec));
    })
  );
}
