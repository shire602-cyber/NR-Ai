import { firmGrantCeiling, firmGrantOutOfForce } from "../services/firm/link-window";
import { capCompanyRoleAtLevel } from "../../shared/access";
import { JOURNAL_APPROVER_ROLES } from "../../shared/permissions";
import { MAX_UPLOAD_BYTES } from "../../shared/upload-limits";
import type { Express, Request, Response } from "express";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { authMiddleware, requireCustomer } from "../middleware/auth";
import { asyncHandler } from "../middleware/errorHandler";
import { storage } from "../storage";
import { assertCompanyReachable } from "../middleware/company-reachable";
import { db } from "../db";
import {
  accounts,
  bankTransactionMatches,
  companyUsers,
  journalAttachments,
  journalEntries,
  journalLines,
  journalTemplates,
  ledgerSettings,
  type JournalEntry,
  type JournalTemplate,
} from "../../shared/schema";
import {
  createJournalBody,
  createJournalTemplateBody,
  journalActionBody,
  journalAttachmentBody,
  journalSettingsBody,
  reverseJournalBody,
  runJournalTemplateBody,
  updateJournalBody,
  updateJournalTemplateBody,
  voidJournalBody,
  type CreateJournalBody,
  type CreateJournalTemplateBody,
  type JournalAttachmentBody,
  type JournalSettingsBody,
  type ReverseJournalBody,
  type UpdateJournalBody,
  type UpdateJournalTemplateBody,
  type VoidJournalBody,
} from "../../shared/validators/journal";
import { strictBody } from "../http/strict-body";
import { DomainError } from "../errors";
import { confirmPendingEntry, unmatchTransaction } from "../services/bank-reconciliation.service";
import { toFils } from "../../shared/money";
import {
  deleteDraft,
  describeReversal,
  withLedgerTx,
  journalLifecycle,
  postDraft,
  postJournal,
  reverseEntry,
  submitForApproval,
  updateDraftEntry,
  voidEntry,
  type PostJournalLineInput,
} from "../ledger";
import { normalizeEntry, parseLedgerDate, todayIso } from "../ledger/normalize";
import {
  registerLedgerJobs,
  reverseIfAutoReverseDue,
  runJournalTemplate,
} from "../ledger/templates";
import {
  MANUAL_SOURCES,
  assertManualControlPosting,
  assertUserReversible,
  manualEntryControlState,
} from "../ledger/control-accounts";
import { recordAudit } from "../services/audit.service";
import { createLogger } from "../config/logger";
import { assertRetentionExpired } from "../services/retention.service";
import { releaseQueueItemsForDeletedDraft } from "../services/autonomous-gl.service";
import { inspectUpload } from "../services/upload-guard";
import { deleteReceiptImage, readReceiptImage, saveReceiptFile } from "../services/fileStorage";
import { companyHasJournalEntry } from "../services/dashboard-invoice-summary";
import { buildManualJournalLines } from "../services/journal-lines.service";
import { assertPeriodNotLocked } from "../services/period-lock.service";

const log = createLogger("journal");

/** Roles that may approve (check) another user's manual journal. */
const APPROVER_ROLES = JOURNAL_APPROVER_ROLES;
/** Roles that may change the maker-checker threshold. */
const SETTINGS_ROLES = new Set(["owner", "admin", "cfo"]);
const MAX_ATTACHMENT_BYTES = MAX_UPLOAD_BYTES;

function userIdOf(req: Request): string {
  return (req as Request & { user: { id: string } }).user.id;
}

// Resolve then authorise with the same semantics as the rest of the API —
// hasCompanyAccess covers direct membership, firm owners and assigned firm
// admins.
async function findJournalEntryForUser(
  userId: string,
  entryId: string
): Promise<JournalEntry | undefined> {
  if (!/^[0-9a-f-]{36}$/i.test(entryId)) return undefined;
  const entry = await storage.getJournalEntryById(entryId);
  if (!entry) return undefined;
  const hasAccess = await storage.hasCompanyAccess(userId, entry.companyId);
  return hasAccess ? entry : undefined;
}

async function requireEntry(req: Request): Promise<JournalEntry> {
  const entry = await findJournalEntryForUser(userIdOf(req), req.params.id);
  if (!entry) throw new DomainError("NOT_FOUND", 404, undefined, "Not found");
  return entry;
}

async function requireCompanyAccess(req: Request, companyId: string): Promise<void> {
  await assertCompanyReachable(req.user!, companyId);
}

async function companyRole(userId: string, companyId: string): Promise<string | null> {
  const [m] = await db
    .select({ role: companyUsers.role, ceiling: firmGrantCeiling() })
    .from(companyUsers)
    .where(
      and(
        eq(companyUsers.companyId, companyId),
        eq(companyUsers.userId, userId),
        sql`not ${firmGrantOutOfForce()}`
      )
    )
    .limit(1);
  return m ? capCompanyRoleAtLevel(m.role, m.ceiling) : null;
}

/** Members need an allowed role; firm staff reaching the company via hasCompanyAccess pass. */
async function assertRole(
  req: Request,
  companyId: string,
  roles: ReadonlySet<string>,
  code: string
) {
  const role = await companyRole(userIdOf(req), companyId);
  if (role !== null && !roles.has(role)) {
    throw new DomainError(code, 403, { role }, `Role '${role}' cannot do this`);
  }
}

