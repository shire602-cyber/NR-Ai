// DatabaseStorage part: Chart of accounts, journal entries and journal lines (legacy adapter over server/ledger).
// Domain classes are chained with `extends` and composed into DatabaseStorage in
// server/storage.ts (R20-09); import `storage` from "./storage", not these classes.

import {
  accounts,
  journalEntries,
  journalLines,
  type Account,
  type InsertAccount,
  type InsertJournalEntry,
  type InsertJournalLine,
  type JournalEntry,
  type JournalLine,
} from "@shared/schema";
import { db, type AppDatabase } from "../db";
import { and, desc, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { BankCashCandidateEntry } from "./types";
import { createJournalEntryCompat } from "../ledger/legacy";
import { previewEntryNumber } from "../ledger/numbering";
import { ReportDeliveryStorage } from "./report-delivery";
import { accountTotals, naturalBalance } from "../reporting/ledger-query";
import { uaeToday } from "../reporting/dates";
import { accountLedger, type AccountLedgerOptions } from "../reporting/account-ledger";

/**
 * One bind parameter for a whole list: a Postgres array literal, compared with `= ANY($n::type[])`.
 * Drizzle's `inArray` binds each element separately and Postgres allows at most 65,535 binds.
 * Elements are integers or uuids and the value is a bound parameter, never spliced into the SQL.
 */
function pgArrayLiteral(values: Array<string | number>): string {
  return `{${values.join(",")}}`;
}

export class LedgerStorage extends ReportDeliveryStorage {
  // Accounts
  async getAccount(id: string, companyId: string): Promise<Account | undefined> {
    const [account] = await db
      .select()
      .from(accounts)
      .where(and(eq(accounts.id, id), eq(accounts.companyId, companyId)));
    return account || undefined;
  }

  async getAccountsByCompanyId(companyId: string): Promise<Account[]> {
    return await db.select().from(accounts).where(eq(accounts.companyId, companyId));
  }

  async createAccount(insertAccount: InsertAccount): Promise<Account> {
    const [account] = await db.insert(accounts).values(insertAccount).returning();
    return account;
  }

  async updateAccount(id: string, companyId: string, data: Partial<Account>): Promise<Account> {
    const [account] = await db
      .update(accounts)
      .set(data)
      .where(and(eq(accounts.id, id), eq(accounts.companyId, companyId)))
      .returning();
    if (!account) {
      throw new Error("Account not found");
    }
    return account;
  }

  async deleteAccount(id: string, companyId: string): Promise<void> {
    await db.delete(accounts).where(and(eq(accounts.id, id), eq(accounts.companyId, companyId)));
  }

  async archiveAccountForCompany(id: string, companyId: string): Promise<Account> {
    const [account] = await db
      .update(accounts)
      .set({ isArchived: true, isActive: false, updatedAt: new Date() })
      .where(
        and(
          eq(accounts.id, id),
          eq(accounts.companyId, companyId),
          eq(accounts.isSystemAccount, false)
        )
      )
      .returning();
    if (!account) {
      throw new Error("Account not found or is a system account");
    }
    return account;
  }

  async archiveAccount(id: string): Promise<Account> {
    const [account] = await db
      .update(accounts)
      .set({ isArchived: true, isActive: false, updatedAt: new Date() })
      .where(and(eq(accounts.id, id), eq(accounts.isSystemAccount, false)))
      .returning();
    if (!account) {
      throw new Error("Account not found or is a system account");
    }
    return account;
  }

  async getAccountByCode(companyId: string, code: string): Promise<Account | undefined> {
    const [account] = await db
      .select()
      .from(accounts)
      .where(and(eq(accounts.companyId, companyId), eq(accounts.code, code)));
    return account || undefined;
  }

  async getVatAccounts(companyId: string): Promise<Account[]> {
    return await db
      .select()
      .from(accounts)
      .where(and(eq(accounts.companyId, companyId), eq(accounts.isVatAccount, true)));
  }

  async createBulkAccounts(
    accountsData: InsertAccount[],
    tx?: Pick<AppDatabase, "insert">
  ): Promise<Account[]> {
    if (accountsData.length === 0) return [];
    if (!tx) return db.transaction((conn) => this.createBulkAccounts(accountsData, conn));
    const expectedCount = accountsData.length;
    const inserted = await tx
      .insert(accounts)
      .values(accountsData)
      .onConflictDoNothing()
      .returning();
    if (inserted.length < expectedCount) {
      throw new Error(
        `PARTIAL_INSERT: Only ${inserted.length}/${expectedCount} accounts were created. Some accounts already exist.`
      );
    }
    return inserted;
  }

  async companyHasAccounts(
    companyId: string,
    conn: Pick<AppDatabase, "select"> = db
  ): Promise<boolean> {
    const existingAccounts = await conn
      .select({ id: accounts.id })
      .from(accounts)
      .where(eq(accounts.companyId, companyId))
      .limit(1);
    return existingAccounts.length > 0;
  }

  async accountHasTransactions(accountId: string): Promise<boolean> {
    const lines = await db
      .select()
      .from(journalLines)
      .where(eq(journalLines.accountId, accountId))
      .limit(1);
    return lines.length > 0;
  }

  /**
   * T-567 / T-600: grouped SQL aggregates through the reporting kernel (posted entries, UAE-date
   * bounds, closing entries excluded). Aligned with `trialBalance` (server/reporting/statements.ts):
   * asset / liability / equity accounts carry their CUMULATIVE totals through `to` (`from` is
   * ignored for them, so an opening balance before `from` still shows); income / expense accounts
   * carry the [from, to] activity only. `to` defaults to today's UAE date, so post-dated entries
   * never count. balance, debitTotal and creditTotal all come from the same totals map for the
   * account's type. Amounts stay in dirhams for the existing response shape.
   */
  async getAccountsWithBalances(
    companyId: string,
    dateRange?: { from: string | null; to: string | null }
  ) {
    const to = dateRange?.to ?? uaeToday();
    const from = dateRange?.from ?? null;
    const [accountsList, cumulative, period] = await Promise.all([
      db.select().from(accounts).where(eq(accounts.companyId, companyId)),
      accountTotals(companyId, { to }),
      from ? accountTotals(companyId, { from, to }) : Promise.resolve(null),
    ]);
    return accountsList.map((account) => {
      const isBs =
        account.type === "asset" || account.type === "liability" || account.type === "equity";
      const t = (isBs ? cumulative : (period ?? cumulative)).get(account.id);
      return {
        account,
        balance: naturalBalance(account.type, t) / 100,
        debitTotal: (t?.debit ?? 0) / 100,
        creditTotal: (t?.credit ?? 0) / 100,
      };
    });
  }

  /**
   * T-461: delegates to server/reporting/account-ledger.ts (SQL totals, UAE-date bounds, windowed
   * running balance). The account is resolved by id only; tenant scoping is the caller's job (the
   * accounts.routes ledger handler resolves it against the user's companies first).
   */
  async getAccountLedger(accountId: string, options?: AccountLedgerOptions) {
    const [account] = await db.select().from(accounts).where(eq(accounts.id, accountId));
    if (!account) {
      throw new Error("Account not found");
    }
    const ledger = await accountLedger(account.companyId, accountId, options);
    return { ...ledger, account };
  }

  // Journal Entries
  /** Unscoped lookup — caller MUST authorise via hasCompanyAccess. */
  async getJournalEntryById(id: string): Promise<JournalEntry | undefined> {
    const [entry] = await db.select().from(journalEntries).where(eq(journalEntries.id, id));
    return entry || undefined;
  }

  async getJournalEntry(id: string, companyId: string): Promise<JournalEntry | undefined> {
    const [entry] = await db
      .select()
      .from(journalEntries)
      .where(and(eq(journalEntries.id, id), eq(journalEntries.companyId, companyId)));
    return entry || undefined;
  }

  async getJournalEntriesByCompanyId(
    companyId: string,
    opts?: { limit?: number; offset?: number; before?: { date: Date; id: string } }
  ): Promise<JournalEntry[]> {
    // S3: optional pagination. Default (no opts) returns all rows — the many
    // internal callers (financial statements, reports, CT) rely on the full set;
    // the list endpoint passes {limit, offset} or a keyset cursor `before`
    // (date desc, id desc) to cap the payload.
    const where = opts?.before
      ? and(
          eq(journalEntries.companyId, companyId),
          or(
            lt(journalEntries.date, opts.before.date),
            and(eq(journalEntries.date, opts.before.date), lt(journalEntries.id, opts.before.id))
          )
        )
      : eq(journalEntries.companyId, companyId);
    let q = db
      .select()
      .from(journalEntries)
      .where(where)
      .orderBy(desc(journalEntries.date), desc(journalEntries.id))
      .$dynamic();
    if (opts?.limit != null) q = q.limit(opts.limit);
    if (opts?.offset != null) q = q.offset(opts.offset);
    return await q;
  }

  /**
   * T-120: bounded candidate pool for bank auto-reconcile. One row per (posted, live entry,
   * account) whose net on one of `accountIds` is non-zero, has an absolute value in
   * `absFils`, and which no active/pending bank match already claims. Aggregated in SQL, so the
   * company's other entries and lines never reach Node. Net is integer fils (debit - credit).
   */
  async getBankCashCandidateEntries(
    companyId: string,
    accountIds: string[],
    absFils: number[]
  ): Promise<BankCashCandidateEntry[]> {
    if (accountIds.length === 0 || absFils.length === 0) return [];
    const net = sql<string>`SUM(ROUND(${journalLines.debit} * 100) - ROUND(${journalLines.credit} * 100))`;
    const rows = await db
      .select({
        entryId: journalEntries.id,
        accountId: journalLines.accountId,
        date: journalEntries.date,
        memo: journalEntries.memo,
        entryNumber: journalEntries.entryNumber,
        net: net.as("net"),
      })
      .from(journalEntries)
      .innerJoin(journalLines, eq(journalLines.entryId, journalEntries.id))
      .where(
        and(
          eq(journalEntries.companyId, companyId),
          eq(journalEntries.status, "posted"),
          isNull(journalEntries.reversedByEntryId),
          ne(journalEntries.entryKind, "reversal"),
          sql`${journalLines.accountId} = ANY(${pgArrayLiteral(accountIds)}::uuid[])`,
          sql`NOT EXISTS (SELECT 1 FROM bank_transaction_matches m
                WHERE m.company_id = ${companyId} AND m.journal_entry_id = ${journalEntries.id}
                  AND m.status IN ('active', 'pending'))`
        )
      )
      .groupBy(
        journalEntries.id,
        journalLines.accountId,
        journalEntries.date,
        journalEntries.memo,
        journalEntries.entryNumber
      )
      .having(
        and(sql`${net} <> 0`, sql`ABS(${net})::bigint = ANY(${pgArrayLiteral(absFils)}::bigint[])`)
      )
      .orderBy(journalEntries.date, journalEntries.id, journalLines.accountId);
    return rows.map((r) => ({
      entryId: r.entryId,
      accountId: r.accountId,
      date: r.date,
      memo: r.memo,
      entryNumber: r.entryNumber,
      netFils: Number(r.net),
    }));
  }

  async createJournalEntry(
    insertEntry: InsertJournalEntry & { postedAt?: Date | null; updatedAt?: Date | null },
    lines: Array<Omit<InsertJournalLine, "entryId">>
  ): Promise<JournalEntry> {
    // W2-A: thin wrapper over the ledger kernel (server/ledger). Exact fils
    // balance, account/cost-centre/period guards and in-transaction numbering
    // (pg_advisory_xact_lock) for every existing caller. Any caller-supplied
    // entryNumber is ignored; the number is allocated at insert time.
    return createJournalEntryCompat(insertEntry, lines);
  }

  async generateEntryNumber(companyId: string, date: Date): Promise<string> {
    // R14-06: lock-free preview only. The old session-level advisory lock
    // (lock and unlock could run on different pooled connections) leaked and
    // blocked every later posting for that company/day. The real number is
    // allocated inside the posting transaction by server/ledger/numbering.ts.
    return previewEntryNumber(db, companyId, date);
  }

  // Journal Lines
  async getJournalLinesByEntryId(entryId: string): Promise<JournalLine[]> {
    return await db.select().from(journalLines).where(eq(journalLines.entryId, entryId));
  }

  async getJournalLinesByEntryIds(entryIds: string[]): Promise<JournalLine[]> {
    if (entryIds.length === 0) return [];
    return await db.select().from(journalLines).where(inArray(journalLines.entryId, entryIds));
  }

  /**
   * Creates a journal entry plus balanced lines in one call: generates the
   * entry number atomically, then delegates to createJournalEntry (which
   * validates balance and wraps everything in a transaction). Used by
   * document flows (credit notes, etc.) that post entries as a side effect.
   */
  async createJournalEntryWithLines(
    companyId: string,
    date: Date,
    entryData: Partial<InsertJournalEntry> & { createdBy: string; postedBy?: string | null },
    lines: Array<Omit<InsertJournalLine, "entryId">>
  ): Promise<{ entry: JournalEntry }> {
    const entryNumber = await this.generateEntryNumber(companyId, date);
    const isPosting = (entryData.status ?? "posted") === "posted";
    const entry = await this.createJournalEntry(
      {
        ...entryData,
        companyId,
        date,
        entryNumber,
        status: isPosting ? "posted" : "draft",
        source: entryData.source || "manual",
        sourceId: entryData.sourceId || null,
        createdBy: entryData.createdBy,
        postedBy: isPosting ? (entryData.postedBy ?? entryData.createdBy) : null,
        postedAt: isPosting ? new Date() : null,
      } as InsertJournalEntry & { postedAt?: Date | null },
      lines
    );
    return { entry };
  }
}
