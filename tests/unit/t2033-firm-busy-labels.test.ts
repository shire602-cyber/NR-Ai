// @vitest-environment jsdom
/**
 * T-2033: Firm pending-mutation busy labels come from i18n catalogs so Arabic users
 * never see English "Creating...", "Switching..." or "Saving..." while requests are pending.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Route, Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CLIENT_ID = "11111111-1111-4111-8111-111111111111";

const state = vi.hoisted(() => ({
  fixtures: {} as Record<string, unknown>,
  pendingRequests: new Set<string>(),
  requests: [] as Array<{ method: string; url: string }>,
}));

vi.mock("../../client/src/lib/queryClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../client/src/lib/queryClient")>();
  const { QueryClient: QC } = await import("@tanstack/react-query");
  const queryClient = new QC({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Infinity,
        queryFn: async ({ queryKey }) => {
          const url = String(queryKey[0]);
          return state.fixtures[url] ?? [];
        },
      },
      mutations: { retry: false },
    },
  });
  return {
    ...actual,
    queryClient,
    apiRequest: vi.fn((method: string, url: string) => {
      state.requests.push({ method, url });
      if (state.pendingRequests.has(`${method} ${url}`)) {
        return new Promise(() => undefined);
      }
      return Promise.resolve({});
    }),
  };
});

vi.mock("../../client/src/components/ActiveCompanyProvider", () => ({
  useActiveCompany: () => ({
    setActiveClientCompany: vi.fn(async () => undefined),
    isFirmContext: false,
    company: undefined,
  }),
}));

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

beforeAll(async () => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {
        return undefined;
      }
      unobserve() {
        return undefined;
      }
      disconnect() {
        return undefined;
      }
    };
  }
  const { loadLocale, loadFirmNamespaces } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar"), loadFirmNamespaces("ar")]);
});

const ownerContext = {
  membership: {
    firm: { name: "NR" },
    role: "firm_owner",
    permissions: [
      "firm.clients.read",
      "firm.clients.all",
      "firm.clients.create",
      "firm.clients.write",
    ],
  },
};

const clientSummary = () => ({
  company: {
    id: CLIENT_ID,
    name: "Al Noor Trading LLC",
    trnVatNumber: "100000000000003",
    emirate: "dubai",
    legalStructure: "LLC",
    industry: "Trading",
    registrationNumber: "REG-100",
    businessAddress: "Business Bay, Dubai",
    contactEmail: "info@alnoor.ae",
    contactPhone: "+971501234567",
    websiteUrl: "",
    vatFilingFrequency: "quarterly",
    vatPeriodStartMonth: 1,
    fiscalYearStartMonth: 1,
    taxRegistrationType: "",
    corporateTaxId: "",
    serviceScope: ["vat", "bookkeeping"],
  },
  stats: {
    invoiceCount: 2,
    revenueAed: 15000,
    outstandingAr: 5000,
    lastReceiptDate: null,
    lastBankActivityDate: null,
    vatStatus: null,
    assignedStaff: [],
  },
  companyUsers: [],
  recentInvoices: [],
  recentReceipts: [],
});

beforeEach(async () => {
  window.localStorage.clear();
  state.fixtures = {
    "/api/firm/context": ownerContext,
    "/api/firm/clients": [],
    "/api/firm/overview": {
      totalClients: 0,
      vatDueThisMonth: 0,
      overdueAr: 0,
      needsAttention: 0,
      missingDocuments: 0,
    },
    "/api/firm/bookkeeper-dashboard": {
      summary: { critical: 0, attention: 0, vatDue28Days: 0, bookkeepingBlocked: 0 },
      workload: { unassignedClients: 0 },
      vatCohorts: [],
      clients: [],
    },
    [`/api/firm/clients/${CLIENT_ID}/summary`]: clientSummary(),
  };
  state.pendingRequests = new Set();
  state.requests = [];
  ({ queryClient: qc } = (await import("../../client/src/lib/queryClient")) as unknown as {
    queryClient: QueryClient;
  });
  qc.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await setLocale("ar");
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function setLocale(locale: "en" | "ar") {
  const { useI18n } = await import("../../client/src/lib/i18n");
  act(() => useI18n.getState().setLocale(locale));
}

async function flush() {
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
}

async function renderPortfolio() {
  const { default: ClientPortfolio } = await import("../../client/src/pages/firm/ClientPortfolio");
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(ClientPortfolio)));
  });
  await flush();
}

async function renderProfile() {
  const { default: ClientProfile } = await import("../../client/src/pages/firm/ClientProfile");
  const { hook, searchHook } = memoryLocation({ path: `/firm/clients/${CLIENT_ID}` });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          Router,
          { hook, searchHook },
          createElement(Route, { path: "/firm/clients/:companyId" }, createElement(ClientProfile))
        )
      )
    );
  });
  await flush();
}

async function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush();
}

describe("firm busy labels in Arabic (T-2033)", () => {
  it("ClientPortfolio shows Arabic creating label while create request is pending", async () => {
    state.pendingRequests.add("POST /api/firm/clients");
    await renderPortfolio();

    const addBtn = container.querySelector(
      '[data-testid="button-add-client"]'
    ) as HTMLButtonElement;
    expect(addBtn).not.toBeNull();
    await act(async () => {
      addBtn.click();
    });
    await flush();

    const nameInput = document.querySelector('[role="dialog"] input#name') as HTMLInputElement;
    expect(nameInput).not.toBeNull();
    await typeInto(nameInput, "Al Majid Trading LLC");

    const createBtn = document.querySelector(
      '[data-testid="button-create-client"]'
    ) as HTMLButtonElement;
    expect(createBtn).not.toBeNull();
    expect(createBtn.disabled).toBe(false);

    await act(async () => {
      createBtn.click();
    });
    await flush();

    const pendingBtn = document.querySelector(
      '[data-testid="button-create-client"]'
    ) as HTMLButtonElement;
    expect(state.requests).toContainEqual({ method: "POST", url: "/api/firm/clients" });
    expect(pendingBtn.disabled).toBe(true);
    expect(pendingBtn.textContent ?? "").not.toContain("Creating");
    expect(pendingBtn.textContent ?? "").toContain("جارٍ الإنشاء...");
  });

  it("ClientProfile shows Arabic switching label while switch request is pending", async () => {
    state.pendingRequests.add(`POST /api/firm/clients/${CLIENT_ID}/switch`);
    await renderProfile();

    const openBooksBtn = container.querySelector(
      '[data-testid="button-open-books-profile"]'
    ) as HTMLButtonElement;
    expect(openBooksBtn).not.toBeNull();

    await act(async () => {
      openBooksBtn.click();
    });
    await flush();

    const pendingBtn = container.querySelector(
      '[data-testid="button-open-books-profile"]'
    ) as HTMLButtonElement;
    expect(state.requests).toContainEqual({
      method: "POST",
      url: `/api/firm/clients/${CLIENT_ID}/switch`,
    });
    expect(pendingBtn.disabled).toBe(true);
    expect(pendingBtn.textContent ?? "").not.toContain("Switching");
    expect(pendingBtn.textContent ?? "").toContain("جارٍ التبديل...");
  });

  it("ClientProfile shows Arabic saving label while edit save request is pending", async () => {
    state.pendingRequests.add(`PUT /api/firm/clients/${CLIENT_ID}`);
    await renderProfile();

    const editBtn = [...container.querySelectorAll("header button")].find(
      (b) => b.getAttribute("data-testid") !== "button-open-books-profile"
    ) as HTMLButtonElement | undefined;
    expect(editBtn).toBeTruthy();

    await act(async () => {
      editBtn!.click();
    });
    await flush();

    const detailsTab = container.querySelector('[data-testid="client-tab-details"]');
    expect(detailsTab).not.toBeNull();
    const nameInput = detailsTab!.querySelector("input") as HTMLInputElement;
    expect(nameInput).not.toBeNull();
    await typeInto(nameInput, "Al Noor Trading Updated LLC");

    const headerButtons = [...container.querySelectorAll("header button")];
    expect(headerButtons).toHaveLength(2);
    const saveBtn = headerButtons[1] as HTMLButtonElement;

    await act(async () => {
      saveBtn.click();
    });
    await flush();

    const pendingSaveBtn = container.querySelectorAll("header button")[1] as HTMLButtonElement;
    expect(state.requests).toContainEqual({
      method: "PUT",
      url: `/api/firm/clients/${CLIENT_ID}`,
    });
    expect(pendingSaveBtn.disabled).toBe(true);
    expect(pendingSaveBtn.textContent ?? "").not.toContain("Saving");
    expect(pendingSaveBtn.textContent ?? "").toContain("جارٍ الحفظ...");
  });
});
