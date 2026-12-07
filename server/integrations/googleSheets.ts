// Google Sheets Integration for BookKeep AI
// Supports two authentication modes:
//   1. Google Service Account (GOOGLE_SERVICE_ACCOUNT_EMAIL + GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY)
//   2. OAuth2 with refresh token (GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET + GOOGLE_REFRESH_TOKEN)

import { google, sheets_v4 } from "googleapis";
import type { JWT, OAuth2Client } from "google-auth-library";
import { createLogger } from "../config/logger";
import { errorMessage } from "../errors";
import { parseSheetAmount, parseSheetInvoiceRows } from "./sheet-invoice-rows";
import { fromFils } from "@shared/money";

const logger = createLogger("google-sheets");

// ---------------------------------------------------------------------------
// Authentication helpers
// ---------------------------------------------------------------------------

/**
 * Determine which credential set is available and return an authenticated
 * Google Auth client.  Service-account credentials take priority because they
 * do not expire in the same way as user OAuth tokens.
 */
function getAuthClient(): JWT | OAuth2Client {
  // --- Service Account path ---
  const saEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const saKey = process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY;

  if (saEmail && saKey) {
    // The private key in env vars typically has literal "\n" – convert to real newlines.
    const formattedKey = saKey.replace(/\\n/g, "\n");

    const jwtClient = new google.auth.JWT(saEmail, undefined, formattedKey, [
      "https://www.googleapis.com/auth/spreadsheets",
      "https://www.googleapis.com/auth/drive.file",
    ]);

    return jwtClient;
  }

  // --- OAuth2 refresh-token path ---
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const refreshToken = process.env.GOOGLE_REFRESH_TOKEN;

  if (clientId && clientSecret && refreshToken) {
    const oauth2Client = new google.auth.OAuth2(clientId, clientSecret);
    oauth2Client.setCredentials({ refresh_token: refreshToken });
    return oauth2Client;
  }

  throw new Error(
    "Google Sheets credentials not configured. " +
      "Provide either GOOGLE_SERVICE_ACCOUNT_EMAIL + GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY, " +
      "or GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET + GOOGLE_REFRESH_TOKEN."
  );
}

// ---------------------------------------------------------------------------
// Core client helpers
// ---------------------------------------------------------------------------

export async function getGoogleSheetsClient(): Promise<sheets_v4.Sheets> {
  const auth = getAuthClient();

  // For JWT (service account) we need to authorize once to obtain a token.
  if ("authorize" in auth) {
    await (auth as JWT).authorize();
  }

  return google.sheets({ version: "v4", auth });
}

export async function isGoogleSheetsConnected(): Promise<boolean> {
  try {
    const sheets = await getGoogleSheetsClient();
    // Make a lightweight call to verify the credentials are valid.
    await sheets.spreadsheets
      .create({
        requestBody: { properties: { title: "__connection_test__" } },
        fields: "spreadsheetId",
      })
      .then(async (res) => {
        // Clean up the test spreadsheet silently.
        const auth = getAuthClient();
        if ("authorize" in auth) await (auth as JWT).authorize();
        const drive = google.drive({ version: "v3", auth });
        if (res.data.spreadsheetId) {
          await drive.files.delete({ fileId: res.data.spreadsheetId }).catch(() => {});
        }
      });
    return true;
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "Google Sheets connection check failed");
    return false;
  }
}

// ---------------------------------------------------------------------------
// Spreadsheet CRUD
// ---------------------------------------------------------------------------

// Create a new spreadsheet
export async function createSpreadsheet(title: string): Promise<string> {
  const sheets = await getGoogleSheetsClient();

  const response = await sheets.spreadsheets.create({
    requestBody: {
      properties: {
        title,
      },
    },
  });

  return response.data.spreadsheetId || "";
}

// Export data to a spreadsheet
/** Text cells that start with one of these run as formulas under USER_ENTERED. */
const FORMULA_TRIGGER = /^[=+\-@\t\r]/;
/** A plain negative decimal ("-5.00", from toFixed) stays a number, not escaped. */
const NEGATIVE_NUMBER = /^-\d+(\.\d+)?$/;

/** T-657: neutralise spreadsheet formula injection. Numbers and non-strings pass through. */
export function escapeSheetCell(cell: unknown): unknown {
  if (typeof cell !== "string") return cell;
  if (!FORMULA_TRIGGER.test(cell) || NEGATIVE_NUMBER.test(cell)) return cell;
  return `'${cell}`;
}

