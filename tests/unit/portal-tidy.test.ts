// @vitest-environment jsdom
/**
 * Customer portal presentation tidy-ups:
 * - T-2024: document upload toast uses portal.uploaded and drops the unused NR Accounting key.
 * - T-2031: desktop top bar hides repeated page titles on routes that render their own PageHeader.
 * - T-2034: invoice filter tabs hide empty buckets once loaded while keeping All, loading, and the
 *   currently selected tab.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class ApiError extends Error {
    constructor(
      message: string,
      public status: number,
      public body?: Record<string, unknown>,
      public rawMessage: string = message
    ) {
      super(message);
    }
  }
  const apiRequest = vi.fn();
  const portalQuery = (path: string, selection: string | null = null) => ({
    queryKey: [path.replace(/^\/api\/client-portal\//, "portal-"), selection] as const,
    queryFn: () => apiRequest("GET", path),
  });
  return { ApiError, apiRequest, portalQuery };
});

vi.mock("../../client/src/lib/queryClient", () => ({
  ApiError: mocks.ApiError,
  apiRequest: mocks.apiRequest,
  portalQuery: mocks.portalQuery,
  queryClient: new (class {})(),
}));
vi.mock("../../client/src/hooks/useSessionActions", () => ({
  useSessionActions: () => ({ signOut: vi.fn(async () => undefined) }),
}));
vi.mock("../../client/src/hooks/useCompanyPermission", () => ({
  useCompanyPermission: () => ({ can: () => true, gate: () => ({}) }),
}));

import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { PortalLayout } from "../../client/src/components/layout/PortalLayout";
import {
  PortalInvoiceList,
  type PortalInvoice,
} from "../../client/src/components/portal/PortalInvoiceList";
import { PortalAccountScope } from "../../client/src/lib/portal-scope";
import { setSelectedPortalAccount } from "../../client/src/lib/portal-state";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const repoRoot = process.cwd();

let container: HTMLDivElement | undefined;
let root: Root | undefined;

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount(node: ReactElement, client?: QueryClient) {
  const qc = client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(QueryClientProvider, { client: qc }, node));
  });
  await flush();
  return qc;
}

async function unmount() {
  if (root) {
    await act(async () => root?.unmount());
    root = undefined;
  }
  container?.remove();
  container = undefined;
  document.body.innerHTML = "";
}

const byId = (id: string) => container?.querySelector<HTMLElement>(`[data-testid="${id}"]`) ?? null;

function makeInvoice(
  over: Partial<PortalInvoice> & Pick<PortalInvoice, "id" | "number" | "paymentStatus">
): PortalInvoice {
  return {
    invoiceType: over.paymentStatus === "credit" ? "credit_note" : "invoice",
    date: "2026-10-01",
    dueDate: over.paymentStatus === "credit" ? null : "2026-10-31",
    currency: "AED",
    total: 100,
    amountDue: over.paymentStatus === "paid" || over.paymentStatus === "credit" ? 0 : 100,
    einvoice: null,
    ...over,
  };
}

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  (globalThis as any).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (Element.prototype as any).scrollIntoView ??= () => {};
  (Element.prototype as any).hasPointerCapture ??= () => false;
});

beforeEach(() => {
  mocks.apiRequest.mockReset();
  window.sessionStorage.clear();
  window.localStorage.clear();
  useI18n.setState({ locale: "en" });
  document.documentElement.dir = "ltr";
});

afterEach(async () => {
  await unmount();
  window.history.replaceState(null, "", "/");
});

describe("customer portal tidy-ups", () => {
  // T-2024: source inspection on purpose — the upload toast is only reached through a file input
  // plus an upload request, which the e2e flow covers.
  it("[T-2024] upload toast uses portal.uploaded and removes the unused NR Accounting key", () => {
    const src = readFileSync(join(repoRoot, "client/src/pages/portal/PortalDocuments.tsx"), "utf8");
    expect(src).toContain('translateNow("portal.uploaded")');
    expect(src).not.toContain("toasts.nrAccountingCanNowSeeYourFile");

    const enToasts = JSON.parse(
      readFileSync(join(repoRoot, "client/src/locales/en/toasts.json"), "utf8")
    ) as Record<string, string>;
    const arToasts = JSON.parse(
      readFileSync(join(repoRoot, "client/src/locales/ar/toasts.json"), "utf8")
    ) as Record<string, string>;
    expect(
      Object.prototype.hasOwnProperty.call(enToasts, "toasts.nrAccountingCanNowSeeYourFile")
    ).toBe(false);
    expect(
      Object.prototype.hasOwnProperty.call(arToasts, "toasts.nrAccountingCanNowSeeYourFile")
    ).toBe(false);

    const enPortal = JSON.parse(
      readFileSync(join(repoRoot, "client/src/locales/en/portal.json"), "utf8")
    ) as Record<string, string>;
    expect(enPortal["portal.uploaded"]).toBeTruthy();
    expect(enPortal["portal.uploaded"]).not.toContain("NR Accounting");
  });

  // T-2031: desktop top bar omits the page title on routes that own a PageHeader heading while
  // keeping document.title intact and showing the fallback title on unknown routes.
  it("[T-2031] hides desktop bar title on heading-owning routes and keeps fallback", async () => {
    const enShell = JSON.parse(
      readFileSync(join(repoRoot, "client/src/locales/en/shell.json"), "utf8")
    ) as Record<string, string>;
    const enPortal = JSON.parse(
      readFileSync(join(repoRoot, "client/src/locales/en/portal.json"), "utf8")
    ) as Record<string, string>;

    const setupSupplier = () => {
      mocks.apiRequest.mockImplementation(async (_m: string, url: string) =>
        url.endsWith("/company")
          ? {
              name: "Gulf Horizon Logistics LLC",
              logoUrl: null,
              firmName: null,
              portalAccountId: "a1",
            }
          : url.endsWith("/accounts")
            ? [
                {
                  id: "a1",
                  company: { id: "c1", name: "Gulf Horizon Logistics LLC", logoUrl: null },
                  customer: { id: "k1", name: "Buyer", nameAr: null },
                },
              ]
            : []
      );
      setSelectedPortalAccount("a1");
    };

    setupSupplier();
    window.history.replaceState(null, "", "/client-portal/invoices");
    await mount(createElement(PortalLayout, null, createElement("div", null, "body")));
    const invoicesHeader = container!.querySelector("header")!;
    expect(invoicesHeader.textContent).not.toContain(enShell["shell.portalInvoices"]);
    expect(invoicesHeader.querySelector("span.hidden.md\\:inline")).toBeNull();
    expect(document.title).toBe(`${enShell["shell.portalInvoices"]} · Gulf Horizon Logistics LLC`);

    await unmount();

    setupSupplier();
    window.history.replaceState(null, "", "/client-portal/account");
    await mount(createElement(PortalLayout, null, createElement("div", null, "body")));
    const accountHeader = container!.querySelector("header")!;
    expect(accountHeader.textContent).not.toContain(enPortal["portal.account.nav"]);
    expect(accountHeader.querySelector("span.hidden.md\\:inline")).toBeNull();
    expect(document.title).toBe(`${enPortal["portal.account.nav"]} · Gulf Horizon Logistics LLC`);

    await unmount();

    setupSupplier();
    window.history.replaceState(null, "", "/client-portal/unknown");
    await mount(createElement(PortalLayout, null, createElement("div", null, "body")));
    const unknownHeader = container!.querySelector("header")!;
    expect(unknownHeader.textContent).toContain(enShell["shell.portalFallbackTitle"]);
    expect(unknownHeader.querySelector("span.hidden.md\\:inline")?.textContent).toBe(
      enShell["shell.portalFallbackTitle"]
    );
    expect(document.title).toBe(
      `${enShell["shell.portalFallbackTitle"]} · Gulf Horizon Logistics LLC`
    );
  });

  // T-2034: hide empty invoice filter tabs once loaded, and show all five tabs while loading.
  it("[T-2034] hides empty filter tabs once loaded and shows all while loading", async () => {
    const paidOnly = [makeInvoice({ id: "i1", number: "INV-1", paymentStatus: "paid" })];
    await mount(
      createElement(
        PortalAccountScope.Provider,
        { value: "a1" },
        createElement(PortalInvoiceList, {
          invoices: paidOnly,
          loading: false,
          onlinePayment: false,
        })
      )
    );
    expect(byId("portal-filter-all")).not.toBeNull();
    expect(byId("portal-filter-paid")).not.toBeNull();
    expect(byId("portal-filter-unpaid")).toBeNull();
    expect(byId("portal-filter-overdue")).toBeNull();
    expect(byId("portal-filter-credit")).toBeNull();

    await unmount();

    await mount(
      createElement(
        PortalAccountScope.Provider,
        { value: "a1" },
        createElement(PortalInvoiceList, {
          invoices: undefined,
          loading: true,
          onlinePayment: false,
        })
      )
    );
    expect(byId("portal-filter-all")).not.toBeNull();
    expect(byId("portal-filter-unpaid")).not.toBeNull();
    expect(byId("portal-filter-overdue")).not.toBeNull();
    expect(byId("portal-filter-paid")).not.toBeNull();
    expect(byId("portal-filter-credit")).not.toBeNull();
  });

  // T-2034: keep the selected tab visible alongside non-empty tabs even if its count drops to 0.
  it("[T-2034] keeps the selected paid tab visible alongside a credit invoice tab", async () => {
    const paidInvoice = makeInvoice({ id: "i1", number: "INV-1", paymentStatus: "paid" });
    const creditInvoice = makeInvoice({ id: "c1", number: "CN-1", paymentStatus: "credit" });
    const qc = await mount(
      createElement(
        PortalAccountScope.Provider,
        { value: "a1" },
        createElement(PortalInvoiceList, {
          invoices: [paidInvoice],
          loading: false,
          onlinePayment: false,
        })
      )
    );
    const paidTab = byId("portal-filter-paid");
    expect(paidTab).not.toBeNull();
    await act(async () => {
      paidTab!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(byId("portal-filter-paid")?.getAttribute("aria-pressed")).toBe("true");

    await act(async () => {
      root!.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(
            PortalAccountScope.Provider,
            { value: "a1" },
            createElement(PortalInvoiceList, {
              invoices: [creditInvoice],
              loading: false,
              onlinePayment: false,
            })
          )
        )
      );
    });
    await flush();

    expect(byId("portal-filter-all")).not.toBeNull();
    expect(byId("portal-filter-paid")).not.toBeNull();
    expect(byId("portal-filter-paid")?.getAttribute("aria-pressed")).toBe("true");
    expect(byId("portal-filter-credit")).not.toBeNull();
    expect(byId("portal-filter-unpaid")).toBeNull();
    expect(byId("portal-filter-overdue")).toBeNull();
  });
});
