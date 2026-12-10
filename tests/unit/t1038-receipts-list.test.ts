import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const OTHER_COMPANY = "22222222-2222-4222-8222-222222222222";

const dbSpy = vi.hoisted(() => ({
  selectFields: [] as Array<Record<string, unknown> | undefined>,
  whereClauses: [] as unknown[],
}));

vi.mock("../../server/db", () => ({
  db: {
    select: vi.fn((fields?: Record<string, unknown>) => {
      dbSpy.selectFields.push(fields);
      const chain: Record<string, unknown> = {};
      chain.from = vi.fn(() => chain);
      chain.where = vi.fn((clause: unknown) => {
        dbSpy.whereClauses.push(clause);
        return chain;
      });
      chain.orderBy = vi.fn(async () => []);
      chain.then = (resolve: (value: unknown[]) => unknown) => Promise.resolve([]).then(resolve);
      return chain;
    }),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
  pool: { query: vi.fn() },
  rowsFromResult: vi.fn(() => []),
}));

vi.mock("../../server/services/receipt-posting.service", () => ({
  resolveReceiptRate: vi.fn(async () => ({ rate: 1, source: null })),
  postReceipt: vi.fn(),
  reviseReceipt: vi.fn(),
}));
vi.mock("../../server/middleware/auth", () => ({
  authMiddleware: (req: any, _res: any, next: any) => {
    req.user = { id: "user-1", userType: "customer" };
    next();
  },
  requireCustomer: (_req: any, _res: any, next: any) => next(),
}));

const state = vi.hoisted(() => ({
  receipts: [] as any[],
}));

function computeHasImage(row: { imagePath?: string | null; imageData?: string | null }): boolean {
  return (row.imagePath ?? "") !== "" || (row.imageData ?? "") !== "";
}

vi.mock("../../server/storage", () => ({
  storage: {
    hasCompanyAccess: vi.fn(async () => true),
    getCompany: vi.fn(async (id: string) => ({ id, name: "Test Co", currency: "AED" })),
    getReceiptsByCompanyId: vi.fn(async (companyId: string) =>
      state.receipts.filter((r) => r.companyId === companyId)
    ),
    listReceiptSummariesByCompanyId: vi.fn(async (companyId: string) =>
      state.receipts
        .filter((r) => r.companyId === companyId)
        .map(({ imageData, rawText: _rawText, lines: _lines, ...rest }) => ({
          ...rest,
          hasImage: computeHasImage({ imagePath: rest.imagePath, imageData }),
        }))
    ),
    getReceiptDetailForCompany: vi.fn(async (companyId: string, id: string) => {
      const found = state.receipts.find((r) => r.companyId === companyId && r.id === id);
      if (!found) return undefined;
      const { imageData, ...rest } = found;
      return {
        ...rest,
        hasImage: computeHasImage({ imagePath: rest.imagePath, imageData }),
      };
    }),
    getReceipt: vi.fn(async (id: string, companyId: string) =>
      state.receipts.find((r) => r.id === id && r.companyId === companyId)
    ),
    getCapturedReceipt: vi.fn(async () => undefined),
    createCapturedReceipt: vi.fn(),
    createTransactionClassification: vi.fn(async () => ({ id: "c-1" })),
  },
}));
vi.mock("../../server/services/socket.service", () => ({
  createAndEmitNotification: vi.fn(async () => undefined),
}));
vi.mock("../../server/services/period-lock.service", () => ({
  assertPeriodNotLocked: vi.fn(async () => undefined),
}));
vi.mock("../../server/services/audit.service", () => ({
  recordAudit: vi.fn(async () => undefined),
}));
vi.mock("../../server/services/retention.service", async () => {
  // Keep the real error classes: the global error handler reads RetentionViolationError.
  const actual = await vi.importActual<typeof import("../../server/services/retention.service")>(
    "../../server/services/retention.service"
  );
  return { ...actual, assertRetentionExpired: vi.fn() };
});
vi.mock("../../server/services/excel-export.service", () => ({
  buildOcrReceiptsWorkbook: vi.fn(),
  buildExportFilename: vi.fn(),
  receiptToExportRow: vi.fn(),
}));
vi.mock("../../server/services/pdf-receipt.service", () => ({
  renderReceiptPdf: vi.fn(async () => Buffer.from("%PDF-1.4\n%%EOF")),
  renderReceiptsExportPdf: vi.fn(async () => Buffer.from("%PDF-1.4\n%%EOF")),
}));
vi.mock("../../server/services/receipt-autopilot.service", () => ({
  recordClassificationFeedback: vi.fn(async () => undefined),
  autoPostManualReceipt: vi.fn(async () => ({ autoPosted: false })),
}));
vi.mock("../../server/services/receipt-duplicates", async () => {
  const actual = await vi.importActual<typeof import("../../server/services/receipt-duplicates")>(
    "../../server/services/receipt-duplicates"
  );
  return {
    ...actual,
    findReceiptByContentHash: vi.fn(async () => null),
    findFuzzyDuplicatesInDb: vi.fn(async () => []),
  };
});
vi.mock("../../server/services/fileStorage", async () => {
  const actual = await vi.importActual<typeof import("../../server/services/fileStorage")>(
    "../../server/services/fileStorage"
  );
  return {
    ...actual,
    saveReceiptFile: vi.fn(),
    readReceiptImage: vi.fn(),
    deleteReceiptImage: vi.fn(),
    assertWithinStorageQuota: vi.fn(async () => undefined),
    getCompanyStorageUsage: vi.fn(async () => 0),
  };
});
vi.mock("../../server/services/monitoring", () => ({
  captureException: vi.fn(),
}));

import { registerReceiptRoutes } from "../../server/routes/receipts.routes";
import { globalErrorHandler } from "../../server/middleware/errorHandler";
import { storage } from "../../server/storage";
import { ReceiptStorage } from "../../server/storage/receipts";
import { renderReceiptsExportPdf } from "../../server/services/pdf-receipt.service";

function app() {
  const a = express();
  a.use(express.json({ limit: "3mb" }));
  registerReceiptRoutes(a);
  a.use(globalErrorHandler);
  return a;
}

async function req(method: string, path: string, body?: unknown) {
  const server = app().listen(0);
  try {
    const addr = server.address();
    if (typeof addr === "string" || !addr) throw new Error("no address");
    const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const type = res.headers.get("content-type") || "";
    return {
      status: res.status,
      headers: res.headers,
      body: type.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer()),
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

beforeEach(() => {
  state.receipts.length = 0;
  dbSpy.selectFields.length = 0;
  dbSpy.whereClauses.length = 0;
  vi.clearAllMocks();
});

describe("T-1038 receipts list slim projection and detail route", () => {
  it("list route omits rawText, lines and imageData and includes boolean hasImage", async () => {
    state.receipts.push({
      id: "r-1",
      companyId: COMPANY,
      merchant: "Spinneys",
      amount: 100,
      vatAmount: 5,
      currency: "AED",
      date: "2026-11-10T00:00:00.000Z",
      imagePath: "receipts/r-1.jpg",
      imageData: "data:image/jpeg;base64,/9j/4AAQ",
      rawText: "SPINNEYS TOTAL 105.00 AED",
      lines: [{ accountId: "acc-1", amount: 100, vatAmount: 5 }],
      posted: false,
      autoPosted: false,
      createdAt: "2026-11-10T00:00:00.000Z",
    });

    const res = await req("GET", `/api/companies/${COMPANY}/receipts`);
    expect(res.status).toBe(200);
    expect(storage.listReceiptSummariesByCompanyId).toHaveBeenCalledWith(COMPANY);
    expect(storage.getReceiptsByCompanyId).not.toHaveBeenCalled();

    const rows = res.body as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect("rawText" in rows[0]).toBe(false);
    expect("lines" in rows[0]).toBe(false);
    expect("imageData" in rows[0]).toBe(false);
    expect(rows[0].imagePath).toBe("receipts/r-1.jpg");
    expect(rows[0].hasImage).toBe(true);
    expect(typeof rows[0].hasImage).toBe("boolean");
  });

  it("hasImage is true for imagePath-only and imageData-only rows, false for neither", async () => {
    state.receipts.push(
      {
        id: "r-path",
        companyId: COMPANY,
        merchant: "Path Only",
        amount: 20,
        imagePath: "receipts/path.jpg",
        imageData: null,
        rawText: "raw-1",
        lines: null,
      },
      {
        id: "r-data",
        companyId: COMPANY,
        merchant: "Legacy Base64",
        amount: 30,
        imagePath: null,
        imageData: "data:image/jpeg;base64,/9j/4AAQ",
        rawText: "raw-2",
        lines: null,
      },
      {
        id: "r-none",
        companyId: COMPANY,
        merchant: "No Image",
        amount: 40,
        imagePath: null,
        imageData: null,
        rawText: null,
        lines: null,
      },
      {
        id: "r-empty",
        companyId: COMPANY,
        merchant: "Empty Strings",
        amount: 50,
        imagePath: "",
        imageData: "",
        rawText: null,
        lines: null,
      }
    );

    const res = await req("GET", `/api/companies/${COMPANY}/receipts`);
    expect(res.status).toBe(200);
    const byId = new Map((res.body as any[]).map((r) => [r.id, r]));
    expect(byId.get("r-path").hasImage).toBe(true);
    expect(byId.get("r-data").hasImage).toBe(true);
    expect(byId.get("r-none").hasImage).toBe(false);
    expect(byId.get("r-empty").hasImage).toBe(false);
  });

  it("ReceiptStorage slim and detail projections exclude imageData and compute hasImage in SQL", async () => {
    const repo = new ReceiptStorage();
    await repo.listReceiptSummariesByCompanyId(COMPANY);
    await repo.getReceiptDetailForCompany(COMPANY, "r-1");

    expect(dbSpy.selectFields).toHaveLength(2);
    const [summaryFields, detailFields] = dbSpy.selectFields;
    expect(summaryFields).toBeDefined();
    expect(detailFields).toBeDefined();

    // Summary excludes imageData, rawText and lines, keeps imagePath + hasImage.
    expect("imageData" in summaryFields!).toBe(false);
    expect("rawText" in summaryFields!).toBe(false);
    expect("lines" in summaryFields!).toBe(false);
    expect("imagePath" in summaryFields!).toBe(true);
    expect("hasImage" in summaryFields!).toBe(true);

    // Detail keeps rawText and lines, still excludes imageData.
    expect("imageData" in detailFields!).toBe(false);
    expect("rawText" in detailFields!).toBe(true);
    expect("lines" in detailFields!).toBe(true);
    expect("imagePath" in detailFields!).toBe(true);
    expect("hasImage" in detailFields!).toBe(true);

    // Verify the compiled SQL expression for hasImage checks both image_path and image_data.
    const dialect = new PgDialect();
    const hasImageSql = dialect.sqlToQuery(summaryFields!.hasImage as SQL).sql;
    expect(hasImageSql).toMatch(/coalesce\([^)]*image_path[^)]*,\s*''\)\s*<>\s*''/i);
    expect(hasImageSql).toMatch(/coalesce\([^)]*image_data[^)]*,\s*''\)\s*<>\s*''/i);

    // Verify detail query filters by both id and company_id.
    const detailWhere = dialect.sqlToQuery(dbSpy.whereClauses[1] as SQL);
    expect(detailWhere.sql).toMatch(/id/i);
    expect(detailWhere.sql).toMatch(/company_id/i);
    expect(detailWhere.params).toEqual(["r-1", COMPANY]);
  });

  it("detail route returns lines and rawText for own company and 404 for another company's receipt", async () => {
    state.receipts.push(
      {
        id: "r-own",
        companyId: COMPANY,
        merchant: "Carrefour",
        amount: 200,
        vatAmount: 10,
        imagePath: "receipts/own.jpg",
        imageData: "data:image/png;base64,iVBOR",
        rawText: "CARREFOUR TOTAL 210.00",
        lines: [
          { accountId: "acc-1", amount: 120, vatAmount: 6, description: "Pantry" },
          { accountId: "acc-2", amount: 80, vatAmount: 4, description: "Supplies" },
        ],
      },
      {
        id: "r-other",
        companyId: OTHER_COMPANY,
        merchant: "Foreign Co Receipt",
        amount: 999,
        vatAmount: 0,
        imagePath: null,
        imageData: null,
        rawText: "SECRET",
        lines: [{ accountId: "acc-9", amount: 999, vatAmount: 0 }],
      }
    );

    const ok = await req("GET", `/api/companies/${COMPANY}/receipts/r-own`);
    expect(ok.status).toBe(200);
    expect(storage.getReceiptDetailForCompany).toHaveBeenCalledWith(COMPANY, "r-own");
    const detail = ok.body as Record<string, unknown>;
    expect(detail.id).toBe("r-own");
    expect(detail.rawText).toBe("CARREFOUR TOTAL 210.00");
    expect(detail.lines).toEqual([
      { accountId: "acc-1", amount: 120, vatAmount: 6, description: "Pantry" },
      { accountId: "acc-2", amount: 80, vatAmount: 4, description: "Supplies" },
    ]);
    expect(detail.hasImage).toBe(true);
    expect("imageData" in detail).toBe(false);

    const foreign = await req("GET", `/api/companies/${COMPANY}/receipts/r-other`);
    expect(foreign.status).toBe(404);
    expect((foreign.body as any).code).toBe("NOT_FOUND");

    const missing = await req("GET", `/api/companies/${COMPANY}/receipts/r-does-not-exist`);
    expect(missing.status).toBe(404);
    expect((missing.body as any).code).toBe("NOT_FOUND");
  });

  it("detail route does not shadow GET /receipts/export-pdf or /receipts/upload-policy", async () => {
    state.receipts.push({
      id: "r-1",
      companyId: COMPANY,
      merchant: "Spinneys",
      amount: 100,
      vatAmount: 5,
      date: "2026-11-10T00:00:00.000Z",
      category: "Meals",
    });

    const pdfRes = await req("GET", `/api/companies/${COMPANY}/receipts/export-pdf`);
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get("content-type")).toBe("application/pdf");
    expect(renderReceiptsExportPdf).toHaveBeenCalledTimes(1);
    expect(storage.getReceiptDetailForCompany).not.toHaveBeenCalled();

    const policyRes = await req("GET", `/api/companies/${COMPANY}/receipts/upload-policy`);
    expect(policyRes.status).toBe(200);
    expect((policyRes.body as any).maxFileBytes).toBeGreaterThan(0);
    expect(storage.getReceiptDetailForCompany).not.toHaveBeenCalled();
  });
});
