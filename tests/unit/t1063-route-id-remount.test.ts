// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Route, Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { loadLocale, t, useI18n } from "@/lib/i18n";

const COMPANY_ID = "c0000000-0000-4000-8000-000000000001";

const mockState = vi.hoisted(() => ({
  fixtures: {} as Record<string, unknown>,
  calls: [] as Array<{ method: string; url: string; body: unknown }>,
  writeHandler: null as null | ((method: string, url: string, body: unknown) => unknown),
  toast: vi.fn(),
  setActiveClientCompany: vi.fn(async () => undefined),
}));

vi.mock("@/lib/queryClient", async () => {
  const { QueryClient } = await import("@tanstack/react-query");
  const lookup = (path: string): unknown => {
    if (path in mockState.fixtures) return mockState.fixtures[path];
    const clean = path.split("?")[0];
    if (clean in mockState.fixtures) return mockState.fixtures[clean];
    if (path.includes("/invoices?limit=")) return { items: [], nextCursor: null };
    return [];
  };
  const keyToPath = (key: readonly unknown[]): string =>
    key
      .filter((p) => p !== undefined && p !== null && typeof p !== "object")
      .map(String)
      .join("/")
      .replace(/\/+/g, "/");
  const apiRequest = vi.fn(async (method: string, url: string, body?: unknown) => {
    mockState.calls.push({ method, url, body });
    if (method === "GET") return lookup(url);
    if (mockState.writeHandler) return await mockState.writeHandler(method, url, body);
    return { id: "saved-id", status: "draft", number: "DOC-NEW" };
  });
  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Infinity,
        queryFn: async ({ queryKey }) => lookup(keyToPath(queryKey)),
      },
      mutations: { retry: false },
    },
  });
  class ApiError extends Error {
    status = 400;
    body: unknown = null;
  }
  return {
    apiRequest,
    queryClient: qc,
    refreshAfterWrite: vi.fn((queryKey: readonly unknown[]) => {
      void qc.cancelQueries({ queryKey }).then(() => qc.invalidateQueries({ queryKey }));
    }),
    ApiError,
    getQueryFn:
      () =>
      async ({ queryKey }: { queryKey: readonly unknown[] }) =>
        lookup(keyToPath(queryKey)),
    apiFetch: vi.fn(async () => new Response("{}")),
  };
});

vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({
    company: {
      id: COMPANY_ID,
      name: "Synthetic Trading LLC",
      legalName: "Synthetic Trading LLC",
      baseCurrency: "AED",
      country: "AE",
      emirate: "dubai",
      trnVatNumber: "100000000000003",
      businessAddress: "Dubai Marina",
      locale: "en",
    },
    companyId: COMPANY_ID,
    companies: [],
    companyListState: "ready",
    hasNoCompanies: false,
    isLoading: false,
    error: null,
    retryCompanyList: vi.fn(),
  }),
}));

vi.mock("@/hooks/useSubscription", () => ({
  useSubscription: () => ({
    canAccess: () => true,
    canWrite: () => true,
    getRequiredTier: () => "starter",
    isLoading: false,
    planLoading: false,
    isReadOnly: false,
    isFreeTier: false,
  }),
}));

vi.mock("@/hooks/useCompanyPermission", () => ({
  useCompanyPermission: () => ({
    can: () => true,
    canRead: () => true,
    gate: () => ({}),
    gateApproval: () => ({}),
    role: "owner",
    viaFirmAccess: false,
    isLoading: false,
    known: true,
  }),
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockState.toast, toasts: [], dismiss: vi.fn() }),
  toast: (...args: unknown[]) => mockState.toast(...args),
}));

vi.mock("@/hooks/useFirmPermissions", () => ({
  useFirmPermissions: () => ({
    loaded: true,
    membership: { firm: { name: "NR Accounting" }, role: "firm_owner", permissions: [] },
    can: () => true,
    seesAllClients: true,
  }),
}));

vi.mock("@/components/ActiveCompanyProvider", () => ({
  useActiveCompany: () => ({
    company: undefined,
    companyId: COMPANY_ID,
    companies: [],
    isLoading: false,
    error: null,
    isPaused: false,
    refetch: vi.fn(),
    hasNoCompanies: false,
    companyListState: "ready",
    retryCompanyList: vi.fn(),
    isFirmContext: false,
    isSwitchingClient: false,
    setActiveClientCompany: mockState.setActiveClientCompany,
    clearActiveClientCompany: vi.fn(),
  }),
}));

