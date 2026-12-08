// @vitest-environment jsdom
/**
 * T-421: matching a base-currency bank line to a foreign-currency invoice. The dialog asks for the
 * document-currency amount and rate, previews the AED cash leg against the bank line, and keeps
 * Match disabled (with the record-the-payment-first workaround) unless they agree exactly. A split
 * never offers foreign documents. Real page, real React Query, stubbed fetch.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAuthHint, setAuthHint } from "../../client/src/lib/authHint";
import {
  cashLegFils,
  splitEligibleDocuments,
} from "../../client/src/pages/bank-reconciliation/foreign-match-logic";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const tx = {
  id: "t-1",
  companyId: "c-1",
  bankAccountId: null,
  bankStatementAccountId: "a-1",
  transactionDate: "2026-06-13",
  description: "WIRE ALPHA TRADING",
  amount: 1050,
  balance: null,
  reference: "W-1",
  category: null,
  matchStatus: "unmatched",
  isReconciled: false,
  matchedJournalEntryId: null,
  matchedReceiptId: null,
  matchedInvoiceId: null,
  matchConfidence: null,
  importSource: "csv",
  createdAt: "2026-06-13T00:00:00Z",
};
const usdInvoice = {
  id: "11111111-1111-4111-8111-111111111111",
  number: "INV-USD-1",
  customerName: "Alpha",
  currency: "USD",
  exchangeRate: 3.5,
  openBalance: 400,
  total: 400,
  status: "sent",
};
const aedInvoice = {
  id: "22222222-2222-4222-8222-222222222222",
  number: "INV-AED-2",
  customerName: "Beta",
  currency: "AED",
  exchangeRate: 1,
  openBalance: 1050,
  total: 1050,
  status: "sent",
};

let matchReply: () => Response;
let fetchMock: ReturnType<typeof vi.fn>;

beforeAll(async () => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView ??= () => {};
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(() => {
  setAuthHint();
  window.history.pushState({}, "", "/bank-reconciliation");
  matchReply = () => json({});
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/csrf-token")) return json({ csrfToken: "x" });
    if (/\/api\/companies$/.test(url)) return json([{ id: "c-1", name: "Oasis" }]);
    if (url.includes("/bank-statements/transactions?"))
      return json([
        tx,
        {
          ...tx,
          id: "t-2",
          bankStatementAccountId: "a-2",
          description: "USD WIRE IN",
          amount: -300,
        },
      ]);
    if (url.includes("/bank-statements/report?")) return json({});
    if (url.endsWith("/match")) return matchReply();
    if (url.endsWith("/bank-accounts"))
      return json([
        { id: "a-1", nameEn: "Operating", bankName: "ADCB", currency: "AED", isActive: true },
        { id: "a-2", nameEn: "Dollar", bankName: "ADCB", currency: "USD", isActive: true },
        { id: "a-3", nameEn: "Savings", bankName: "ADCB", currency: "AED", isActive: true },
      ]);
    if (url.includes("/invoices")) return json([usdInvoice, aedInvoice]);
    return json([]);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  clearAuthHint();
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  const { useI18n } = await import("../../client/src/lib/i18n");
  useI18n.getState().setLocale("en");
});

const flush = async (ticks = 12) => {
  for (let i = 0; i < ticks; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

async function openSelect(trigger: HTMLElement) {
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  return Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
}

async function setInput(id: string, value: string) {
  const input = byTestId(id) as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Opens the line's dialog, then the given action mode (by catalog key). */
async function openMode(locale: "en" | "ar", modeKey: string) {
  const i18n = await import("../../client/src/lib/i18n");
  await act(async () => i18n.useI18n.getState().setLocale(locale));
  const { queryClient } = await import("../../client/src/lib/queryClient");
  queryClient.clear();
  const { ActiveCompanyProvider } =
    await import("../../client/src/components/ActiveCompanyProvider");
  const { Toaster } = await import("../../client/src/components/ui/toaster");
  const { default: BankReconciliation } = await import("../../client/src/pages/BankReconciliation");
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          ActiveCompanyProvider,
          null,
          createElement(BankReconciliation),
          createElement(Toaster)
        )
      )
    );
  });
  await flush();
  await act(async () => byTestId("button-match-t-1")!.click());
  await flush();
  const label = i18n.translateNow(modeKey);
  const modeButton = Array.from(byTestId("bank-line-actions")!.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === label
  )!;
  await act(async () => modeButton.click());
  await flush(4);
}

