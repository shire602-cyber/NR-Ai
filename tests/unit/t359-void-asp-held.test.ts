// @vitest-environment jsdom
/**
 * T-359: Void is disabled for documents the e-invoicing ASP already holds. The truth table mirrors
 * `assertNoDeliveredEInvoice` (server/services/einvoice/store.ts); the render test opens the credit
 * note row menu with a held and a never-submitted credit note.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { isAspHeld } from "../../client/src/lib/einvoiceVoid";
import { loadLocale } from "../../client/src/lib/i18n";
import CreditNotes from "../../client/src/pages/CreditNotes";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "c-1", isLoading: false }),
}));
vi.mock("@/hooks/useCompanyPermission", () => ({
  useCompanyPermission: () => ({ can: () => true, gate: () => ({}), gateApproval: () => ({}) }),
}));
vi.mock("@/hooks/useSubscription", () => ({
  useSubscription: () => ({ canAccess: () => true, isLoading: false }),
}));

describe("T-359: isAspHeld mirrors the server rule", () => {
  it.each([
    ["never submitted", {}, false],
    ["null fields", { einvoiceStatus: null, einvoiceProviderMessageId: null }, false],
    ["generated only", { einvoiceStatus: "generated" }, false],
    ["submitted", { einvoiceStatus: "submitted" }, true],
    ["accepted", { einvoiceStatus: "accepted" }, true],
    ["cleared on the document row", { doc: { status: "cleared" } }, true],
    ["failed without provider id", { einvoiceStatus: "failed" }, false],
    ["delivered", { doc: { status: "generated", deliveryStatus: "delivered" } }, true],
    ["reported", { doc: { status: "generated", reportingStatus: "reported" } }, true],
    ["provider message id on the invoice", { einvoiceProviderMessageId: "m-1" }, true],
    [
      "rejected with provider message id",
      { einvoiceStatus: "rejected", einvoiceProviderMessageId: "m-1" },
      true,
    ],
    [
      "provider id but cancelled",
      { einvoiceStatus: "cancelled", einvoiceProviderMessageId: "m" },
      false,
    ],
    [
      "provider id on doc, doc cancelled",
      { doc: { status: "cancelled", providerMessageId: "m" } },
      false,
    ],
  ] as const)("%s", (_name, input, expected) => {
    expect(isAspHeld(input)).toBe(expected);
  });

  it("is false for missing input", () => {
    expect(isAspHeld(null)).toBe(false);
    expect(isAspHeld(undefined)).toBe(false);
  });
});

describe("T-359: credit note Void control", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeAll(async () => {
    await Promise.all([loadLocale("en"), loadLocale("ar")]);
  });
  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    vi.unstubAllGlobals();
  });

  const row = (id: string, extra: Record<string, unknown>) => ({
    id,
    companyId: "c-1",
    number: `CN-${id}`,
    customerName: `Customer ${id}`,
    date: "2026-03-01",
    reason: "r",
    lines: [],
    subtotal: 100,
    vatAmount: 5,
    total: 105,
    currency: "AED",
    status: "issued",
    ...extra,
  });

  it("is disabled for an accepted credit note and enabled for a never-submitted one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("[]", { headers: { "content-type": "application/json" } }))
    );
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    qc.setQueryData(
      ["/api/companies", "c-1", "credit-notes"],
      [row("held", { einvoiceStatus: "accepted" }), row("free", { einvoiceStatus: null })]
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(CreditNotes)));
    });

    const voidItemFor = async (index: number) => {
      const triggers = container.querySelectorAll<HTMLButtonElement>(
        "tbody button[aria-haspopup='menu']"
      );
      await act(async () => {
        triggers[index].dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false })
        );
      });
      const item = document.body.querySelector<HTMLElement>(
        "[data-testid^='button-void-credit-note-']"
      )!;
      return item;
    };

    const heldItem = await voidItemFor(0);
    expect(heldItem.getAttribute("data-testid")).toBe("button-void-credit-note-held");
    expect(heldItem.getAttribute("aria-disabled")).toBe("true");
    expect(heldItem.getAttribute("title")).toMatch(/issue a credit note instead/i);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    const freeItem = await voidItemFor(1);
    expect(freeItem.getAttribute("data-testid")).toBe("button-void-credit-note-free");
    expect(freeItem.getAttribute("aria-disabled")).toBeNull();
    expect(freeItem.getAttribute("title")).toBeNull();
  });
});
