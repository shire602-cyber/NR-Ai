import type { Request, Response } from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiHandlerContext } from "../../server/routes/ai/shared";

const COMPANY = "11111111-1111-4111-8111-111111111111";

const { storageMock, classifyOcrReceipt } = vi.hoisted(() => ({
  storageMock: {
    hasCompanyAccess: vi.fn(),
    getAccountsByCompanyId: vi.fn(),
    getUnreconciledBankTransactions: vi.fn(),
    getInvoicesForReconcileScan: vi.fn(),
    getUnpostedReceiptsForReconcileScan: vi.fn(),
    getInvoicesByCompanyId: vi.fn(),
    getReceiptsByCompanyId: vi.fn(),
    getJournalEntriesByCompanyId: vi.fn(),
    getJournalLinesByEntryIds: vi.fn(),
    getRecentAcceptedClassificationExamples: vi.fn(),
    getTransactionClassificationsByCompanyId: vi.fn(),
    createTransactionClassifications: vi.fn(),
    createTransactionClassification: vi.fn(),
    getMerchantExpenseAccountUsage: vi.fn(),
  },
  classifyOcrReceipt: vi.fn(),
}));

vi.mock("../../server/db", () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), execute: vi.fn() },
  pool: { query: vi.fn() },
  rowsFromResult: vi.fn(() => []),
}));
vi.mock("../../server/storage", () => ({ storage: storageMock }));
vi.mock("../../server/services/receipt-autopilot.service", () => ({ classifyOcrReceipt }));
vi.mock("../../server/services/training-data.service", () => ({
  getClassifierConfig: vi.fn(async () => ({})),
}));

import { handlePostAiReconcile } from "../../server/routes/ai/bank-transactions";
import {
  handlePostAiBatchCategorize,
  handlePostAiCategorize,
} from "../../server/routes/ai/categorization";
import { handlePostAiSmartSuggest } from "../../server/routes/ai/autocomplete";

const ACCOUNTS = [
  { id: "exp-1", code: "5100", type: "expense", nameEn: "Utilities", nameAr: null },
  { id: "exp-2", code: "5200", type: "expense", nameEn: "Office Supplies", nameAr: null },
  { id: "exp-3", code: "5300", type: "expense", nameEn: "Travel", nameAr: null },
  { id: "exp-4", code: "5400", type: "expense", nameEn: "Marketing", nameAr: null },
  { id: "ast-1", code: "1010", type: "asset", nameEn: "Bank", nameAr: null },
];
const lowConfidence = {
  category: "Other",
  accountId: null,
  confidence: 0.2,
  method: "keyword",
  reason: "weak",
};
const internalHit = {
  category: "Utilities",
  accountId: "exp-1",
  confidence: 0.95,
  method: "rule",
  reason: "Vendor rule",
};

function makeRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status: vi.fn(),
    json: vi.fn(),
  };
  res.status.mockImplementation((code: number) => ((res.statusCode = code), res));
  res.json.mockImplementation((payload: unknown) => ((res.body = payload), res));
  return res;
}

type AiHandler = (req: Request, res: Response) => Promise<unknown>;
type AiHandlerFactory = (ctx: Pick<AiHandlerContext, "getAI">) => AiHandler;

async function invoke(factory: AiHandlerFactory, body: unknown, aiContent = "{}") {
  const create = vi.fn(async (_args: { messages: Array<{ content: string }> }) => ({
    choices: [{ message: { content: aiContent } }],
  }));
  const getAI = vi.fn(() => ({ chat: { completions: { create } } }));
  const res = makeRes();
  const req = { user: { id: "u1" }, body } as unknown as Request;
  await factory({ getAI: getAI as unknown as AiHandlerContext["getAI"] })(
    req,
    res as unknown as Response
  );
  return { create, getAI, res };
}

beforeEach(() => {
  vi.clearAllMocks();
  storageMock.hasCompanyAccess.mockResolvedValue(true);
  storageMock.getAccountsByCompanyId.mockResolvedValue(ACCOUNTS);
  storageMock.getUnreconciledBankTransactions.mockResolvedValue([]);
  storageMock.getInvoicesForReconcileScan.mockResolvedValue([]);
  storageMock.getUnpostedReceiptsForReconcileScan.mockResolvedValue([]);
  storageMock.getRecentAcceptedClassificationExamples.mockResolvedValue([]);
  storageMock.createTransactionClassifications.mockResolvedValue([]);
  storageMock.getMerchantExpenseAccountUsage.mockResolvedValue({ receiptCount: 0, accounts: [] });
  classifyOcrReceipt.mockResolvedValue(lowConfidence);
});