export function escapeSheetRows(data: ReadonlyArray<ReadonlyArray<unknown>>): unknown[][] {
  return data.map((row) => row.map(escapeSheetCell));
}

export async function exportToSheet(
  spreadsheetId: string,
  sheetName: string,
  data: ReadonlyArray<ReadonlyArray<unknown>>
): Promise<void> {
  const sheets = await getGoogleSheetsClient();

  // First, try to add a new sheet with this name
  try {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            addSheet: {
              properties: {
                title: sheetName,
              },
            },
          },
        ],
      },
    });
  } catch (error: unknown) {
    // Sheet might already exist, that's fine
    if (!errorMessage(error)?.includes("already exists")) {
      logger.info({ err: errorMessage(error) }, "Google Sheets sheet may already exist");
    }
  }

  // Clear existing data and write new data
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `${sheetName}!A1`,
    valueInputOption: "USER_ENTERED",
    requestBody: {
      values: escapeSheetRows(data),
    },
  });
}

// Read data from a spreadsheet
/** Text of a sheet cell (`cell?.toString() ?? ""`). */
function cellText(cell: unknown): string {
  return cell === null || cell === undefined ? "" : String(cell);
}

/**
 * T-656: an unformatted "5%" cell arrives as 0.05. Re-read the range as display text and, where a
 * numeric cell displays with a trailing "%", put the display text back so the amount parser
 * rejects it (a percentage is not a money amount).
 */
export function overlayPercentCells(
  raw: ReadonlyArray<ReadonlyArray<unknown>>,
  formatted: ReadonlyArray<ReadonlyArray<unknown>>
): unknown[][] {
  return raw.map((row, r) =>
    row.map((cell, c) => {
      const shown = formatted[r]?.[c];
      return typeof cell === "number" && typeof shown === "string" && shown.trim().endsWith("%")
        ? shown
        : cell;
    })
  );
}

async function readAmountsFromSheet(spreadsheetId: string, range: string): Promise<unknown[][]> {
  const raw = await readFromSheet(spreadsheetId, range);
  const sheets = await getGoogleSheetsClient();
  const shown = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range,
    valueRenderOption: "FORMATTED_VALUE",
  });
  return overlayPercentCells(raw, shown.data.values || []);
}

export async function readFromSheet(spreadsheetId: string, range: string): Promise<unknown[][]> {
  const sheets = await getGoogleSheetsClient();

  const response = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range,
    // T-656: raw numbers (not "1,234.50" / "AED 100" display text); dates stay strings.
    valueRenderOption: "UNFORMATTED_VALUE",
    dateTimeRenderOption: "FORMATTED_STRING",
  });

  return response.data.values || [];
}

// List all spreadsheets accessible by the authenticated user / service account
export async function listSpreadsheets(): Promise<{ id: string; name: string }[]> {
  const auth = getAuthClient();
  if ("authorize" in auth) await (auth as JWT).authorize();

  const drive = google.drive({ version: "v3", auth });

  const response = await drive.files.list({
    q: "mimeType='application/vnd.google-apps.spreadsheet'",
    fields: "files(id, name)",
    orderBy: "modifiedTime desc",
    pageSize: 50,
  });

  return (response.data.files || []).map((file) => ({
    id: file.id || "",
    name: file.name || "",
  }));
}

// ---------------------------------------------------------------------------
// Domain-specific export helpers
// ---------------------------------------------------------------------------

/** Loose row shapes the export helpers accept (callers pass DB rows or enriched objects). */
interface SheetInvoiceInput {
  invoiceNumber?: unknown;
  customerName?: unknown;
  customerEmail?: unknown;
  customerTrn?: unknown;
  issueDate?: unknown;
  dueDate?: unknown;
  subtotal?: unknown;
  vatAmount?: unknown;
  total?: unknown;
  status?: unknown;
  notes?: unknown;
}
interface SheetExpenseInput {
  date?: unknown;
  merchant?: unknown;
  description?: unknown;
  category?: unknown;
  amount?: unknown;
  vatAmount?: unknown;
  paymentMethod?: unknown;
  status?: unknown;
}
interface SheetJournalLineInput {
  accountCode?: unknown;
  accountName?: unknown;
  debit?: unknown;
  credit?: unknown;
}
interface SheetJournalEntryInput {
  entryNumber?: unknown;
  date?: unknown;
  description?: unknown;
  lines?: ReadonlyArray<SheetJournalLineInput> | null;
}
interface SheetAccountInput {
  code?: unknown;
  nameEn?: unknown;
  nameAr?: unknown;
  type?: unknown;
  parentCode?: unknown;
}