async function pickInvoice(name: string) {
  const options = await openSelect(byTestId("select-match-document")!);
  await act(async () => options.find((o) => o.textContent?.includes(name))!.click());
  await flush(4);
}

describe("foreign-currency single match (T-421)", () => {
  it("shows the document-currency amount, rate and AED cash-leg preview for a USD invoice", async () => {
    await openMode("en", "banking.line.matchDocument");
    await pickInvoice("INV-USD-1");
    // Open balance 400 USD, line 1,050 AED at 3.5 -> prefilled with the 300 USD the line can pay.
    expect((byTestId("input-foreign-amount") as HTMLInputElement).value).toBe("300.00");
    expect((byTestId("input-foreign-rate") as HTMLInputElement).value).toBe("3.5");
    expect(byTestId("foreign-cash-leg")!.textContent).toBe("AED 1050.00");
    expect(byTestId("foreign-bank-line")!.textContent).toBe("AED 1050.00");
    expect((byTestId("button-match-document") as HTMLButtonElement).disabled).toBe(false);
    expect(byTestId("foreign-blocked-reason")).toBeNull();
  });

  it("disables Match with the workaround when the cash leg differs from the line", async () => {
    await openMode("en", "banking.line.matchDocument");
    await pickInvoice("INV-USD-1");
    await setInput("input-foreign-amount", "299");
    expect(byTestId("foreign-cash-leg")!.textContent).toBe("AED 1046.50");
    expect((byTestId("button-match-document") as HTMLButtonElement).disabled).toBe(true);
    const reason = byTestId("foreign-blocked-reason")!.textContent!;
    expect(reason).toContain("does not equal the bank line");
    expect(reason).toContain("Record the payment on the document with its exchange rate");
    await act(async () => byTestId("button-match-document")!.click());
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith("/match"))).toBe(false);
  });

  it("sends the document amount and rate when they match the line exactly", async () => {
    await openMode("en", "banking.line.matchDocument");
    await pickInvoice("INV-USD-1");
    await act(async () => byTestId("button-match-document")!.click());
    await flush();
    const call = fetchMock.mock.calls.find(([u]) =>
      String(u).endsWith("/bank-statements/t-1/match")
    )!;
    expect((call[1] as RequestInit).method).toBe("POST");
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({
      matchedType: "invoice",
      matchedId: usdInvoice.id,
      amount: "300.00",
      exchangeRate: 3.5,
    });
  });

  it("shows catalog copy for a server refusal, never the raw message", async () => {
    matchReply = () =>
      json({ code: "BANK_MATCH_AMOUNT_MISMATCH", message: "RAW SERVER SENTENCE" }, 409);
    await openMode("en", "banking.line.matchDocument");
    await pickInvoice("INV-USD-1");
    await act(async () => byTestId("button-match-document")!.click());
    await flush();
    const text = document.body.textContent ?? "";
    expect(text).toContain("The amount at this exchange rate does not equal the bank line");
    expect(text).not.toContain("RAW SERVER SENTENCE");
  });

  it("a split lists only same-currency documents and says how many were left out", async () => {
    await openMode("en", "banking.line.split");
    const combo =
      byTestId("bank-line-actions")!.querySelectorAll<HTMLElement>('[role="combobox"]')[0]!;
    const options = await openSelect(combo);
    const texts = options.map((o) => o.textContent ?? "");
    expect(texts.some((x) => x.includes("INV-AED-2"))).toBe(true);
    expect(texts.some((x) => x.includes("INV-USD-1"))).toBe(false);
    expect(byTestId("split-foreign-excluded")!.textContent).toContain(
      "1 documents in another currency"
    );
  });

  it("renders the foreign panel without English words in Arabic", async () => {
    await openMode("ar", "banking.line.matchDocument");
    await pickInvoice("INV-USD-1");
    await setInput("input-foreign-amount", "299");
    const panel = byTestId("foreign-doc-match")!;
    // Currency codes and numbers are data; any other Latin word is untranslated copy.
    const words = (panel.textContent ?? "").replace(/\b[A-Z]{3}\b/g, "").match(/[A-Za-z]{2,}/g);
    expect(words).toBeNull();
    expect(panel.textContent).toMatch(/[؀-ۿ]/);
  });
});