describe("ai-02: POST /api/ai/reconcile", () => {
  it("skips invoice, receipt, journal and AI reads on zero bank lines", async () => {
    const { getAI, res } = await invoke(
      handlePostAiReconcile,
      { companyId: COMPANY },
      JSON.stringify({ matches: [] })
    );

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ matches: [], message: "No unreconciled transactions" });
    expect(storageMock.getUnreconciledBankTransactions).toHaveBeenCalledWith(COMPANY);
    expect(storageMock.getInvoicesForReconcileScan).not.toHaveBeenCalled();
    expect(storageMock.getUnpostedReceiptsForReconcileScan).not.toHaveBeenCalled();
    expect(storageMock.getInvoicesByCompanyId).not.toHaveBeenCalled();
    expect(storageMock.getReceiptsByCompanyId).not.toHaveBeenCalled();
    expect(storageMock.getJournalEntriesByCompanyId).not.toHaveBeenCalled();
    expect(getAI).not.toHaveBeenCalled();
  });

  it("scopes scan reads, skips journals, and maps scan rows to ledger_records", async () => {
    const d = new Date("2026-01-10T00:00:00.000Z");
    storageMock.getUnreconciledBankTransactions.mockResolvedValue([
      { id: "bt-1", transactionDate: d, description: "Payment", amount: 500, reference: "INV-1" },
    ]);
    storageMock.getInvoicesForReconcileScan.mockResolvedValue([
      { id: "inv-1", customerName: "Acme", total: 500, date: d, number: "INV-1" },
      { id: "inv-2", customerName: "Beta", total: 200, date: d, number: "INV-2" },
    ]);
    storageMock.getUnpostedReceiptsForReconcileScan.mockResolvedValue([
      { id: "rec-1", merchant: "DEWA", amount: 120, date: d },
      { id: "rec-2", merchant: "RTA", amount: 40, date: d },
    ]);

    const { create } = await invoke(
      handlePostAiReconcile,
      { companyId: COMPANY },
      JSON.stringify({ matches: [], unmatched: [{ bankTransactionId: "bt-1" }] })
    );

    expect(storageMock.getInvoicesForReconcileScan).toHaveBeenCalledWith(COMPANY);
    expect(storageMock.getUnpostedReceiptsForReconcileScan).toHaveBeenCalledWith(COMPANY);
    expect(storageMock.getJournalEntriesByCompanyId).not.toHaveBeenCalled();
    expect(storageMock.getInvoicesByCompanyId).not.toHaveBeenCalled();
    expect(storageMock.getReceiptsByCompanyId).not.toHaveBeenCalled();

    const prompt = create.mock.calls[0][0].messages[1].content;
    const ledger = JSON.parse(
      prompt.match(/label="ledger_records">\n([\s\S]*?)\n<\/user_data>/)![1]
    ) as {
      invoices: Array<Record<string, unknown>>;
      expenses: Array<Record<string, unknown>>;
    };
    expect(ledger.invoices).toEqual([
      {
        id: "inv-1",
        type: "invoice",
        customerName: "Acme",
        amount: 500,
        date: d.toISOString(),
        number: "INV-1",
      },
      {
        id: "inv-2",
        type: "invoice",
        customerName: "Beta",
        amount: 200,
        date: d.toISOString(),
        number: "INV-2",
      },
    ]);
    expect(ledger.expenses).toEqual([
      { id: "rec-1", type: "receipt", merchant: "DEWA", amount: 120, date: d.toISOString() },
      { id: "rec-2", type: "receipt", merchant: "RTA", amount: 40, date: d.toISOString() },
    ]);
  });
});