// Export invoices to Google Sheets
export async function exportInvoicesToSheet(
  invoices: ReadonlyArray<SheetInvoiceInput>,
  spreadsheetId?: string
): Promise<{ spreadsheetId: string; url: string }> {
  let sheetId = spreadsheetId;

  if (!sheetId) {
    sheetId = await createSpreadsheet(
      `BookKeep AI - Invoices Export ${new Date().toLocaleDateString()}`
    );
  }

  const headers = [
    "Invoice Number",
    "Customer Name",
    "Customer Email",
    "Customer TRN",
    "Issue Date",
    "Due Date",
    "Subtotal (AED)",
    "VAT Amount (AED)",
    "Total (AED)",
    "Status",
    "Notes",
  ];

  const rows = invoices.map((inv) => [
    inv.invoiceNumber,
    inv.customerName,
    inv.customerEmail || "",
    inv.customerTrn || "",
    inv.issueDate,
    inv.dueDate,
    Number(inv.subtotal).toFixed(2),
    Number(inv.vatAmount).toFixed(2),
    Number(inv.total).toFixed(2),
    inv.status,
    inv.notes || "",
  ]);

  await exportToSheet(sheetId, "Invoices", [headers, ...rows]);

  return {
    spreadsheetId: sheetId,
    url: `https://docs.google.com/spreadsheets/d/${sheetId}`,
  };
}

// Export expenses/receipts to Google Sheets
export async function exportExpensesToSheet(
  expenses: ReadonlyArray<SheetExpenseInput>,
  spreadsheetId?: string
): Promise<{ spreadsheetId: string; url: string }> {
  let sheetId = spreadsheetId;

  if (!sheetId) {
    sheetId = await createSpreadsheet(
      `BookKeep AI - Expenses Export ${new Date().toLocaleDateString()}`
    );
  }

  const headers = [
    "Date",
    "Merchant",
    "Description",
    "Category",
    "Amount (AED)",
    "VAT Amount (AED)",
    "Payment Method",
    "Status",
  ];

  const rows = expenses.map((exp) => [
    exp.date,
    exp.merchant || "",
    exp.description || "",
    exp.category || "",
    Number(exp.amount).toFixed(2),
    Number(exp.vatAmount || 0).toFixed(2),
    exp.paymentMethod || "",
    exp.status || "pending",
  ]);

  await exportToSheet(sheetId, "Expenses", [headers, ...rows]);

  return {
    spreadsheetId: sheetId,
    url: `https://docs.google.com/spreadsheets/d/${sheetId}`,
  };
}

// Export journal entries to Google Sheets
export async function exportJournalEntriesToSheet(
  entries: ReadonlyArray<SheetJournalEntryInput>,
  spreadsheetId?: string
): Promise<{ spreadsheetId: string; url: string }> {
  let sheetId = spreadsheetId;

  if (!sheetId) {
    sheetId = await createSpreadsheet(
      `BookKeep AI - Journal Entries ${new Date().toLocaleDateString()}`
    );
  }

  const headers = [
    "Entry Number",
    "Date",
    "Description",
    "Account Code",
    "Account Name",
    "Debit (AED)",
    "Credit (AED)",
  ];

  const rows: unknown[][] = [];

  for (const entry of entries) {
    if (entry.lines) {
      for (const line of entry.lines) {
        rows.push([
          entry.entryNumber,
          entry.date,
          entry.description || "",
          line.accountCode || "",
          line.accountName || "",
          Number(line.debit || 0).toFixed(2),
          Number(line.credit || 0).toFixed(2),
        ]);
      }
    }
  }

  await exportToSheet(sheetId, "Journal Entries", [headers, ...rows]);

  return {
    spreadsheetId: sheetId,
    url: `https://docs.google.com/spreadsheets/d/${sheetId}`,
  };
}

// Export Chart of Accounts to Google Sheets
export async function exportChartOfAccountsToSheet(
  accounts: ReadonlyArray<SheetAccountInput>,
  spreadsheetId?: string
): Promise<{ spreadsheetId: string; url: string }> {
  let sheetId = spreadsheetId;

  if (!sheetId) {
    sheetId = await createSpreadsheet(
      `BookKeep AI - Chart of Accounts ${new Date().toLocaleDateString()}`
    );
  }

  const headers = [
    "Account Code",
    "Account Name (English)",
    "Account Name (Arabic)",
    "Type",
    "Parent Account",
  ];

  const rows = accounts.map((acc) => [
    acc.code,
    acc.nameEn,
    acc.nameAr || "",
    acc.type,
    acc.parentCode || "",
  ]);

  await exportToSheet(sheetId, "Chart of Accounts", [headers, ...rows]);

  return {
    spreadsheetId: sheetId,
    url: `https://docs.google.com/spreadsheets/d/${sheetId}`,
  };
}

