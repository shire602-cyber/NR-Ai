import type { Request, Response } from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { storageMock } = vi.hoisted(() => ({
  storageMock: {
    hasCompanyAccess: vi.fn(),
    getUnreconciledBankTransactions: vi.fn(),
    getInvoicesByCompanyId: vi.fn(),
    getReceiptsByCompanyId: vi.fn(),
    getJournalEntriesByCompanyId: vi.fn(),
  },
}));
vi.mock("../../server/storage", () => ({ storage: storageMock }));

import { handlePostAiReconcile } from "../../server/routes/ai/bank-transactions";

function run(modelOutput: unknown) {
  const create = vi.fn(async () => ({
    choices: [{ message: { content: JSON.stringify(modelOutput) } }],
  }));
  const handler = handlePostAiReconcile({
    getAI: (() => ({ chat: { completions: { create } } })) as never,
  });
  const res = { json: vi.fn(), status: vi.fn().mockReturnThis() } as unknown as Response;
  const req = { body: { companyId: "c1" }, user: { id: "u1" } } as unknown as Request;
  return { create, res, call: () => handler(req, res) };
}

const bank = (id: string, day: number, description = "x") => ({
  id,
  transactionDate: new Date(2026, 0, day),
  description,
  amount: 100,
  reference: null,
});

describe("T-327 AI reconcile id validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storageMock.hasCompanyAccess.mockResolvedValue(true);
    storageMock.getJournalEntriesByCompanyId.mockResolvedValue([]);
    storageMock.getReceiptsByCompanyId.mockResolvedValue([]);
    storageMock.getInvoicesByCompanyId.mockResolvedValue([
      { id: "inv-1", status: "sent", customerName: "A", total: 100, date: new Date(), number: "1" },
    ]);
    storageMock.getUnreconciledBankTransactions.mockResolvedValue([bank("bt-1", 1)]);
  });

  it("drops foreign ledger ids and bank ids outside the company, downgrades low confidence", async () => {
    const t = run({
      matches: [
        {
          bankTransactionId: "bt-1",
          matchedEntityId: "inv-1",
          confidence: 0.95,
          suggestedAction: "Auto-reconcile",
        },
        {
          bankTransactionId: "bt-1",
          matchedEntityId: "foreign-inv",
          confidence: 0.99,
          suggestedAction: "Auto-reconcile",
        },
        {
          bankTransactionId: "foreign-bt",
          matchedEntityId: "inv-1",
          confidence: 0.99,
          suggestedAction: "Auto-reconcile",
        },
        {
          bankTransactionId: "bt-1",
          matchedEntityId: "inv-1",
          confidence: 0.5,
          suggestedAction: "Auto-reconcile",
        },
      ],
      unmatched: [{ bankTransactionId: "foreign-bt" }, { bankTransactionId: "bt-1" }],
    });
    await t.call();
    const out = (t.res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(out.matches).toHaveLength(2);
    expect(out.matches[0].suggestedAction).toBe("Auto-reconcile");
    expect(out.matches[1].suggestedAction).toBe("Manual review needed");
    expect(out.unmatched).toEqual([{ bankTransactionId: "bt-1" }]);
  });

  it("caps large input newest-first so the prompt block is whole, valid JSON", async () => {
    const many = Array.from({ length: 2000 }, (_, i) =>
      bank(`bt-${i}`, (i % 28) + 1, "d".repeat(60))
    );
    storageMock.getUnreconciledBankTransactions.mockResolvedValue(many);
    const t = run({ matches: [] });
    await t.call();
    const calls = t.create.mock.calls as unknown as Array<
      [{ messages: Array<{ content: string }> }]
    >;
    const content = calls[0][0].messages[1].content;
    const block = content.match(/label="bank_transactions">\n([\s\S]*?)\n<\/user_data>/)![1];
    const parsed = JSON.parse(block);
    expect(parsed.length).toBeGreaterThan(0);
    expect(parsed.length).toBeLessThan(2000);
    expect(block.length).toBeLessThanOrEqual(36_000);
  });
});