/** A2 (H8): a manual draft that touches a control account needs its stamped adjustment. */
async function assertDraftControl(entry: JournalEntry, userId: string): Promise<void> {
  if (!MANUAL_SOURCES.has(String(entry.source))) return;
  const state = await manualEntryControlState(entry.id);
  await assertManualControlPosting({
    companyId: entry.companyId,
    accountIds: state.accountIds,
    stampedReason: state.reason,
    role: await companyRole(userId, entry.companyId),
  });
}

/** A2 (H8): recurring templates never post to a control account (no adjustment path). */
async function assertTemplateControl(
  companyId: string,
  lines: Array<{ accountId: string }>
): Promise<void> {
  await assertManualControlPosting({
    companyId,
    accountIds: lines.map((l) => l.accountId),
    role: null,
  });
}

async function approvalThresholdFils(companyId: string): Promise<number | null> {
  const [row] = await db
    .select({ threshold: ledgerSettings.manualApprovalThreshold })
    .from(ledgerSettings)
    .where(eq(ledgerSettings.companyId, companyId));
  if (row?.threshold === null || row?.threshold === undefined) return null;
  return toFils(row.threshold, { rounding: "halfUp" });
}

/**
 * T-764: the approval threshold applies to manual journals only. A system-generated draft
 * (autopilot, bank reconciliation, documents) is never made pending approval by this route, so
 * the opts-less postDraft calls that post those drafts never meet a pending state.
 */
async function entryApprovalThresholdFils(entry: JournalEntry): Promise<number | null> {
  if (!MANUAL_SOURCES.has(String(entry.source))) return null;
  return approvalThresholdFils(entry.companyId);
}

/** T-570: true when the actor may act as checker (approver role; firm staff without a row pass). */
async function actorMayApprove(req: Request, companyId: string): Promise<boolean> {
  const role = await companyRole(userIdOf(req), companyId);
  return role === null || APPROVER_ROLES.has(role);
}

/**
 * T-570: maker-checker. Early exit only; the authoritative check runs inside postDraft's locked
 * transaction (opts.actorMayApprove) so a concurrent edit cannot slip past this snapshot. A non-creator posting a draft that is pending approval or above the
 * threshold is acting as the checker, so it needs an approver role (the kernel only compares
 * actor ids). The creator path (409 -> submit for approval) and below-threshold posts are unchanged.
 */
async function assertCheckerRole(
  req: Request,
  entry: JournalEntry,
  totalFils?: number
): Promise<void> {
  if (entry.createdBy === userIdOf(req)) return;
  if (entry.approvalStatus === "approved") return;
  const threshold = await entryApprovalThresholdFils(entry);
  let needs = entry.approvalStatus === "pending";
  if (!needs && threshold != null) {
    const total =
      totalFils ??
      toFils(
        (
          await db
            .select({ total: sql<string>`COALESCE(SUM(${journalLines.debit}), 0)::text` })
            .from(journalLines)
            .where(eq(journalLines.entryId, entry.id))
        )[0]?.total ?? "0",
        { rounding: "halfUp" }
      );
    needs = total > threshold;
  }
  if (needs) await assertRole(req, entry.companyId, APPROVER_ROLES, "APPROVER_ROLE_REQUIRED");
}

/**
 * WQ3 (9.4): body lines -> kernel lines. Foreign-currency lines without a base amount convert at
 * the tenant rate (fx.convert); "standard" VAT lines get their derived, flagged VAT leg; contacts
 * and CT treatments are checked against this company (server/services/journal-lines.service.ts).
 */
function toLineInputs(
  companyId: string,
  date: string | Date,
  lines: CreateJournalBody["lines"]
): Promise<PostJournalLineInput[]> {
  return buildManualJournalLines(companyId, date, lines);
}

function memoOf(body: { memo?: string | null; description?: string | null }): string | null {
  // The client used to send `description`; the column is `memo`.
  return body.memo ?? body.description ?? null;
}

interface Cursor {
  d: string;
  id: string;
}

function encodeCursor(entry: JournalEntry): string {
  return Buffer.from(
    JSON.stringify({ d: new Date(entry.date).toISOString(), id: entry.id })
  ).toString("base64url");
}

function decodeCursor(raw: unknown): Cursor | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Cursor;
    if (typeof c?.d !== "string" || Number.isNaN(new Date(c.d).getTime())) throw new Error("bad");
    if (typeof c.id !== "string" || !/^[0-9a-f-]{36}$/i.test(c.id)) throw new Error("bad");
    return c;
  } catch {
    throw new DomainError("INVALID_CURSOR", 400, undefined, "cursor is not valid");
  }
}

/** Both sides of a reversal, for list/detail responses. */
type Peer = { id: string; entryNumber: string; date: Date };

async function reversalPeers(entries: JournalEntry[]): Promise<Map<string, Peer>> {
  const ids = new Set<string>();
  for (const e of entries) {
    const r = describeReversal(e);
    if (r.reversedByEntryId) ids.add(r.reversedByEntryId);
    if (r.reversalOf) ids.add(r.reversalOf);
  }
  if (ids.size === 0) return new Map<string, Peer>();
  const rows: Peer[] = await db
    .select({
      id: journalEntries.id,
      entryNumber: journalEntries.entryNumber,
      date: journalEntries.date,
    })
    .from(journalEntries)
    .where(inArray(journalEntries.id, [...ids]));
  return new Map(rows.map((r) => [r.id, r]));
}

