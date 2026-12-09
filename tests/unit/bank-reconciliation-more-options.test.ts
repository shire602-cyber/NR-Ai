// @vitest-environment jsdom
/**
 * T-810: BankLineActions keeps Create entry and Match to one invoice or bill visible in the
 * primary row, collapses Other ways to reconcile and its nested More options disclosure (Split,
 * Transfer, Exclude) by default, and leaves mode switching and transfer submission unchanged.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAuthHint, setAuthHint } from "../../client/src/lib/authHint";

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
    if (url.endsWith("/match")) return json({});
    if (url.endsWith("/bank-accounts"))
      return json([
        { id: "a-1", nameEn: "Operating", bankName: "ADCB", currency: "AED", isActive: true },
        { id: "a-2", nameEn: "Dollar", bankName: "ADCB", currency: "USD", isActive: true },
        { id: "a-3", nameEn: "Savings", bankName: "ADCB", currency: "AED", isActive: true },
      ]);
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

async function mountPage(locale: "en" | "ar" = "en") {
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
}

function actionButton(label: string): HTMLButtonElement {
  const button = Array.from(
    byTestId("bank-line-actions")!.querySelectorAll<HTMLButtonElement>("button")
  ).find((b) => b.textContent?.trim() === label);
  expect(button).toBeDefined();
  return button!;
}

function controlledRegion(trigger: HTMLButtonElement): HTMLElement {
  const id = trigger.getAttribute("aria-controls");
  expect(id).toBeTruthy();
  const region = document.getElementById(id!);
  expect(region).not.toBeNull();
  return region!;
}

describe("bank reconciliation dialog more options disclosure (T-810)", () => {
  it("keeps Create entry and Match to one invoice or bill visible by default", async () => {
    await mountPage("en");
    for (const label of ["Create entry", "Match to one invoice or bill"]) {
      const button = actionButton(label);
      expect(button.closest('[role="region"][hidden]')).toBeNull();
      expect(button.closest('[role="region"]')).toBeNull();
    }
  });

  it("collapses Other ways and More options by default, revealing them on click", async () => {
    await mountPage("en");
    const otherTrigger = actionButton("Other ways to reconcile");
    const otherRegion = controlledRegion(otherTrigger);
    expect(otherTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(otherRegion.getAttribute("role")).toBe("region");
    expect(otherRegion.hasAttribute("hidden")).toBe(true);

    const moreTrigger = actionButton("More options");
    const moreRegion = controlledRegion(moreTrigger);
    expect(moreTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(moreRegion.hasAttribute("hidden")).toBe(true);

    const secondaryLabels = [
      "Split across invoices / bills",
      "Transfer between accounts",
      "Exclude",
    ];
    for (const label of secondaryLabels) {
      const nearestRegion = actionButton(label).closest<HTMLElement>('[role="region"]');
      expect(nearestRegion).toBe(moreRegion);
      expect(nearestRegion!.hasAttribute("hidden")).toBe(true);
    }

    await act(async () => otherTrigger.click());
    expect(otherTrigger.getAttribute("aria-expanded")).toBe("true");
    expect(otherRegion.hasAttribute("hidden")).toBe(false);
    // Expanding the outer disclosure still keeps More options collapsed until clicked.
    expect(moreRegion.hasAttribute("hidden")).toBe(true);

    await act(async () => moreTrigger.click());
    expect(moreTrigger.getAttribute("aria-expanded")).toBe("true");
    expect(moreRegion.hasAttribute("hidden")).toBe(false);
    for (const label of secondaryLabels) {
      const button = actionButton(label);
      expect(button.closest('[role="region"]')?.hasAttribute("hidden")).toBe(false);
      expect(button.closest('[role="region"][hidden]')).toBeNull();
    }
  });

  it("switches to Transfer after expanding and posts the unchanged payload", async () => {
    await mountPage("en");
    await act(async () => actionButton("Other ways to reconcile").click());
    await act(async () => actionButton("More options").click());
    await act(async () => actionButton("Transfer between accounts").click());
    await flush(4);

    const applyButton = byTestId("button-apply-transfer");
    expect(applyButton).not.toBeNull();
    expect(applyButton!.closest('[role="region"][hidden]')).toBeNull();

    const combo =
      byTestId("bank-line-actions")!.querySelectorAll<HTMLElement>('[role="combobox"]')[0]!;
    const options = await openSelect(combo);
    await act(async () => options.find((o) => o.textContent?.includes("Dollar"))!.click());
    await flush(4);
    await setInput("input-transfer-other-amount", "300.00");
    await act(async () => byTestId("button-apply-transfer")!.click());
    await flush();

    const call = fetchMock.mock.calls.find(([u]) =>
      String(u).endsWith("/bank-statements/t-1/match")
    )!;
    expect(call).toBeDefined();
    expect((call[1] as RequestInit).method).toBe("POST");
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({
      matchedType: "transfer",
      matchedId: "a-2",
      otherAmount: "300.00",
    });
  });
});
