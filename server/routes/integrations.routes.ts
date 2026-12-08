import { filsToNumber } from "../../shared/money";
import { type Express, type Request, type Response } from "express";
import { parsedBody } from "../http/parsed-body";
import { strictBody } from "../http/strict-body";
import {
  sheetsCustomExportBody,
  sheetsExportBody,
  sheetsImportBody,
} from "../../shared/validators/route-bodies";
import { parseIsoDate } from "../../shared/validators/primitives";
import { sql } from "drizzle-orm";
import { db } from "../db";
import { ValidationError, errorCode } from "../errors";
import { claimInvoiceSlot } from "../services/billing/invoice-quota";
import { storage } from "../storage";
import * as googleSheets from "../integrations/googleSheets";
import { sheetIdFromUrl } from "../integrations/sheet-id";
import type { RejectedSheetInvoice } from "../integrations/sheet-invoice-rows";
import { readSheet } from "../integrations/sheet-read";
import {
  isGoogleSheetsSharedCredentialEnabled,
  requireGoogleSheetsEnabled,
} from "../integrations/googleSheetsGate";
import { loadJournalForSheetsExport } from "../services/sheets-journal-export";
import type { LedgerTx } from "../ledger/types";
import { authMiddleware, requireCompanyAccess, requireCustomer } from "../middleware/auth";
import { asyncHandler } from "../middleware/errorHandler";
import { insertWaitlistSchema } from "../../shared/schema";
import { createLogger } from "../config/logger";
import { getCapability } from "../../shared/capabilities";
import { connectorStatuses } from "../services/connectors/oauth";
import { assertPeriodNotLocked, lockPeriodPolicy } from "../services/period-lock.service";

const log = createLogger("integrations");

type SheetImportKind = "invoices" | "expenses";

function sheetImportDate(value: string, kind: SheetImportKind): string {
  const input = value.trim();
  const slashDate = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(input);
  let candidate = input;
  if (slashDate) {
    const [, first, second, year] = slashDate;
    // The invoice importer historically used US slash dates; expenses used day first.
    const [month, day] = kind === "invoices" ? [first, second] : [second, first];
    const fullYear = year.length === 4 ? year : `${Number(year) < 50 ? "20" : "19"}${year}`;
    candidate = `${fullYear}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  }
  const date = parseIsoDate(candidate);
  if (!date) throw new ValidationError("Spreadsheet rows must have valid calendar dates.");
  return date;
}

class SpreadsheetNotFoundError extends Error {}

async function saveSheetImport<Row>(
  input: {
    companyId: string;
    sheetUrl: string;
    spreadsheetId: string;
    dataType: SheetImportKind;
    rows: Row[];
    dateOf: (row: Row) => string;
    /** T-603: called for a row that could not be saved, so the response can report it. */
    onRowFailed?: (row: Row) => void;
  },
  create: (row: Row, date: Date, tx: LedgerTx) => Promise<unknown>
): Promise<number | null> {
  const { companyId, sheetUrl, spreadsheetId, dataType, rows, dateOf, onRowFailed } = input;
  return db
    .transaction(async (tx) => {
      // T-397: serialise claims on one sheet id, so two companies cannot both pass the ownership
      // check and then both record the sheet. The lock is released at COMMIT/ROLLBACK.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"sheets:" + spreadsheetId}))`);
      const owners = await storage.getSpreadsheetOwnerCompanyIds(spreadsheetId, tx);
      if (owners.length > 0 && !owners.includes(companyId)) throw new SpreadsheetNotFoundError();
      await lockPeriodPolicy(tx, companyId, "shared");
      const prepared = rows.map((row) => ({ row, date: sheetImportDate(dateOf(row), dataType) }));
      for (const date of new Set(prepared.map((entry) => entry.date))) {
        await assertPeriodNotLocked(companyId, date, tx);
      }

      let createdCount = 0;
      for (const { row, date } of prepared) {
        try {
          // Keep the import's row-level failure handling without aborting the outer transaction.
          await tx.transaction((rowTx) => create(row, new Date(date), rowTx));
          createdCount++;
        } catch (err) {
          // A plan refusal is not a bad row: it stops the import (and rolls it back) instead of
          // silently skipping the rows the plan does not allow.
          if (["INVOICE_LIMIT_REACHED", "PLAN_REQUIRED"].includes(errorCode(err) ?? "")) throw err;
          log.warn({ dataType }, "Could not save spreadsheet import row");
          onRowFailed?.(row);
        }
      }

      await storage.createIntegrationSync(
        {
          companyId,
          integrationType: "google_sheets",
          syncType: "import",
          dataType,
          status: "completed",
          recordCount: createdCount,
          externalId: spreadsheetId,
          externalUrl: sheetUrl,
        },
        tx
      );
      return createdCount;
    })
    .catch((err) => {
      if (err instanceof SpreadsheetNotFoundError) return null;
      throw err;
    });
}