vi.mock("@/hooks/useDisabledFeatures", () => ({
  useDisabledFeatures: () => [],
  routeIsDisabled: () => false,
  useRouteDisabled: () => false,
}));

import { queryClient } from "@/lib/queryClient";
import Quotes from "@/pages/Quotes";
import PurchaseOrders from "@/pages/PurchaseOrders";
import BillPay from "@/pages/BillPay";
import RecurringInvoices from "@/pages/RecurringInvoices";
import Invoices from "@/pages/Invoices";
import JournalEntryDetail from "@/pages/JournalEntryDetail";
import ClientProfile from "@/pages/firm/ClientProfile";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

async function flush(ticks = 4) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mountWithRouter(initialPath: string, element: ReactNode) {
  queryClient.clear();
  const loc = memoryLocation({ path: initialPath });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(Router, { hook: loc.hook, searchHook: loc.searchHook }, element)
      )
    );
  });
  await flush();
  return loc;
}

function writeCalls(method?: string) {
  return mockState.calls.filter((c) => (method ? c.method === method : c.method !== "GET"));
}

beforeAll(async () => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  if (typeof window !== "undefined" && !window.matchMedia) {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: () => ({
        matches: false,
        media: "",
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });
  }
  if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
  await loadLocale("en");
  useI18n.getState().setLocale("en");
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
  }
  root = null;
  container?.remove();
  container = null;
  document.body.innerHTML = "";
  queryClient.clear();
  mockState.fixtures = {};
  mockState.calls = [];
  mockState.writeHandler = null;
  mockState.toast.mockClear();
  mockState.setActiveClientCompany.mockClear();
});

const QUOTE_A = {
  id: "quote-A",
  companyId: COMPANY_ID,
  number: "QT-0001",
  contactId: null,
  customerName: "Alpha Trading LLC",
  customerTrn: "100000000000003",
  date: "2026-01-10",
  expiryDate: "2026-02-10",
  currency: "AED",
  notes: "Quote A draft",
  lines: [
    {
      description: "Consulting",
      quantity: 2,
      unitPrice: 500,
      vatRate: 0.05,
      vatSupplyType: "standard_rated",
    },
  ],
  subtotal: 1000,
  vatAmount: 50,
  total: 1050,
  status: "draft",
};