describe("cross-currency transfer other amount (T-433)", () => {
  async function pickOtherAccount(name: string) {
    const combo =
      byTestId("bank-line-actions")!.querySelectorAll<HTMLElement>('[role="combobox"]')[0]!;
    const options = await openSelect(combo);
    await act(async () => options.find((o) => o.textContent?.includes(name))!.click());
    await flush(4);
  }
  const matchCall = () =>
    fetchMock.mock.calls.find(([u]) => String(u).endsWith("/bank-statements/t-1/match"));

  it("shows the input, labelled with the other currency, only for a cross-currency transfer", async () => {
    await openMode("en", "banking.line.transfer");
    expect(byTestId("input-transfer-other-amount")).toBeNull();
    await pickOtherAccount("Dollar");
    expect(byTestId("transfer-other-amount")!.textContent).toContain("(USD)");
    expect((byTestId("button-apply-transfer") as HTMLButtonElement).disabled).toBe(true);
    await pickOtherAccount("Savings");
    expect(byTestId("input-transfer-other-amount")).toBeNull();
    expect((byTestId("button-apply-transfer") as HTMLButtonElement).disabled).toBe(false);
  });

  it("hides the input once a counterpart line is picked", async () => {
    await openMode("en", "banking.line.transfer");
    await pickOtherAccount("Dollar");
    const combos =
      byTestId("bank-line-actions")!.querySelectorAll<HTMLElement>('[role="combobox"]');
    const options = await openSelect(combos[1]!);
    await act(async () => options.find((o) => o.textContent?.includes("USD WIRE"))!.click());
    await flush(4);
    expect(byTestId("input-transfer-other-amount")).toBeNull();
  });

  it("sends otherAmount as a decimal string and no counterpart", async () => {
    await openMode("en", "banking.line.transfer");
    await pickOtherAccount("Dollar");
    await setInput("input-transfer-other-amount", "300.00");
    await act(async () => byTestId("button-apply-transfer")!.click());
    await flush();
    expect(JSON.parse(String((matchCall()![1] as RequestInit).body))).toEqual({
      matchedType: "transfer",
      matchedId: "a-2",
      otherAmount: "300.00",
    });
  });

  it("explains a 422 in plain words, never the raw server text", async () => {
    matchReply = () =>
      json({ code: "COUNTERPART_AMOUNT_MISMATCH", message: "RAW SERVER SENTENCE" }, 422);
    await openMode("en", "banking.line.transfer");
    await pickOtherAccount("Dollar");
    await setInput("input-transfer-other-amount", "10");
    await act(async () => byTestId("button-apply-transfer")!.click());
    await flush();
    const text = document.body.textContent ?? "";
    expect(text).toContain("too far from the exchange rate");
    expect(text).not.toContain("RAW SERVER SENTENCE");
  });

  it("explains TRANSFER_COUNTERPART_REQUIRED in plain words", async () => {
    matchReply = () => json({ code: "TRANSFER_COUNTERPART_REQUIRED", message: "RAW" }, 422);
    await openMode("en", "banking.line.transfer");
    await pickOtherAccount("Dollar");
    await setInput("input-transfer-other-amount", "300");
    await act(async () => byTestId("button-apply-transfer")!.click());
    await flush();
    expect(document.body.textContent).toContain("Enter the amount in the other account's currency");
  });

  it("renders the input without English words in Arabic", async () => {
    await openMode("ar", "banking.line.transfer");
    await pickOtherAccount("Dollar");
    const words = (byTestId("transfer-other-amount")!.textContent ?? "")
      .replace(/\b[A-Z]{3}\b/g, "")
      .match(/[A-Za-z]{2,}/g);
    expect(words).toBeNull();
  });
});

describe("foreign match helpers", () => {
  it("computes the cash leg like the server and filters split documents by currency", () => {
    expect(cashLegFils("invoice", 30000, 3.5)).toBe(105000);
    expect(cashLegFils("bill", 29900, 3.5)).toBe(104650);
    // T-472: 86.00 x 3.6725 = 315.835 rounds half-up to 315.84 for both document types.
    expect(cashLegFils("invoice", 8600, 3.6725)).toBe(31584);
    expect(cashLegFils("bill", 8600, 3.6725)).toBe(31584);
    // Out-of-range typed input must not throw during render.
    expect(() => cashLegFils("invoice", 1e16, 3.6725)).not.toThrow();
    expect(cashLegFils("invoice", 1e16, 3.6725)).toBe(0);
    expect(() => cashLegFils("bill", 8600, 1e15)).not.toThrow();
    const docs = [{ currency: "USD" }, { currency: "aed" }, { currency: null }];
    expect(splitEligibleDocuments(docs, "AED")).toEqual([{ currency: "aed" }, { currency: null }]);
  });
});
