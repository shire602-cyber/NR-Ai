// @vitest-environment jsdom
/**
 * T-116: the customer portal KPI cards never add invoices in different currencies. A contact with
 * a USD and an AED open invoice sees one figure per currency; a single-currency contact still
 * sees one figure. Renders the real page with the portal API stubbed.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Route, Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const info = {
  customerName: "Acme",
  customerNameAr: null,
  contactPerson: null,
  companyId: "c1",
  companyName: "Al Noor Trading",
  companyLogo: null,
  preferredLanguage: null,
  companyLocale: "en",
  onlinePayment: { available: false, status: "off" },
};

const invoice = (id: string, currency: string, total: number, amountDue: number) => ({
  id,
  number: id,
  date: "2026-03-01",
  dueDate: "2026-04-01",
  currency,
  total,
  amountDue,
  invoiceType: "tax_invoice",
  paymentStatus: "unpaid",
  status: "sent",
});

function stubApi(invoices: ReturnType<typeof invoice>[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const u = String(url);
      const body = u.endsWith("/overview")
        ? { info, invoices }
        : u.endsWith("/statement")
          ? { asOf: "2026-01-01", sections: [] }
          : [];
      return new Response(JSON.stringify(body), { status: 200 });
    })
  );
}

async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => await new Promise((r) => setTimeout(r, 20)));
}

async function renderPortal() {
  const { default: CustomerPortal } = await import("../../client/src/pages/CustomerPortal");
  const { hook } = memoryLocation({ path: "/portal/tok123" });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          Router,
          { hook },
          createElement(Route, { path: "/portal/:token", component: CustomerPortal })
        )
      )
    );
  });
  await settle();
}

const kpi = (id: string) =>
  container.querySelector<HTMLElement>(`[data-testid="${id}"]`)?.textContent ?? "";

beforeAll(async () => {
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(async () => {
  localStorage.clear();
  const { useI18n } = await import("../../client/src/lib/i18n");
  act(() => useI18n.getState().setLocale("en"));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("T-116 customer portal KPIs by currency", () => {
  it("shows one figure per currency and never a summed one for mixed currencies", async () => {
    // The newest invoice is USD; the old code labelled the sum of both as USD 1,500.00.
    stubApi([invoice("INV-USD", "USD", 1000, 1000), invoice("INV-AED", "AED", 600, 500)]);
    await renderPortal();

    const outstanding = kpi("portal-kpi-outstanding");
    expect(outstanding).not.toMatch(/1,500\.00/);
    expect(kpi("portal-kpi-outstanding-USD")).toMatch(/USD.*1,000\.00|1,000\.00.*USD/);
    expect(kpi("portal-kpi-outstanding-AED")).toMatch(/AED.*500\.00|500\.00.*AED/);

    const paid = kpi("portal-kpi-paid");
    expect(paid).not.toMatch(/1,100\.00/);
    expect(kpi("portal-kpi-paid-USD")).toMatch(/0\.00/);
    expect(kpi("portal-kpi-paid-AED")).toMatch(/100\.00/);
    expect(kpi("portal-kpi-invoices")).toMatch(/2/);
  });

  it("keeps a single figure for a single-currency contact", async () => {
    stubApi([invoice("INV-1", "AED", 600, 500), invoice("INV-2", "AED", 400, 400)]);
    await renderPortal();

    expect(kpi("portal-kpi-outstanding")).toMatch(/900\.00/);
    expect(kpi("portal-kpi-paid")).toMatch(/100\.00/);
  });
});