describe("ai-05: POST /api/ai/batch-categorize & /api/ai/categorize", () => {
  it("skips learning examples when all items match internally and bulk-inserts once", async () => {
    classifyOcrReceipt.mockResolvedValue(internalHit);
    const { getAI, res } = await invoke(handlePostAiBatchCategorize, {
      companyId: COMPANY,
      transactions: [
        { description: "DEWA Jan", merchant: "DEWA", amount: 300 },
        { description: "DEWA Feb", merchant: "DEWA", amount: 310 },
      ],
    });

    expect(res.statusCode).toBe(200);
    expect(storageMock.getRecentAcceptedClassificationExamples).not.toHaveBeenCalled();
    expect(storageMock.getTransactionClassificationsByCompanyId).not.toHaveBeenCalled();
    expect(getAI).not.toHaveBeenCalled();
    expect(storageMock.createTransactionClassification).not.toHaveBeenCalled();
    expect(storageMock.createTransactionClassifications).toHaveBeenCalledTimes(1);
    expect(storageMock.createTransactionClassifications.mock.calls[0][0]).toHaveLength(2);
  });

  it("reads max 20 accepted examples and saves internal rows before OpenAI", async () => {
    classifyOcrReceipt.mockResolvedValueOnce(internalHit).mockResolvedValueOnce(lowConfidence);
    storageMock.getRecentAcceptedClassificationExamples.mockResolvedValue([
      { description: "DEWA Bill", suggestedCategory: "Utilities" },
    ]);
    const reply = JSON.stringify({
      classifications: [
        { index: 0, accountName: "Travel", category: "Travel", confidence: 0.85, reason: "Cab" },
      ],
    });
    const { create, res } = await invoke(
      handlePostAiBatchCategorize,
      {
        companyId: COMPANY,
        transactions: [
          { description: "DEWA", merchant: "DEWA", amount: 100 },
          { description: "Careem trip", merchant: "Careem", amount: 45 },
        ],
      },
      reply
    );

    expect(res.statusCode).toBe(200);
    expect(storageMock.getRecentAcceptedClassificationExamples).toHaveBeenCalledWith(COMPANY, 20);
    expect(storageMock.getTransactionClassificationsByCompanyId).not.toHaveBeenCalled();
    expect(create.mock.calls[0][0].messages[1].content).toContain('"DEWA Bill" -> Utilities');
    expect(storageMock.createTransactionClassification).not.toHaveBeenCalled();
    expect(storageMock.createTransactionClassifications).toHaveBeenCalledTimes(2);
    expect(storageMock.createTransactionClassifications.mock.calls[0][0]).toEqual([
      {
        companyId: COMPANY,
        description: "DEWA",
        merchant: "DEWA",
        amount: 100,
        suggestedCategory: "Utilities",
        aiConfidence: 0.95,
        aiReason: "Vendor rule",
        classifierMethod: "rule",
      },
    ]);
    expect(storageMock.createTransactionClassifications.mock.calls[1][0]).toEqual([
      {
        companyId: COMPANY,
        description: "Careem trip",
        merchant: "Careem",
        amount: 45,
        suggestedCategory: "Travel",
        aiConfidence: 0.85,
        aiReason: "Cab",
        classifierMethod: "openai",
      },
    ]);
    expect(storageMock.createTransactionClassifications.mock.invocationCallOrder[0]).toBeLessThan(
      storageMock.getRecentAcceptedClassificationExamples.mock.invocationCallOrder[0]
    );
    expect(
      storageMock.getRecentAcceptedClassificationExamples.mock.invocationCallOrder[0]
    ).toBeLessThan(create.mock.invocationCallOrder[0]);
    expect(create.mock.invocationCallOrder[0]).toBeLessThan(
      storageMock.createTransactionClassifications.mock.invocationCallOrder[1]
    );
    const body = res.body as { classifications: Array<{ index: number }> };
    expect(body.classifications.map((c) => c.index)).toEqual([0, 1]);
  });

  it("saves internal rows before OpenAI even when the OpenAI call rejects", async () => {
    classifyOcrReceipt.mockResolvedValueOnce(internalHit).mockResolvedValueOnce(lowConfidence);
    const create = vi.fn(async () => {
      throw Object.assign(new Error("quota exceeded"), { status: 429, code: "AI_QUOTA_EXCEEDED" });
    });
    const getAI = vi.fn(() => ({ chat: { completions: { create } } }));
    const res = makeRes();
    const req = {
      user: { id: "u1" },
      body: {
        companyId: COMPANY,
        transactions: [
          { description: "DEWA", merchant: "DEWA", amount: 100 },
          { description: "Careem trip", merchant: "Careem", amount: 45 },
        ],
      },
    } as unknown as Request;

    await handlePostAiBatchCategorize({
      getAI: getAI as unknown as AiHandlerContext["getAI"],
    })(req, res as unknown as Response);

    expect(res.statusCode).toBe(429);
    expect(storageMock.createTransactionClassifications).toHaveBeenCalledTimes(1);
    expect(storageMock.createTransactionClassifications).toHaveBeenCalledWith([
      {
        companyId: COMPANY,
        description: "DEWA",
        merchant: "DEWA",
        amount: 100,
        suggestedCategory: "Utilities",
        aiConfidence: 0.95,
        aiReason: "Vendor rule",
        classifierMethod: "rule",
      },
    ]);
    expect(storageMock.createTransactionClassifications.mock.invocationCallOrder[0]).toBeLessThan(
      storageMock.getRecentAcceptedClassificationExamples.mock.invocationCallOrder[0]
    );
    expect(
      storageMock.getRecentAcceptedClassificationExamples.mock.invocationCallOrder[0]
    ).toBeLessThan(create.mock.invocationCallOrder[0]);
  });

  it("stores a non-numeric model confidence as null and keeps the rest of the batch", async () => {
    const aiContent = JSON.stringify({
      classifications: [
        {
          index: 0,
          accountName: "Utilities",
          category: "Utilities",
          confidence: "high",
          reason: "a",
        },
        { index: 1, accountName: "Travel", category: "Travel", confidence: 0.7, reason: "b" },
      ],
    });
    const { res } = await invoke(
      handlePostAiBatchCategorize,
      {
        companyId: COMPANY,
        transactions: [
          { description: "DEWA", merchant: "DEWA", amount: 100 },
          { description: "Careem trip", merchant: "Careem", amount: 45 },
        ],
      },
      aiContent
    );

    expect(res.statusCode).toBe(200);
    expect(storageMock.createTransactionClassifications).toHaveBeenCalledTimes(1);
    const rows = storageMock.createTransactionClassifications.mock.calls[0][0] as Array<{
      description: string;
      aiConfidence: number | null;
    }>;
    expect(rows.map((r) => [r.description, r.aiConfidence])).toEqual([
      ["DEWA", null],
      ["Careem trip", 0.7],
    ]);
  });

  it("fetches accounts once and passes prefetched.accounts in /api/ai/categorize", async () => {
    classifyOcrReceipt.mockResolvedValue(internalHit);
    const { res } = await invoke(handlePostAiCategorize, {
      companyId: COMPANY,
      description: "DEWA",
      amount: 100,
      currency: "AED",
    });

    expect(res.statusCode).toBe(200);
    expect(storageMock.getAccountsByCompanyId).toHaveBeenCalledTimes(1);
    expect(classifyOcrReceipt).toHaveBeenCalledWith(COMPANY, expect.any(Object), {
      accounts: ACCOUNTS,
    });
  });
});