function presentEntry(entry: JournalEntry, peers: Map<string, Peer>) {
  const r = describeReversal(entry);
  return {
    ...entry,
    ...r,
    lifecycleStatus: journalLifecycle(entry),
    reversedByEntry: r.reversedByEntryId ? (peers.get(r.reversedByEntryId) ?? null) : null,
    reversalOfEntry: r.reversalOf ? (peers.get(r.reversalOf) ?? null) : null,
  };
}

/**
 * T-084: "never posted" = status draft and no posting or reversal history (posted_at/posted_by,
 * reversed_by_entry_id, reversed_entry_id, reversal_kind all unset, not a reversal entry).
 * The lifecycle never returns an entry to 'draft' (draft -> posted -> reversed/voided), so the
 * history fields beyond status are defensive only.
 */
function isNeverPostedDraft(entry: {
  status: string;
  postedAt?: Date | string | null;
  postedBy?: string | null;
  reversedByEntryId?: string | null;
  reversedEntryId?: string | null;
  reversalKind?: string | null;
  entryKind?: string | null;
}): boolean {
  return (
    entry.status === "draft" &&
    !entry.postedAt &&
    !entry.postedBy &&
    !entry.reversedByEntryId &&
    !entry.reversedEntryId &&
    !entry.reversalKind &&
    entry.entryKind !== "reversal"
  );
}