// Export custom data to Google Sheets (for filtered/custom exports from frontend)
export async function exportCustomDataToSheet(
  title: string,
  sheets: { name: string; headers: string[]; rows: (string | number | null)[][] }[]
): Promise<{ spreadsheetId: string; url: string }> {
  const sheetId = await createSpreadsheet(title);

  for (const sheet of sheets) {
    await exportToSheet(sheetId, sheet.name, [sheet.headers, ...sheet.rows]);
  }

  return {
    spreadsheetId: sheetId,
    url: `https://docs.google.com/spreadsheets/d/${sheetId}`,
  };
}

// ---------------------------------------------------------------------------
// Domain-specific import helpers
// ---------------------------------------------------------------------------

// Import invoices from a Google Sheet
export async function importInvoicesFromSheet(spreadsheetId: string) {
  const sheets = await getGoogleSheetsClient();

  // Get all sheets in the spreadsheet
  const response = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: "sheets.properties",
  });

  const firstSheet = response.data.sheets?.[0]?.properties?.title;
  if (!firstSheet) {
    throw new Error("No sheets found in spreadsheet");
  }

  // Read from first sheet
  const data = await readAmountsFromSheet(spreadsheetId, `${firstSheet}!A:K`);

  if (data.length < 2) {
    return { invoices: [], rejected: [] };
  }

  // Skip header row
  const rows = data.slice(1);

  return parseSheetInvoiceRows(rows);
}

export interface ParsedSheetExpense {
  rowNumber: number;
  date: string;
  merchant: string;
  description: string;
  category: string;
  /** Major units, derived from integer fils. */
  amount: number;
  vatAmount: number;
  paymentMethod: string;
  status: string;
}

export interface RejectedSheetExpense {
  rowNumber: number;
  error: string;
}

/** T-656: expense rows -> fils-parsed expenses; bad amounts are rejected, never 0. */
export function parseSheetExpenseRows(rows: ReadonlyArray<ReadonlyArray<unknown>>): {
  expenses: ParsedSheetExpense[];
  rejected: RejectedSheetExpense[];
} {
  const expenses: ParsedSheetExpense[] = [];
  const rejected: RejectedSheetExpense[] = [];
  rows.forEach((row, index) => {
    const rowNumber = index + 2;
    const amount = parseSheetAmount(row[4]);
    const merchant = cellText(row[1]);
    if (amount === null && !merchant && !cellText(row[0])) return; // blank row
    const reject = (error: string) => rejected.push({ rowNumber, error });
    if (amount === undefined || amount === null)
      return reject("Amount is missing or not a valid amount");
    if (amount <= 0) return reject("Amount must be greater than zero");
    const vat = parseSheetAmount(row[5]);
    if (vat === undefined) return reject("VAT amount is not a valid amount");
    if (vat !== null && vat < 0) return reject("VAT amount cannot be negative");
    if (vat !== null && vat > amount) return reject("VAT amount cannot exceed the amount");
    expenses.push({
      rowNumber,
      date: cellText(row[0]),
      merchant,
      description: cellText(row[2]),
      category: cellText(row[3]),
      amount: Number(fromFils(amount)),
      vatAmount: Number(fromFils(vat ?? 0)),
      paymentMethod: cellText(row[6]),
      status: cellText(row[7]) || "pending",
    });
  });
  return { expenses, rejected };
}

// Import expenses from a Google Sheet
export async function importExpensesFromSheet(spreadsheetId: string) {
  const sheets = await getGoogleSheetsClient();

  // Get all sheets in the spreadsheet
  const response = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: "sheets.properties",
  });

  const firstSheet = response.data.sheets?.[0]?.properties?.title;
  if (!firstSheet) {
    throw new Error("No sheets found in spreadsheet");
  }

  // Read from first sheet
  const data = await readAmountsFromSheet(spreadsheetId, `${firstSheet}!A:H`);

  if (data.length < 2) {
    return { expenses: [], rejected: [] };
  }

  // Skip header row
  const rows = data.slice(1);

  return parseSheetExpenseRows(rows);
}