describe("ai-04: POST /api/ai/smart-suggest", () => {
  it("uses scoped merchant aggregate and returns the same top-3 suggestions", async () => {
    storageMock.getMerchantExpenseAccountUsage.mockResolvedValue({
      receiptCount: 5,
      accounts: [
        { accountId: "exp-1", count: 5 },
        { accountId: "exp-2", count: 3 },
        { accountId: "exp-3", count: 2 },
        { accountId: "exp-4", count: 1 },
      ],
    });
    const { getAI, res } = await invoke(
      handlePostAiSmartSuggest,
      { companyId: COMPANY, fieldType: "account", context: { merchant: "DEWA" } },
      "Utilities"
    );

    expect(res.statusCode).toBe(200);
    expect(storageMock.getAccountsByCompanyId).toHaveBeenCalledTimes(1);
    expect(classifyOcrReceipt).toHaveBeenCalledWith(COMPANY, expect.any(Object), {
      accounts: ACCOUNTS,
    });
    expect(storageMock.getMerchantExpenseAccountUsage).toHaveBeenCalledWith(COMPANY, "DEWA");
    expect(storageMock.getReceiptsByCompanyId).not.toHaveBeenCalled();
    expect(storageMock.getJournalLinesByEntryIds).not.toHaveBeenCalled();
    expect(getAI).not.toHaveBeenCalled();
    expect(res.body).toEqual({
      suggestions: [
        { value: "exp-1", label: "Utilities", confidence: 0.9, reason: 'Used 5 times for "DEWA"' },
        {
          value: "exp-2",
          label: "Office Supplies",
          confidence: 0.6,
          reason: 'Used 3 times for "DEWA"',
        },
        { value: "exp-3", label: "Travel", confidence: 0.4, reason: 'Used 2 times for "DEWA"' },
      ],
    });
  });
});