export function registerJournalRoutes(app: Express) {
  registerLedgerJobs();

  // ─── List (cursor pagination) ─────────────────────────────────────────
  // Response stays an array for existing consumers. Pass ?cursor=<X-Next-Cursor>
  // to page; ?limit caps the page (default and max 1000).
  app.get(
    "/api/companies/:companyId/journal",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await requireCompanyAccess(req, companyId);
      const limit = Math.min(Math.max(Number(req.query.limit) || 1000, 1), 1000);
      const offset = Math.max(Number(req.query.offset) || 0, 0);
      const cursor = decodeCursor(req.query.cursor);
      const [page, accountRows] = await Promise.all([
        storage.getJournalEntriesByCompanyId(companyId, {
          limit: limit + 1,
          offset: cursor ? 0 : offset,
          before: cursor ? { date: new Date(cursor.d), id: cursor.id } : undefined,
        }),
        storage.getAccountsByCompanyId(companyId),
      ]);
      const entries = page.slice(0, limit);
      if (page.length > limit)
        res.setHeader("X-Next-Cursor", encodeCursor(entries[entries.length - 1]));
      const allLines = await storage.getJournalLinesByEntryIds(entries.map((e) => e.id));
      const accountById = new Map(accountRows.map((a) => [a.id, a]));
      const linesByEntryId = new Map<string, typeof allLines>();
      for (const line of allLines) {
        const list = linesByEntryId.get(line.entryId) ?? [];
        list.push(line);
        linesByEntryId.set(line.entryId, list);
      }
      const peers = await reversalPeers(entries);
      res.json(
        entries.map((entry) => ({
          ...presentEntry(entry, peers),
          lines: (linesByEntryId.get(entry.id) ?? []).map((line) => ({
            ...line,
            account: accountById.get(line.accountId),
          })),
        }))
      );
    })
  );

  // T-1052: the dashboard only needs to know whether any entry exists, not the entries.
  app.get(
    "/api/companies/:companyId/journal/has-entries",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await requireCompanyAccess(req, companyId);
      res.json({ hasEntries: await companyHasJournalEntry(companyId) });
    })
  );

  // ─── Create ───────────────────────────────────────────────────────────
  app.post(
    "/api/companies/:companyId/journal",
    authMiddleware,
    requireCustomer,
    strictBody(createJournalBody, { allowServerOwned: ["status"] }),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      const userId = userIdOf(req);
      const body: CreateJournalBody = createJournalBody.parse(req.body);
      await requireCompanyAccess(req, companyId);

      // A2 (H8): control accounts take manual lines only as an explicit adjustment. The kernel
      // enforces the same rule (B1: NC1) and stamps the reason in the posting transaction.
      const role = await companyRole(userId, companyId);
      const control = await assertManualControlPosting({
        companyId,
        accountIds: body.lines.map((l) => l.accountId),
        adjustment: body.controlAdjustment ?? null,
        role,
      });
      const adjustmentReason = control.length ? (body.controlAdjustment?.reason ?? null) : null;
      const requested = body.status ?? "draft";
      const accountingDate = (await assertPeriodNotLocked(companyId, body.date, {
        storesBusinessDate: true,
      })) ?? { date: new Date(body.date) };
      const entryDate = accountingDate.date;
      const input = {
        companyId,
        date: entryDate,
        memo: memoOf(body),
        reference: body.reference ?? null,
        source: "manual",
        idempotencyKey: body.idempotencyKey ?? null,
        autoReverseOn: body.autoReverseOn ?? null,
        lines: await toLineInputs(companyId, body.date, body.lines),
      };
      // Maker-checker: a manual entry above the company threshold is saved as
      // a draft pending approval instead of being posted by its maker.
      const threshold = await approvalThresholdFils(companyId);
      let status: "draft" | "posted" = requested;
      let pendingApproval = false;
      if (requested === "posted" && threshold !== null) {
        const n = normalizeEntry({ ...input, status: "posted" });
        if (n.totalDebitFils > threshold) {
          status = "draft";
          pendingApproval = true;
        }
      }
      const result = await postJournal(
        { ...input, status },
        {
          actorId: userId,
          req,
          audit: true,
          controlAdjustment: adjustmentReason ? { reason: adjustmentReason, role } : null,
        }
      );
      let entry = result.entry;
      if (pendingApproval && !result.replayed) {
        entry = await submitForApproval(entry.id, { actorId: userId, companyId });
      }
      // L8: a back-dated accrual whose reversal date has passed reverses now.
      if (entry.status === "posted") await reverseIfAutoReverseDue(entry.id, userId);
      res.status(pendingApproval ? 202 : 200).json({
        id: entry.id,
        entryNumber: entry.entryNumber,
        status: entry.status,
        approvalStatus: entry.approvalStatus ?? null,
        replayed: result.replayed,
        message: pendingApproval
          ? "Journal entry saved and sent for approval"
          : entry.status === "posted"
            ? "Journal entry posted successfully"
            : "Journal entry saved as draft",
      });
    })
  );

  // ─── Maker-checker settings ───────────────────────────────────────────
  app.get(
    "/api/companies/:companyId/journal/settings",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await requireCompanyAccess(req, companyId);
      const [row] = await db
        .select()
        .from(ledgerSettings)
        .where(eq(ledgerSettings.companyId, companyId));
      res.json({ manualApprovalThreshold: row?.manualApprovalThreshold ?? null });
    })
  );

  app.put(
    "/api/companies/:companyId/journal/settings",
    authMiddleware,
    requireCustomer,
    strictBody(journalSettingsBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      const userId = userIdOf(req);
      await requireCompanyAccess(req, companyId);
      await assertRole(req, companyId, SETTINGS_ROLES, "SETTINGS_FORBIDDEN");
      const body: JournalSettingsBody = journalSettingsBody.parse(req.body);
      const threshold =
        body.manualApprovalThreshold === null ? null : Number(body.manualApprovalThreshold);
      await db
        .insert(ledgerSettings)
        .values({
          companyId,
          manualApprovalThreshold: threshold,
          updatedBy: userId,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: ledgerSettings.companyId,
          set: { manualApprovalThreshold: threshold, updatedBy: userId, updatedAt: new Date() },
        });
      await recordAudit({
        userId,
        companyId,
        action: "journal.settings_update",
        entityType: "ledger_settings",
        entityId: companyId,
        after: { manualApprovalThreshold: body.manualApprovalThreshold },
        req,
      });
      res.json({ manualApprovalThreshold: body.manualApprovalThreshold });
    })
  );

  // ─── Detail ───────────────────────────────────────────────────────────
  app.get(
    "/api/journal/:id",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const entry = await requireEntry(req);
      const lines = await db
        .select({ line: journalLines, account: accounts })
        .from(journalLines)
        .leftJoin(accounts, eq(accounts.id, journalLines.accountId))
        .where(eq(journalLines.entryId, entry.id));
      const peers = await reversalPeers([entry]);
      const attachments = await db
        .select({
          id: journalAttachments.id,
          fileName: journalAttachments.fileName,
          contentType: journalAttachments.contentType,
          sizeBytes: journalAttachments.sizeBytes,
          createdAt: journalAttachments.createdAt,
        })
        .from(journalAttachments)
        .where(eq(journalAttachments.entryId, entry.id));
      res.json({
        ...presentEntry(entry, peers),
        lines: lines.map(
          (r: {
            line: typeof journalLines.$inferSelect;
            account: typeof accounts.$inferSelect | null;
          }) => ({
            ...r.line,
            account: r.account
              ? {
                  id: r.account.id,
                  code: r.account.code,
                  nameEn: r.account.nameEn,
                  nameAr: r.account.nameAr,
                  type: r.account.type,
                  isSystemAccount: r.account.isSystemAccount,
                }
              : undefined,
          })
        ),
        attachments,
      });
    })
  );

  // ─── Update draft ─────────────────────────────────────────────────────
  app.put(
    "/api/journal/:id",
    authMiddleware,
    requireCustomer,
    strictBody(updateJournalBody, { allowServerOwned: ["status"] }),
    asyncHandler(async (req: Request, res: Response) => {
      const userId = userIdOf(req);
      const entry = await requireEntry(req);
      const body: UpdateJournalBody = updateJournalBody.parse(req.body);
      if (entry.status !== "draft") {
        throw new DomainError(
          entry.status === "posted" ? "ENTRY_POSTED" : "ENTRY_NOT_DRAFT",
          409,
          { status: entry.status },
          "Posted journal entries cannot be edited. Reverse them instead."
        );
      }
      // T-764: the approval threshold does not apply to system drafts, so their lines must not be
      // user-editable: an edit would move an arbitrary amount past the maker-checker gate.
      if (!MANUAL_SOURCES.has(String(entry.source))) {
        throw new DomainError(
          "SYSTEM_DRAFT_NOT_EDITABLE",
          409,
          { source: entry.source },
          "A system-generated draft cannot be edited. Post it as it is, or discard it."
        );
      }
      const prior = await manualEntryControlState(entry.id);
      const role = await companyRole(userId, entry.companyId);
      const control = MANUAL_SOURCES.has(String(entry.source))
        ? await assertManualControlPosting({
            companyId: entry.companyId,
            accountIds: body.lines.map((l) => l.accountId),
            adjustment: body.controlAdjustment ?? null,
            stampedReason: body.controlAdjustment === null ? null : prior.reason,
            role,
          })
        : [];
      // B1 (NC1): the kernel re-checks the edited lines of every non-sub-ledger draft and stamps
      // (or clears) the adjustment reason with the edit.
      const reason =
        body.controlAdjustment === null
          ? null
          : (body.controlAdjustment?.reason ?? (control.length ? prior.reason : null));
      const ctx = {
        actorId: userId,
        companyId: entry.companyId,
        req,
        controlAdjustment: reason ? { reason, role } : null,
      };
      const accountingDate = (await assertPeriodNotLocked(entry.companyId, body.date, {
        storesBusinessDate: true,
      })) ?? { date: new Date(body.date) };
      const entryDate = accountingDate.date;
      const lineInputs = await toLineInputs(entry.companyId, body.date, body.lines);
      if (body.status === "posted") {
        const totalFils = lineInputs.reduce(
          (n, l) =>
            n + (l.debitFils ?? (l.debit != null ? toFils(l.debit, { rounding: "halfUp" }) : 0)),
          0
        );
        await assertCheckerRole(req, entry, totalFils);
      }
      let result = await updateDraftEntry(
        entry.id,
        {
          date: entryDate,
          memo: memoOf(body),
          reference: body.reference ?? null,
          autoReverseOn: body.autoReverseOn ?? null,
          lines: lineInputs,
        },
        ctx
      );
      if (body.status === "posted") {
        result = await postDraft(entry.id, ctx, {
          approvalThresholdFils: await entryApprovalThresholdFils(entry),
          actorMayApprove: await actorMayApprove(req, entry.companyId),
        });
        await reverseIfAutoReverseDue(result.entry.id, userId);
      }
      log.info({ id: entry.id }, "Draft journal entry updated");
      res.json({
        id: result.entry.id,
        status: result.entry.status,
        message: "Draft entry updated successfully",
      });
    })
  );

  /**
   * T-1071: a draft that backs a pending bank match is posted through the bank seam
   * (confirmPendingEntry posts the draft, activates the match and reconciles the line in one
   * ledger transaction). Returns the posted entry id, or null when the draft is not bank-linked.
   */
  async function postBankLinkedDraft(
    entry: { id: string; companyId: string },
    userId: string,
    req: Request
  ) {
    const [pending] = await db
      .select({ bankTransactionId: bankTransactionMatches.bankTransactionId })
      .from(bankTransactionMatches)
      .where(
        and(
          eq(bankTransactionMatches.companyId, entry.companyId),
          eq(bankTransactionMatches.journalEntryId, entry.id),
          eq(bankTransactionMatches.status, "pending")
        )
      )
      .limit(1);
    if (!pending) return null;
    await confirmPendingEntry({
      companyId: entry.companyId,
      transactionId: pending.bankTransactionId,
      actorId: userId,
      req,
    });
    return entry.id;
  }

  // ─── Post draft (conditional update; maker-checker aware) ─────────────
  async function postOrRequestApproval(req: Request, res: Response) {
    const userId = userIdOf(req);
    const entry = await requireEntry(req);
    const ctx = { actorId: userId, companyId: entry.companyId, req };
    await assertDraftControl(entry, userId);
    await assertCheckerRole(req, entry);
    const bankPosted = await postBankLinkedDraft(entry, userId, req);
    if (bankPosted) {
      await reverseIfAutoReverseDue(bankPosted, userId);
      return res.json({ id: bankPosted, status: "posted", message: "Entry posted successfully" });
    }
    try {
      const result = await postDraft(entry.id, ctx, {
        approvalThresholdFils: await entryApprovalThresholdFils(entry),
        actorMayApprove: await actorMayApprove(req, entry.companyId),
      });
      await reverseIfAutoReverseDue(result.entry.id, userId);
      return res.json({
        id: result.entry.id,
        status: "posted",
        message: "Entry posted successfully",
      });
    } catch (err) {
      // T-764: only a manual journal is ever put into the approval queue.
      if (
        err instanceof DomainError &&
        err.code === "APPROVAL_REQUIRED" &&
        MANUAL_SOURCES.has(String(entry.source))
      ) {
        const pending = await submitForApproval(entry.id, ctx);
        return res.status(202).json({
          id: pending.id,
          status: pending.status,
          approvalStatus: pending.approvalStatus,
          code: "APPROVAL_REQUIRED",
          message: "This entry needs approval by another user before it can be posted",
        });
      }
      throw err;
    }
  }

  app.post(
    "/api/journal/:id/post",
    authMiddleware,
    requireCustomer,
    strictBody(journalActionBody),
    asyncHandler(postOrRequestApproval)
  );

  // Checker: a different user with an approver role approves and posts.
  app.post(
    "/api/journal/:id/approve",
    authMiddleware,
    requireCustomer,
    strictBody(journalActionBody),
    asyncHandler(async (req: Request, res: Response) => {
      const userId = userIdOf(req);
      const entry = await requireEntry(req);
      if (entry.createdBy === userId) {
        throw new DomainError("SELF_APPROVAL", 403, undefined, "You cannot approve your own entry");
      }
      await assertRole(req, entry.companyId, APPROVER_ROLES, "APPROVER_ROLE_REQUIRED");
      await assertDraftControl(entry, userId);
      const bankPosted = await postBankLinkedDraft(entry, userId, req);
      if (bankPosted) {
        await reverseIfAutoReverseDue(bankPosted, userId);
        return res.json({
          id: bankPosted,
          status: "posted",
          message: "Entry approved and posted",
        });
      }
      const result = await postDraft(
        entry.id,
        { actorId: userId, companyId: entry.companyId, req },
        // Threshold 0 forces the approval stamp for any non-zero entry.
        { approvalThresholdFils: 0 }
      );
      await reverseIfAutoReverseDue(result.entry.id, userId);
      res.json({
        id: result.entry.id,
        status: result.entry.status,
        approvalStatus: result.entry.approvalStatus,
        message: "Entry approved and posted",
      });
    })
  );

  // ─── Reverse / void ───────────────────────────────────────────────────
  app.post(
    "/api/journal/:id/reverse",
    authMiddleware,
    requireCustomer,
    strictBody(reverseJournalBody),
    asyncHandler(async (req: Request, res: Response) => {
      const entry = await requireEntry(req);
      const body: ReverseJournalBody = reverseJournalBody.parse(req.body);
      // B1 (NH2): a document's journal is undone through the document, not here.
      assertUserReversible(entry);
      const reversalAccountingDate = await assertPeriodNotLocked(
        entry.companyId,
        body.date ?? new Date(),
        { storesBusinessDate: true }
      );
      const now = reversalAccountingDate!.date;
      const r = await reverseEntry(
        entry.id,
        { date: body.date ? now : null, reason: body.reason ?? null },
        { actorId: userIdOf(req), companyId: entry.companyId, req }
      );
      log.info({ id: entry.id, reversalEntryId: r.reversal.id }, "Entry reversed");
      res.json({
        originalId: entry.id,
        reversalId: r.reversal.id,
        reversalNumber: r.reversal.entryNumber,
        reversalDate: r.reversal.date,
        message: "Entry reversed successfully",
      });
    })
  );

  app.post(
    "/api/journal/:id/void",
    authMiddleware,
    requireCustomer,
    strictBody(voidJournalBody),
    asyncHandler(async (req: Request, res: Response) => {
      const entry = await requireEntry(req);
      const body: VoidJournalBody = voidJournalBody.parse(req.body);
      assertUserReversible(entry);
      const r = await voidEntry(
        entry.id,
        { reason: body.reason ?? null },
        { actorId: userIdOf(req), companyId: entry.companyId, req }
      );
      res.json({
        originalId: entry.id,
        reversalId: r.reversal.id,
        reversalNumber: r.reversal.entryNumber,
        lifecycleStatus: "voided",
        message: "Entry voided",
      });
    })
  );

  // ─── Delete draft ─────────────────────────────────────────────────────
  app.delete(
    "/api/journal/:id",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const userId = userIdOf(req);
      const entry = await requireEntry(req);
      if (entry.status !== "draft") {
        throw new DomainError(
          entry.status === "posted" ? "ENTRY_POSTED" : "ENTRY_VOID",
          409,
          { status: entry.status },
          entry.status === "posted"
            ? "Posted entries cannot be deleted. Reverse or void the entry instead."
            : "Void entries cannot be deleted (required for audit trail)."
        );
      }
      // T-084: retention protects the books. A draft that was never posted has no ledger effect,
      // so it is exempt; anything that was ever posted, reversed or voided keeps the guard.
      if (!isNeverPostedDraft(entry)) {
        assertRetentionExpired(
          entry as { createdAt: Date | string; retentionExpiresAt?: Date | string | null },
          "Journal entry"
        );
      }
      // T-079: a draft that backs a pending bank match (AI autopilot) is released through the
      // bank seam. unmatchTransaction deletes the draft (deleteDraft) and reverses the match in
      // one ledger transaction, so no pending allocation is left to block applyMatch.
      const pendingMatches = await db
        .select({ bankTransactionId: bankTransactionMatches.bankTransactionId })
        .from(bankTransactionMatches)
        .where(
          and(
            eq(bankTransactionMatches.companyId, entry.companyId),
            eq(bankTransactionMatches.journalEntryId, entry.id),
            eq(bankTransactionMatches.status, "pending")
          )
        );
      const bankTxnIds = [...new Set(pendingMatches.map((m) => m.bankTransactionId))];
      let reversedPosted = false;
      for (const transactionId of bankTxnIds) {
        const result = await unmatchTransaction({
          companyId: entry.companyId,
          transactionId,
          actorId: userId,
          reason: "Draft entry deleted",
          req,
        });
        if (result.reversedEntryIds.length > 0) reversedPosted = true;
      }
      // Race: someone confirmed (posted) the draft between the draft check above and the unmatch,
      // so the seam reversed a posted entry instead of deleting a draft. Do not report a delete
      // or write a journal.delete audit row for that.
      if (reversedPosted) {
        throw new DomainError(
          "ENTRY_NOT_DRAFT",
          409,
          { status: "posted" },
          "This entry was posted before it could be deleted and has been reversed. Reverse or void entries instead of deleting them."
        );
      }
      let attachmentKeys: string[] = [];
      if (bankTxnIds.length === 0) {
        // WP6: drafts are deleted only through the ledger kernel (audited, draft-guarded inside
        // the ledger transaction). T-084: the queue release shares that transaction, so a failed
        // release keeps the draft. (The bank path above goes through unmatchTransaction, which
        // does not take an outer transaction, so its queue release stays a separate statement.)
        const deleted = await withLedgerTx(async (tx) => {
          attachmentKeys = (
            await tx
              .select({ storageKey: journalAttachments.storageKey })
              .from(journalAttachments)
              .where(eq(journalAttachments.entryId, entry.id))
          ).map((r) => r.storageKey);
          const ok = await deleteDraft(entry.id, {
            actorId: userId,
            companyId: entry.companyId,
            req,
            tx,
          });
          if (ok) await releaseQueueItemsForDeletedDraft(tx, entry.companyId, entry.id, userId);
          return ok;
        });
        if (!deleted) throw new DomainError("ENTRY_NOT_DRAFT", 409);
      } else {
        attachmentKeys = (
          await db
            .select({ storageKey: journalAttachments.storageKey })
            .from(journalAttachments)
            .where(eq(journalAttachments.entryId, entry.id))
        ).map((r) => r.storageKey);
        await withLedgerTx((tx) =>
          releaseQueueItemsForDeletedDraft(tx, entry.companyId, entry.id, userId)
        );
      }
      // After commit: attachment rows cascaded away, so remove the stored files (best effort).
      for (const key of attachmentKeys) {
        try {
          await deleteReceiptImage(key);
        } catch (err) {
          log.warn(
            { entryId: entry.id, key, err: (err as Error).message },
            "journal draft attachment file not removed"
          );
        }
      }
      await recordAudit({
        userId,
        companyId: entry.companyId,
        action: "journal.delete",
        entityType: "journal_entry",
        entityId: entry.id,
        before: { entryNumber: entry.entryNumber, status: entry.status },
        after: null,
        req,
      });
      res.json({ message: "Draft entry deleted successfully" });
    })
  );

  // ─── Attachments ──────────────────────────────────────────────────────
  app.get(
    "/api/journal/:id/attachments",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const entry = await requireEntry(req);
      const rows = await db
        .select({
          id: journalAttachments.id,
          fileName: journalAttachments.fileName,
          contentType: journalAttachments.contentType,
          sizeBytes: journalAttachments.sizeBytes,
          createdAt: journalAttachments.createdAt,
        })
        .from(journalAttachments)
        .where(eq(journalAttachments.entryId, entry.id))
        .orderBy(desc(journalAttachments.createdAt));
      res.json(rows);
    })
  );

  app.post(
    "/api/journal/:id/attachments",
    authMiddleware,
    requireCustomer,
    strictBody(journalAttachmentBody),
    asyncHandler(async (req: Request, res: Response) => {
      const userId = userIdOf(req);
      const entry = await requireEntry(req);
      const body: JournalAttachmentBody = journalAttachmentBody.parse(req.body);
      const inspected = await inspectUpload(body.data, { maxBytes: MAX_ATTACHMENT_BYTES });
      const storageKey = await saveReceiptFile(inspected.buffer, {
        mime: inspected.mime,
        ext: inspected.ext,
      });
      const [row] = await db
        .insert(journalAttachments)
        .values({
          entryId: entry.id,
          companyId: entry.companyId,
          fileName: body.fileName,
          contentType: inspected.mime,
          storageKey,
          sizeBytes: inspected.size,
          uploadedBy: userId,
        })
        .returning();
      await recordAudit({
        userId,
        companyId: entry.companyId,
        action: "journal.attachment_add",
        entityType: "journal_entry",
        entityId: entry.id,
        after: { attachmentId: row.id, fileName: row.fileName, sizeBytes: row.sizeBytes },
        req,
      });
      res.status(201).json({
        id: row.id,
        fileName: row.fileName,
        contentType: row.contentType,
        sizeBytes: row.sizeBytes,
        createdAt: row.createdAt,
      });
    })
  );

  app.get(
    "/api/journal/:id/attachments/:attachmentId",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const entry = await requireEntry(req);
      if (!/^[0-9a-f-]{36}$/i.test(req.params.attachmentId)) {
        throw new DomainError("ATTACHMENT_NOT_FOUND", 404);
      }
      const [row] = await db
        .select()
        .from(journalAttachments)
        .where(
          and(
            eq(journalAttachments.id, req.params.attachmentId),
            eq(journalAttachments.entryId, entry.id)
          )
        );
      if (!row) throw new DomainError("ATTACHMENT_NOT_FOUND", 404);
      const file = await readReceiptImage(row.storageKey);
      if (!file) throw new DomainError("ATTACHMENT_NOT_FOUND", 404);
      res.setHeader("Content-Type", row.contentType);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${row.fileName.replace(/[^\w.\- ]/g, "_")}"`
      );
      res.send(file.buffer);
    })
  );

  app.delete(
    "/api/journal/:id/attachments/:attachmentId",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const userId = userIdOf(req);
      const entry = await requireEntry(req);
      if (!/^[0-9a-f-]{36}$/i.test(req.params.attachmentId)) {
        throw new DomainError("ATTACHMENT_NOT_FOUND", 404);
      }
      const deleted = await db
        .delete(journalAttachments)
        .where(
          and(
            eq(journalAttachments.id, req.params.attachmentId),
            eq(journalAttachments.entryId, entry.id)
          )
        )
        .returning({ id: journalAttachments.id });
      if (deleted.length === 0) throw new DomainError("ATTACHMENT_NOT_FOUND", 404);
      await recordAudit({
        userId,
        companyId: entry.companyId,
        action: "journal.attachment_remove",
        entityType: "journal_entry",
        entityId: entry.id,
        before: { attachmentId: req.params.attachmentId },
        req,
      });
      res.json({ message: "Attachment removed" });
    })
  );

  // ─── Recurring / auto-reversing templates ─────────────────────────────
  async function requireTemplate(req: Request): Promise<JournalTemplate> {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id))
      throw new DomainError("NOT_FOUND", 404, undefined, "Not found");
    const [t] = await db
      .select()
      .from(journalTemplates)
      .where(eq(journalTemplates.id, req.params.id));
    if (!t || !(await storage.hasCompanyAccess(userIdOf(req), t.companyId))) {
      throw new DomainError("NOT_FOUND", 404, undefined, "Not found");
    }
    return t;
  }

  /** Validate template lines/dates with the kernel's rules (422 on bad input). */
  function checkTemplate(
    companyId: string,
    body: Pick<CreateJournalTemplateBody, "lines" | "memo"> & {
      nextRunOn?: string | null;
      endOn?: string | null;
    }
  ) {
    normalizeEntry({
      companyId,
      date: todayIso(),
      status: "draft",
      memo: body.memo ?? null,
      lines: body.lines.map((l) => ({ ...l })),
    });
    const next = body.nextRunOn ? parseLedgerDate(body.nextRunOn, "nextRunOn").iso : null;
    const end = body.endOn ? parseLedgerDate(body.endOn, "endOn").iso : null;
    if (next && end && end < next)
      throw new DomainError("INVALID_END_DATE", 422, undefined, "endOn is before nextRunOn");
    return { next, end };
  }

  app.get(
    "/api/companies/:companyId/journal-templates",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await requireCompanyAccess(req, companyId);
      const rows = await db
        .select()
        .from(journalTemplates)
        .where(eq(journalTemplates.companyId, companyId))
        .orderBy(desc(journalTemplates.createdAt));
      res.json(rows);
    })
  );

  app.post(
    "/api/companies/:companyId/journal-templates",
    authMiddleware,
    requireCustomer,
    strictBody(createJournalTemplateBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      const userId = userIdOf(req);
      await requireCompanyAccess(req, companyId);
      const body: CreateJournalTemplateBody = createJournalTemplateBody.parse(req.body);
      const { next, end } = checkTemplate(companyId, body);
      await assertTemplateControl(companyId, body.lines);
      const [row] = await db
        .insert(journalTemplates)
        .values({
          companyId,
          name: body.name,
          memo: body.memo ?? null,
          lines: body.lines,
          frequency: body.frequency,
          nextRunOn: next ?? todayIso(),
          endOn: end,
          postAs: body.postAs ?? "posted",
          autoReverseDays: body.autoReverseDays ?? null,
          isActive: body.isActive ?? true,
          createdBy: userId,
        })
        .returning();
      await recordAudit({
        userId,
        companyId,
        action: "journal.template_create",
        entityType: "journal_template",
        entityId: row.id,
        after: { name: row.name, frequency: row.frequency },
        req,
      });
      res.status(201).json(row);
    })
  );

  app.patch(
    "/api/journal-templates/:id",
    authMiddleware,
    requireCustomer,
    strictBody(updateJournalTemplateBody),
    asyncHandler(async (req: Request, res: Response) => {
      const t = await requireTemplate(req);
      const body: UpdateJournalTemplateBody = updateJournalTemplateBody.parse(req.body);
      const merged = {
        lines: body.lines ?? (t.lines as CreateJournalTemplateBody["lines"]),
        memo: body.memo !== undefined ? body.memo : t.memo,
        nextRunOn: body.nextRunOn !== undefined ? body.nextRunOn : t.nextRunOn,
        endOn: body.endOn !== undefined ? body.endOn : t.endOn,
      };
      const { next, end } = checkTemplate(t.companyId, merged);
      if (body.lines !== undefined) await assertTemplateControl(t.companyId, body.lines);
      const patch: Partial<JournalTemplate> = {
        updatedAt: new Date(),
        nextRunOn: next,
        endOn: end,
      };
      if (body.name !== undefined) patch.name = body.name;
      if (body.memo !== undefined) patch.memo = body.memo ?? null;
      if (body.lines !== undefined) patch.lines = body.lines;
      if (body.frequency !== undefined) patch.frequency = body.frequency;
      if (body.postAs !== undefined) patch.postAs = body.postAs;
      if (body.autoReverseDays !== undefined) patch.autoReverseDays = body.autoReverseDays ?? null;
      if (body.isActive !== undefined) patch.isActive = body.isActive;
      const [row] = await db
        .update(journalTemplates)
        .set(patch)
        .where(and(eq(journalTemplates.id, t.id), eq(journalTemplates.companyId, t.companyId)))
        .returning();
      res.json(row);
    })
  );

  app.delete(
    "/api/journal-templates/:id",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const t = await requireTemplate(req);
      await db
        .delete(journalTemplates)
        .where(and(eq(journalTemplates.id, t.id), eq(journalTemplates.companyId, t.companyId)));
      await recordAudit({
        userId: userIdOf(req),
        companyId: t.companyId,
        action: "journal.template_delete",
        entityType: "journal_template",
        entityId: t.id,
        before: { name: t.name },
        req,
      });
      res.json({ message: "Template deleted" });
    })
  );

  app.post(
    "/api/journal-templates/:id/run",
    authMiddleware,
    requireCustomer,
    strictBody(runJournalTemplateBody),
    asyncHandler(async (req: Request, res: Response) => {
      const t = await requireTemplate(req);
      const { date: requested } = runJournalTemplateBody.parse(req.body);
      const date = requested ?? t.nextRunOn ?? todayIso();
      const result = await runJournalTemplate(t, date, userIdOf(req));
      res.json({
        id: result.entry.id,
        entryNumber: result.entry.entryNumber,
        status: result.entry.status,
        replayed: result.replayed,
      });
    })
  );
}