/** T-381: one 404 for a foreign or unknown sheet, so ids cannot be probed across tenants. */
function spreadsheetNotFound(res: Response) {
  return res.status(404).json({ code: "SPREADSHEET_NOT_FOUND", message: "Spreadsheet not found" });
}

/**
 * Sheets runs on one platform service account, so an id supplied by a caller is only usable for an
 * overwrite when this company's own export history recorded it.
 */
async function companyOwnsSpreadsheet(companyId: string, spreadsheetId: string): Promise<boolean> {
  const syncs = await storage.getIntegrationSyncsByType(companyId, "google_sheets");
  // T-397: only this company's own exports grant write rights. A sheet it merely imported from
  // may belong to another tenant, so an import row never authorises an overwrite.
  return syncs.some((sync) => sync.syncType === "export" && sync.externalId === spreadsheetId);
}

/** An import may read a sheet nobody recorded (the user's own), never one another company recorded. */
async function spreadsheetBelongsToOtherCompany(
  companyId: string,
  spreadsheetId: string
): Promise<boolean> {
  const owners = await storage.getSpreadsheetOwnerCompanyIds(spreadsheetId);
  return owners.length > 0 && !owners.includes(companyId);
}

export function registerIntegrationRoutes(app: Express) {
  // =====================================
  // Waitlist Routes (Public)
  // =====================================

  app.post(
    "/api/waitlist",
    asyncHandler(async (req: Request, res: Response) => {
      const validated = insertWaitlistSchema.parse(req.body);

      // Check if email already exists
      const existing = await storage.getWaitlistByEmail(validated.email);
      if (existing) {
        return res.status(400).json({
          code: "WAITLIST_EMAIL_EXISTS",
          message: "Email already registered for waitlist",
        });
      }

      const entry = await storage.createWaitlistEntry(validated);

      res.json({
        message: "Successfully added to waitlist!",
        email: entry.email,
      });
    })
  );

  // =====================================
  // Integration Routes
  // =====================================

  // T-338: the connector uses one platform credential, so it is off unless the operator opts in.
  app.use("/api/integrations/google-sheets", requireGoogleSheetsEnabled);

  // Get integration status (R19-09): only integrations with code behind them, each with an
  // honest status. Accounting / POS connectors report `requires_external` until their
  // provider app is registered; their data comes in through the CSV migration import.
  app.get(
    "/api/integrations/status",
    authMiddleware,
    asyncHandler(async (_req: Request, res: Response) => {
      const googleSheetsEnabled = isGoogleSheetsSharedCredentialEnabled();
      const googleSheetsConnected = googleSheetsEnabled
        ? await googleSheets.isGoogleSheetsConnected()
        : false;
      res.json({
        googleSheets: {
          connected: googleSheetsConnected,
          available: googleSheetsEnabled,
          name: "Google Sheets",
          description: "Export financial data to spreadsheets",
        },
        ecommerce: (["shopify", "stripe_payouts"] as const).map((id) => {
          const cap = getCapability(id);
          return {
            id,
            label: cap.label,
            // Per-merchant credentials: the platform app registration is optional.
            status: "available_with_merchant_credentials",
            platformCapability: cap.status,
          };
        }),
        connectors: connectorStatuses(),
        migrationImport: {
          status: "live",
          sources: ["xero", "quickbooks", "zoho", "wafeq", "generic"],
        },
      });
    })
  );

  // Get sync history
  app.get(
    "/api/integrations/sync-history",
    authMiddleware,
    requireCompanyAccess("query"),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, integrationType } = req.query;
      if (!companyId) {
        return res
          .status(400)
          .json({ code: "COMPANY_ID_REQUIRED", message: "Company ID required" });
      }

      let syncs;
      if (integrationType) {
        syncs = await storage.getIntegrationSyncsByType(
          companyId as string,
          integrationType as string
        );
      } else {
        syncs = await storage.getIntegrationSyncsByCompanyId(companyId as string);
      }

      res.json(syncs);
    })
  );

  // Export invoices to Google Sheets
  // Customer-only: Export invoices to Google Sheets
  app.post(
    "/api/integrations/google-sheets/export/invoices",
    authMiddleware,
    requireCustomer,
    requireCompanyAccess("body"),
    strictBody(sheetsExportBody, { allowServerOwned: ["companyId"] }),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, spreadsheetId } = parsedBody<{
        companyId: string;
        spreadsheetId?: string;
      }>(req);
      if (!companyId) {
        return res
          .status(400)
          .json({ code: "COMPANY_ID_REQUIRED", message: "Company ID required" });
      }

      if (spreadsheetId && !(await companyOwnsSpreadsheet(companyId, spreadsheetId))) {
        return spreadsheetNotFound(res);
      }

      const isConnected = await googleSheets.isGoogleSheetsConnected();
      if (!isConnected) {
        return res
          .status(400)
          .json({ code: "GOOGLE_SHEETS_NOT_CONNECTED", message: "Google Sheets not connected" });
      }

      // Fetch invoices
      const invoices = await storage.getInvoicesByCompanyId(companyId);

      // Export to sheet
      const result = await googleSheets.exportInvoicesToSheet(invoices, spreadsheetId);

      // Log the sync
      await storage.createIntegrationSync({
        companyId,
        integrationType: "google_sheets",
        syncType: "export",
        dataType: "invoices",
        status: "completed",
        recordCount: invoices.length,
        externalId: result.spreadsheetId,
        externalUrl: result.url,
      });

      res.json({
        message: "Invoices exported successfully",
        ...result,
        recordCount: invoices.length,
      });
    })
  );

  // Export expenses to Google Sheets
  // Customer-only: Export expenses to Google Sheets
  app.post(
    "/api/integrations/google-sheets/export/expenses",
    authMiddleware,
    requireCustomer,
    requireCompanyAccess("body"),
    strictBody(sheetsExportBody, { allowServerOwned: ["companyId"] }),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, spreadsheetId } = parsedBody<{
        companyId: string;
        spreadsheetId?: string;
      }>(req);
      if (!companyId) {
        return res
          .status(400)
          .json({ code: "COMPANY_ID_REQUIRED", message: "Company ID required" });
      }

      if (spreadsheetId && !(await companyOwnsSpreadsheet(companyId, spreadsheetId))) {
        return spreadsheetNotFound(res);
      }

      const isConnected = await googleSheets.isGoogleSheetsConnected();
      if (!isConnected) {
        return res
          .status(400)
          .json({ code: "GOOGLE_SHEETS_NOT_CONNECTED", message: "Google Sheets not connected" });
      }

      // Fetch receipts/expenses
      const expenses = await storage.getReceiptsByCompanyId(companyId);

      // Export to sheet
      const result = await googleSheets.exportExpensesToSheet(expenses, spreadsheetId);

      // Log the sync
      await storage.createIntegrationSync({
        companyId,
        integrationType: "google_sheets",
        syncType: "export",
        dataType: "expenses",
        status: "completed",
        recordCount: expenses.length,
        externalId: result.spreadsheetId,
        externalUrl: result.url,
      });

      res.json({
        message: "Expenses exported successfully",
        ...result,
        recordCount: expenses.length,
      });
    })
  );

  // Export journal entries to Google Sheets
  // Customer-only: Export journal entries to Google Sheets
  app.post(
    "/api/integrations/google-sheets/export/journal-entries",
    authMiddleware,
    requireCustomer,
    requireCompanyAccess("body"),
    strictBody(sheetsExportBody, { allowServerOwned: ["companyId"] }),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, spreadsheetId } = parsedBody<{
        companyId: string;
        spreadsheetId?: string;
      }>(req);
      if (!companyId) {
        return res
          .status(400)
          .json({ code: "COMPANY_ID_REQUIRED", message: "Company ID required" });
      }

      if (spreadsheetId && !(await companyOwnsSpreadsheet(companyId, spreadsheetId))) {
        return spreadsheetNotFound(res);
      }

      const isConnected = await googleSheets.isGoogleSheetsConnected();
      if (!isConnected) {
        return res
          .status(400)
          .json({ code: "GOOGLE_SHEETS_NOT_CONNECTED", message: "Google Sheets not connected" });
      }

      // Bounded keyset pages with a line cap (T-209); 422 SHEETS_EXPORT_TOO_LARGE above it.
      const accounts = await storage.getAccountsByCompanyId(companyId);
      const { entries, linesByEntryId } = await loadJournalForSheetsExport(companyId);
      const accountById = new Map(accounts.map((a) => [a.id, a]));

      const enrichedEntries = entries.map((entry, index) => ({
        entryNumber: index + 1,
        date: entry.date instanceof Date ? entry.date.toISOString().split("T")[0] : entry.date,
        description: entry.memo || "",
        lines: (linesByEntryId.get(entry.id) ?? []).map((line) => ({
          accountName: accountById.get(line.accountId)?.nameEn || "",
          debit: line.debit,
          credit: line.credit,
        })),
      }));

      // Export to sheet
      const result = await googleSheets.exportJournalEntriesToSheet(enrichedEntries, spreadsheetId);

      // Log the sync
      await storage.createIntegrationSync({
        companyId,
        integrationType: "google_sheets",
        syncType: "export",
        dataType: "journal_entries",
        status: "completed",
        recordCount: entries.length,
        externalId: result.spreadsheetId,
        externalUrl: result.url,
      });

      res.json({
        message: "Journal entries exported successfully",
        ...result,
        recordCount: entries.length,
      });
    })
  );

  // Export chart of accounts to Google Sheets
  // Customer-only: Export chart of accounts to Google Sheets
  app.post(
    "/api/integrations/google-sheets/export/chart-of-accounts",
    authMiddleware,
    requireCustomer,
    requireCompanyAccess("body"),
    strictBody(sheetsExportBody, { allowServerOwned: ["companyId"] }),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, spreadsheetId } = parsedBody<{
        companyId: string;
        spreadsheetId?: string;
      }>(req);
      if (!companyId) {
        return res
          .status(400)
          .json({ code: "COMPANY_ID_REQUIRED", message: "Company ID required" });
      }

      if (spreadsheetId && !(await companyOwnsSpreadsheet(companyId, spreadsheetId))) {
        return spreadsheetNotFound(res);
      }

      const isConnected = await googleSheets.isGoogleSheetsConnected();
      if (!isConnected) {
        return res
          .status(400)
          .json({ code: "GOOGLE_SHEETS_NOT_CONNECTED", message: "Google Sheets not connected" });
      }

      // Fetch accounts
      const accounts = await storage.getAccountsByCompanyId(companyId);

      // Export to sheet
      const result = await googleSheets.exportChartOfAccountsToSheet(accounts, spreadsheetId);

      // Log the sync
      await storage.createIntegrationSync({
        companyId,
        integrationType: "google_sheets",
        syncType: "export",
        dataType: "chart_of_accounts",
        status: "completed",
        recordCount: accounts.length,
        externalId: result.spreadsheetId,
        externalUrl: result.url,
      });

      res.json({
        message: "Chart of Accounts exported successfully",
        ...result,
        recordCount: accounts.length,
      });
    })
  );

  // Import invoices from Google Sheets
  app.post(
    "/api/integrations/google-sheets/import/invoices",
    authMiddleware,
    requireCompanyAccess("body"),
    strictBody(sheetsImportBody, { allowServerOwned: ["companyId"] }),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, sheetUrl } = parsedBody<{ companyId: string; sheetUrl: string }>(req);
      if (!companyId || !sheetUrl) {
        return res
          .status(400)
          .json({ code: "SHEET_URL_REQUIRED", message: "Company ID and sheet URL required" });
      }

      const isConnected = await googleSheets.isGoogleSheetsConnected();
      if (!isConnected) {
        return res
          .status(400)
          .json({ code: "GOOGLE_SHEETS_NOT_CONNECTED", message: "Google Sheets not connected" });
      }

      // Extract spreadsheet ID from URL
      const spreadsheetId = sheetIdFromUrl(sheetUrl);
      if (!spreadsheetId) {
        return res
          .status(400)
          .json({ code: "INVALID_SHEETS_URL", message: "Invalid Google Sheets URL" });
      }

      if (await spreadsheetBelongsToOtherCompany(companyId, spreadsheetId)) {
        return spreadsheetNotFound(res);
      }

      // Import invoices from sheet
      const parsed = await readSheet(() => googleSheets.importInvoicesFromSheet(spreadsheetId), {
        operation: "import-invoices",
        spreadsheetId,
      });
      if (!parsed) return spreadsheetNotFound(res);
      const { invoices, rejected: parseRejected } = parsed;
      const saveFailures: RejectedSheetInvoice[] = [];

      const createdCount = await saveSheetImport(
        {
          companyId,
          sheetUrl,
          spreadsheetId,
          dataType: "invoices",
          rows: invoices,
          dateOf: (row) => row.issueDate,
          onRowFailed: (row) =>
            saveFailures.push({
              rowNumber: row.rowNumber,
              invoiceNumber: row.invoiceNumber,
              error: "Invoice could not be saved (for example a duplicate invoice number)",
            }),
        },
        async (invoiceData, date, tx) => {
          // A1: invoices created through the connector count against the plan allowance.
          await claimInvoiceSlot(tx, companyId);
          return storage.createInvoice(
            {
              companyId,
              number: invoiceData.invoiceNumber,
              customerName: invoiceData.customerName,
              customerTrn: invoiceData.customerTrn,
              date,
              subtotal: filsToNumber(invoiceData.subtotalFils),
              vatAmount: filsToNumber(invoiceData.vatFils),
              total: filsToNumber(invoiceData.totalFils),
              // T-588: always a draft, whatever the sheet's status column says. Issuing it later
              // posts the ledger entry through the normal invoice flow.
              status: "draft",
            },
            tx
          );
        }
      );

      if (createdCount === null) return spreadsheetNotFound(res);

      res.json({
        message: "Invoices imported successfully",
        recordCount: createdCount,
        status: "draft",
        rejected: [...parseRejected, ...saveFailures].sort((a, b) => a.rowNumber - b.rowNumber),
      });
    })
  );

  // Import expenses from Google Sheets
  app.post(
    "/api/integrations/google-sheets/import/expenses",
    authMiddleware,
    requireCompanyAccess("body"),
    strictBody(sheetsImportBody, { allowServerOwned: ["companyId"] }),
    asyncHandler(async (req: Request, res: Response) => {
      const userId = req.user?.id;
      const { companyId, sheetUrl } = parsedBody<{ companyId: string; sheetUrl: string }>(req);
      if (!companyId || !sheetUrl || !userId) {
        return res.status(400).json({
          code: "SHEET_URL_REQUIRED",
          message: "Company ID, sheet URL, and user authentication required",
        });
      }

      const isConnected = await googleSheets.isGoogleSheetsConnected();
      if (!isConnected) {
        return res
          .status(400)
          .json({ code: "GOOGLE_SHEETS_NOT_CONNECTED", message: "Google Sheets not connected" });
      }

      // Extract spreadsheet ID from URL
      const spreadsheetId = sheetIdFromUrl(sheetUrl);
      if (!spreadsheetId) {
        return res
          .status(400)
          .json({ code: "INVALID_SHEETS_URL", message: "Invalid Google Sheets URL" });
      }

      if (await spreadsheetBelongsToOtherCompany(companyId, spreadsheetId)) {
        return spreadsheetNotFound(res);
      }

      // Import expenses from sheet
      const parsedExpenses = await readSheet(
        () => googleSheets.importExpensesFromSheet(spreadsheetId),
        {
          operation: "import-expenses",
          spreadsheetId,
        }
      );
      if (!parsedExpenses) return spreadsheetNotFound(res);
      const { expenses, rejected } = parsedExpenses;

      const createdCount = await saveSheetImport(
        {
          companyId,
          sheetUrl,
          spreadsheetId,
          dataType: "expenses",
          rows: expenses,
          dateOf: (row) => row.date,
        },
        (expenseData, date, tx) =>
          storage.createReceipt(
            {
              companyId,
              date,
              merchant: expenseData.merchant,
              category: expenseData.category,
              amount: expenseData.amount,
              vatAmount: expenseData.vatAmount,
              uploadedBy: userId,
              posted: false,
              currency: "AED",
            },
            tx
          )
      );

      if (createdCount === null) return spreadsheetNotFound(res);

      res.json({
        message: "Expenses imported successfully",
        recordCount: createdCount,
        rejected,
      });
    })
  );

  // Custom export to Google Sheets (for filtered/custom data from frontend)
  // Customer-only: Custom export to Google Sheets
  app.post(
    "/api/integrations/google-sheets/export/custom",
    authMiddleware,
    requireCustomer,
    requireCompanyAccess("body"),
    strictBody(sheetsCustomExportBody, { allowServerOwned: ["companyId"] }),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, title, sheets } = parsedBody<{
        companyId: string;
        title: string;
        sheets: Array<{ name: string; headers: string[]; rows: (string | number | null)[][] }>;
      }>(req);
      if (!companyId || !title || !sheets) {
        return res.status(400).json({
          code: "SHEETS_EXPORT_INPUT_REQUIRED",
          message: "Company ID, title, and sheets data required",
        });
      }

      const isConnected = await googleSheets.isGoogleSheetsConnected();
      if (!isConnected) {
        return res
          .status(400)
          .json({ code: "GOOGLE_SHEETS_NOT_CONNECTED", message: "Google Sheets not connected" });
      }

      // Export custom data to sheet
      const result = await googleSheets.exportCustomDataToSheet(title, sheets);

      // Log the sync
      await storage.createIntegrationSync({
        companyId,
        integrationType: "google_sheets",
        syncType: "export",
        dataType: "custom",
        status: "completed",
        recordCount: sheets.reduce(
          (total: number, sheet: { rows?: unknown[] }) => total + (sheet.rows?.length || 0),
          0
        ),
        externalId: result.spreadsheetId,
        externalUrl: result.url,
      });

      res.json({
        message: "Data exported successfully",
        ...result,
      });
    })
  );
}