describe("T-1063: route id changes clear stale drafts and guard writes", () => {
  it("Quotes: navigating from /quotes/quote-A/edit to /quotes/new clears quote A and never PUTs to quote-A", async () => {
    mockState.fixtures = {
      "/api/quotes/quote-A": QUOTE_A,
    };
    const loc = await mountWithRouter("/quotes/quote-A/edit", createElement(Quotes));

    await vi.waitFor(() => {
      const form = document.querySelector("#quote-editor-form");
      const customerInput = form?.querySelector<HTMLInputElement>('input[name="customerName"]');
      expect(form).not.toBeNull();
      expect(customerInput?.value).toBe("Alpha Trading LLC");
    });

    await act(async () => {
      loc.navigate("/quotes/new");
    });
    await flush();

    await vi.waitFor(() => {
      const form = document.querySelector("#quote-editor-form");
      const customerInput = form?.querySelector<HTMLInputElement>('input[name="customerName"]');
      expect(form).not.toBeNull();
      expect(customerInput?.value).toBe("");
    });

    const saveBtn = document.querySelector<HTMLButtonElement>(
      'button[type="submit"][form="quote-editor-form"]'
    );
    expect(saveBtn).not.toBeNull();
    await act(async () => {
      saveBtn!.click();
    });
    await flush();

    const putsToA = writeCalls("PUT").filter((c) => c.url === "/api/quotes/quote-A");
    expect(putsToA).toHaveLength(0);
  });

  it("Quotes: an in-flight save for quote-A finishing after navigating to /quotes/new does not close or reset the new form", async () => {
    mockState.fixtures = {
      "/api/quotes/quote-A": QUOTE_A,
    };
    const inflight = deferred<unknown>();
    mockState.writeHandler = () => inflight.promise;

    const loc = await mountWithRouter("/quotes/quote-A/edit", createElement(Quotes));
    await vi.waitFor(() => {
      const customerInput = document.querySelector<HTMLInputElement>(
        '#quote-editor-form input[name="customerName"]'
      );
      expect(customerInput?.value).toBe("Alpha Trading LLC");
    });

    const saveBtn = document.querySelector<HTMLButtonElement>(
      'button[type="submit"][form="quote-editor-form"]'
    )!;
    await act(async () => {
      saveBtn.click();
    });
    await vi.waitFor(() => {
      expect(writeCalls("PUT").some((c) => c.url === "/api/quotes/quote-A")).toBe(true);
    });

    await act(async () => {
      loc.navigate("/quotes/new");
    });
    await flush();

    const notesEl = await vi.waitFor(() => {
      const el = document.querySelector<HTMLTextAreaElement>(
        '#quote-editor-form textarea[name="notes"]'
      );
      expect(el).not.toBeNull();
      expect(el!.value).toBe("");
      return el!;
    });

    await act(async () => {
      setInputValue(notesEl, "Fresh draft note");
    });

    await act(async () => {
      inflight.resolve({ ...QUOTE_A, notes: "Saved A" });
    });
    await flush();

    expect(document.querySelector("#quote-editor-form")).not.toBeNull();
    expect(
      document.querySelector<HTMLTextAreaElement>('#quote-editor-form textarea[name="notes"]')
        ?.value
    ).toBe("Fresh draft note");
  });

  it("ClientProfile: navigating from company-A to company-B resets edit mode and never PUTs A's draft to company-B", async () => {
    const summaryFor = (id: string, name: string) => ({
      company: {
        id,
        name,
        trnVatNumber: id === "company-A" ? "100000000000001" : "100000000000002",
        emirate: "dubai",
        contactEmail: `${id}@example.com`,
        contactPhone: "+971500000001",
        vatFilingFrequency: "quarterly",
        vatPeriodStartMonth: 1,
        fiscalYearStartMonth: 1,
        serviceScope: ["vat", "bookkeeping"],
      },
      stats: {
        invoiceCount: 2,
        revenueAed: 10000,
        outstandingAr: 1500,
        lastReceiptDate: null,
        lastBankActivityDate: null,
        vatStatus: null,
        assignedStaff: [],
      },
      companyUsers: [],
      recentInvoices: [],
      recentReceipts: [],
    });
    mockState.fixtures = {
      "/api/firm/clients/company-A/summary": summaryFor("company-A", "Alpha Client LLC"),
      "/api/firm/clients/company-B/summary": summaryFor("company-B", "Beta Client LLC"),
    };

    const loc = await mountWithRouter(
      "/firm/clients/company-A",
      createElement(Route, { path: "/firm/clients/:companyId", component: ClientProfile })
    );

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Alpha Client LLC");
    });

    const editBtn = Array.from(document.querySelectorAll("button")).find(
      (b) =>
        b.textContent?.trim() === t.en["firmOps.edit"] &&
        b.getAttribute("data-testid") !== "button-edit-service-scope"
    );
    expect(editBtn).toBeDefined();
    await act(async () => {
      editBtn!.click();
    });
    await flush();

    const firstDetailInput = await vi.waitFor(() => {
      const input = document.querySelector<HTMLInputElement>(
        '[data-testid="client-tab-details"] input'
      );
      expect(input).not.toBeNull();
      return input!;
    });

    await act(async () => {
      setInputValue(firstDetailInput, "Alpha Edited LLC");
    });
    expect(firstDetailInput.value).toBe("Alpha Edited LLC");

    await act(async () => {
      loc.navigate("/firm/clients/company-B");
    });
    await flush();

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Beta Client LLC");
    });

    const saveBtn = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === t.en["pages.saveChanges"]
    );
    if (saveBtn) {
      await act(async () => {
        saveBtn.click();
      });
      await flush();
    }

    expect(saveBtn).toBeUndefined();
    const putsToB = writeCalls("PUT").filter((c) => c.url === "/api/firm/clients/company-B");
    expect(putsToB).toHaveLength(0);
  });

  it("PurchaseOrders: navigating from /purchase-orders/po-A/edit to /purchase-orders/new clears po-A and never PUTs to po-A", async () => {
    mockState.fixtures = {
      "/api/purchase-orders/po-A": {
        id: "po-A",
        companyId: COMPANY_ID,
        number: "PO-0001",
        vendorName: "Vendor Alpha LLC",
        vendorTrn: "",
        date: "2026-01-10",
        expectedDeliveryDate: "2026-01-24",
        currency: "AED",
        notes: "PO A draft",
        lines: [
          { description: "Widgets", quantity: 5, unitPrice: 100, vatRate: 0.05, productId: null },
        ],
        subtotal: 500,
        vatAmount: 25,
        total: 525,
        status: "draft",
      },
    };
    const loc = await mountWithRouter("/purchase-orders/po-A/edit", createElement(PurchaseOrders));

    await vi.waitFor(() => {
      const input = document.querySelector<HTMLInputElement>(
        '#po-editor-form input[name="vendorName"]'
      );
      expect(input?.value).toBe("Vendor Alpha LLC");
    });

    await act(async () => {
      loc.navigate("/purchase-orders/new");
    });
    await flush();

    await vi.waitFor(() => {
      const input = document.querySelector<HTMLInputElement>(
        '#po-editor-form input[name="vendorName"]'
      );
      expect(input).not.toBeNull();
      expect(input!.value).toBe("");
    });

    const saveBtn = document.querySelector<HTMLButtonElement>(
      'button[type="submit"][form="po-editor-form"]'
    );
    expect(saveBtn).not.toBeNull();
    await act(async () => {
      saveBtn!.click();
    });
    await flush();

    expect(writeCalls("PUT").filter((c) => c.url === "/api/purchase-orders/po-A")).toHaveLength(0);
  });

  it("BillPay: navigating from /bill-pay/bill-A/edit to /bill-pay/new clears bill-A and never PATCHes bill-A", async () => {
    mockState.fixtures = {
      "/api/ocr/status": { aiConfigured: false },
      "/api/bills/bill-A": {
        id: "bill-A",
        company_id: COMPANY_ID,
        vendor_id: null,
        vendor_name: "Supplier Alpha LLC",
        vendor_trn: "",
        bill_number: "BILL-001",
        bill_date: "2026-01-10",
        due_date: "2026-02-10",
        currency: "AED",
        exchange_rate: null,
        subtotal: "500.00",
        vat_amount: "25.00",
        total_amount: "525.00",
        amount_paid: "0.00",
        status: "draft",
        reverse_charge: false,
        is_import: false,
        customs_declaration_no: null,
        import_vat_amount: null,
        place_of_supply: null,
        category: null,
        notes: "Bill A draft",
        has_attachment: false,
        attachment_name: null,
        line_items: [
          {
            id: "line-1",
            bill_id: "bill-A",
            description: "Office supplies",
            quantity: "2",
            unit_price: "250.00",
            vat_rate: "5",
            amount: "500.00",
            vat_amount: "25.00",
            account_id: null,
            cost_center_id: null,
            vat_supply_type: "standard_rated",
            reverse_charge: false,
            product_id: null,
            created_at: "2026-01-10T00:00:00Z",
          },
        ],
        payments: [],
      },
    };
    const loc = await mountWithRouter("/bill-pay/bill-A/edit", createElement(BillPay));

    await vi.waitFor(() => {
      const input = document.querySelector<HTMLInputElement>(
        '#bill-editor-form input[name="vendor_name"]'
      );
      expect(input?.value).toBe("Supplier Alpha LLC");
    });

    await act(async () => {
      loc.navigate("/bill-pay/new");
    });
    await flush();

    await vi.waitFor(() => {
      const input = document.querySelector<HTMLInputElement>(
        '#bill-editor-form input[name="vendor_name"]'
      );
      expect(input).not.toBeNull();
      expect(input!.value).toBe("");
    });

    const saveBtn = document.querySelector<HTMLButtonElement>(
      'button[type="submit"][form="bill-editor-form"]'
    );
    expect(saveBtn).not.toBeNull();
    await act(async () => {
      saveBtn!.click();
    });
    await flush();

    const writesToA = writeCalls().filter((c) => c.url.includes("/api/bills/bill-A"));
    expect(writesToA).toHaveLength(0);
  });

  it("RecurringInvoices: navigating from rec-A to /new and to rec-B clears rec-A and never PATCHes rec-A", async () => {
    mockState.fixtures = {
      [`/api/companies/${COMPANY_ID}/recurring-invoices`]: [
        {
          id: "rec-A",
          companyId: COMPANY_ID,
          contactId: null,
          customerName: "Recurring Alpha LLC",
          customerTrn: "",
          currency: "AED",
          frequency: "monthly",
          startDate: "2026-01-01",
          nextRunDate: "2026-02-01",
          endDate: null,
          linesJson: JSON.stringify([
            { description: "Monthly retainer", quantity: 1, unitPrice: 1000, vatRate: 0.05 },
          ]),
          isActive: true,
          totalGenerated: 0,
          autoIssue: true,
          autoSend: false,
          sendToEmail: null,
        },
        {
          id: "rec-B",
          companyId: COMPANY_ID,
          contactId: null,
          customerName: "Recurring Beta LLC",
          customerTrn: "",
          currency: "AED",
          frequency: "quarterly",
          startDate: "2026-01-15",
          nextRunDate: "2026-04-15",
          endDate: null,
          linesJson: JSON.stringify([
            { description: "Quarterly support", quantity: 1, unitPrice: 2000, vatRate: 0.05 },
          ]),
          isActive: true,
          totalGenerated: 0,
          autoIssue: true,
          autoSend: false,
          sendToEmail: null,
        },
      ],
    };
    const loc = await mountWithRouter(
      "/recurring-invoices/rec-A/edit",
      createElement(RecurringInvoices)
    );

    await vi.waitFor(() => {
      const input = document.querySelector<HTMLInputElement>(
        '#recurring-editor-form input[name="customerName"]'
      );
      expect(input?.value).toBe("Recurring Alpha LLC");
    });

    await act(async () => {
      loc.navigate("/recurring-invoices/new");
    });
    await flush();

    await vi.waitFor(() => {
      const input = document.querySelector<HTMLInputElement>(
        '#recurring-editor-form input[name="customerName"]'
      );
      expect(input).not.toBeNull();
      expect(input!.value).toBe("");
    });

    const saveNewBtn = document.querySelector<HTMLButtonElement>(
      'button[type="submit"][form="recurring-editor-form"]'
    )!;
    await act(async () => {
      saveNewBtn.click();
    });
    await flush();

    expect(
      writeCalls("PATCH").filter((c) => c.url === "/api/recurring-invoices/rec-A")
    ).toHaveLength(0);

    await act(async () => {
      loc.navigate("/recurring-invoices/rec-B/edit");
    });
    await flush();

    await vi.waitFor(() => {
      const input = document.querySelector<HTMLInputElement>(
        '#recurring-editor-form input[name="customerName"]'
      );
      expect(input?.value).toBe("Recurring Beta LLC");
    });

    const saveBBtn = document.querySelector<HTMLButtonElement>(
      'button[type="submit"][form="recurring-editor-form"]'
    )!;
    await act(async () => {
      saveBBtn.click();
    });
    await flush();

    expect(
      writeCalls("PATCH").filter((c) => c.url === "/api/recurring-invoices/rec-A")
    ).toHaveLength(0);
    expect(
      writeCalls("PATCH").filter((c) => c.url === "/api/recurring-invoices/rec-B")
    ).toHaveLength(1);
  });

  it("Invoices: navigating from /invoices/inv-A/edit to /invoices/new clears inv-A and never PUTs to inv-A", async () => {
    mockState.fixtures = {
      [`/api/companies/${COMPANY_ID}/einvoicing/settings`]: { scope: { scope: null } },
      "/api/invoices/inv-A": {
        id: "inv-A",
        companyId: COMPANY_ID,
        number: "INV-2026-00001",
        customerName: "Invoice Alpha LLC",
        customerTrn: "100000000000003",
        contactId: null,
        placeOfSupplyEmirate: "dubai",
        date: "2026-01-10",
        paymentTerms: "net30",
        dueDate: "2026-02-09",
        notes: "Invoice A draft",
        documentLanguage: "company",
        currency: "AED",
        exchangeRate: null,
        status: "draft",
        subtotal: 1000,
        vatAmount: 50,
        total: 1050,
        lines: [
          {
            description: "Advisory services",
            quantity: 1,
            unitPrice: 1000,
            vatRate: 0.05,
            vatSupplyType: "standard_rated",
          },
        ],
      },
    };
    const loc = await mountWithRouter("/invoices/inv-A/edit", createElement(Invoices));

    await vi.waitFor(() => {
      const input = document.querySelector<HTMLInputElement>(
        '#invoice-editor-form [data-testid="input-customer-name"]'
      );
      expect(input?.value).toBe("Invoice Alpha LLC");
    });

    await act(async () => {
      loc.navigate("/invoices/new");
    });
    await flush();

    await vi.waitFor(() => {
      const input = document.querySelector<HTMLInputElement>(
        '#invoice-editor-form [data-testid="input-customer-name"]'
      );
      expect(input).not.toBeNull();
      expect(input!.value).toBe("");
    });

    const saveBtn = document.querySelector<HTMLButtonElement>(
      'button[type="submit"][form="invoice-editor-form"]'
    );
    expect(saveBtn).not.toBeNull();
    await act(async () => {
      saveBtn!.click();
    });
    await flush();

    expect(writeCalls("PUT").filter((c) => c.url === "/api/invoices/inv-A")).toHaveLength(0);
  });

  it("JournalEntryDetail: navigating from je-A to je-B closes open dialogs, clears reversal reason, and never writes to je-A", async () => {
    const entryFor = (id: string, entryNumber: string, memo: string) => ({
      id,
      companyId: COMPANY_ID,
      entryNumber,
      date: "2026-01-10",
      memo,
      status: "posted",
      lifecycleStatus: "posted",
      source: "manual",
      sourceId: null,
      entryKind: "standard",
      approvalStatus: null,
      createdBy: "Accountant",
      reversedByEntryId: null,
      reversalOf: null,
      reversedByEntry: null,
      reversalOfEntry: null,
      createdAt: "2026-01-10T10:00:00Z",
      lines: [
        {
          id: `${id}-l1`,
          entryId: id,
          accountId: "acc-1",
          debit: 100,
          credit: 0,
          description: "Debit",
          account: { id: "acc-1", code: "1010", nameEn: "Cash", nameAr: null, type: "asset" },
        },
        {
          id: `${id}-l2`,
          entryId: id,
          accountId: "acc-2",
          debit: 0,
          credit: 100,
          description: "Credit",
          account: { id: "acc-2", code: "4010", nameEn: "Sales", nameAr: null, type: "income" },
        },
      ],
    });
    mockState.fixtures = {
      "/api/journal/je-A": entryFor("je-A", "JE-0001", "Entry A memo"),
      "/api/journal/je-B": entryFor("je-B", "JE-0002", "Entry B memo"),
    };

    const loc = await mountWithRouter(
      "/journal/je-A",
      createElement(Route, { path: "/journal/:id", component: JournalEntryDetail })
    );

    const reverseBtnA = await vi.waitFor(() => {
      expect(document.body.textContent).toContain("JE-0001");
      const btn = document.querySelector<HTMLButtonElement>('[data-testid="button-reverse-entry"]');
      expect(btn).not.toBeNull();
      return btn!;
    });

    await act(async () => {
      reverseBtnA.click();
    });
    await flush();

    const reasonInputA = await vi.waitFor(() => {
      const input = document.querySelector<HTMLInputElement>(
        '[data-testid="input-reversal-reason"]'
      );
      expect(input).not.toBeNull();
      return input!;
    });

    await act(async () => {
      setInputValue(reasonInputA, "Mistake on A");
    });
    expect(reasonInputA.value).toBe("Mistake on A");

    await act(async () => {
      loc.navigate("/journal/je-B");
    });
    await flush();

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("JE-0002");
    });

    // Dialog from je-A was closed on remount.
    expect(document.querySelector('[data-testid="input-reversal-reason"]')).toBeNull();

    // Re-opening reverse dialog on je-B starts with a blank reason.
    const reverseBtnB = document.querySelector<HTMLButtonElement>(
      '[data-testid="button-reverse-entry"]'
    )!;
    await act(async () => {
      reverseBtnB.click();
    });
    await flush();

    const reasonInputB = await vi.waitFor(() => {
      const input = document.querySelector<HTMLInputElement>(
        '[data-testid="input-reversal-reason"]'
      );
      expect(input).not.toBeNull();
      return input!;
    });
    expect(reasonInputB.value).toBe("");
    expect(writeCalls().filter((c) => c.url.includes("/api/journal/je-A"))).toHaveLength(0);
  });
});
