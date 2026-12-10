// @vitest-environment jsdom
/**
 * T-1036: Invoices, Quotes and CustomerContacts list speed.
 * - Mount only the active responsive list (desktop table vs mobile cards).
 * - Gate editor-only queries (customer-contacts, einvoicing/settings) until the editor opens.
 * - Keep e-invoice compliance batch keys stable when filtering loaded invoice pages.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  apiCalls,
  byTestId,
  click,
  flush,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  type,
  unmountPage,
  COMPANY_ID,
} from "./helpers/form-harness";
import { loadLocale } from "../../client/src/lib/i18n";

const queryFetches = vi.hoisted(() => [] as string[]);

vi.mock("../../client/src/lib/queryClient", () => {
  const mock = formHarnessQueryClientMock();
  const defaults = mock.queryClient.getDefaultOptions();
  const baseQueryFn = defaults.queries?.queryFn;
  mock.queryClient.setDefaultOptions({
    ...defaults,
    queries: {
      ...defaults.queries,
      queryFn: async (ctx) => {
        const path = ctx.queryKey
          .filter((p) => p !== undefined && p !== null && typeof p !== "object")
          .map(String)
          .join("/")
          .replace(/\/+/g, "/");
        queryFetches.push(path);
        if (typeof baseQueryFn === "function") {
          return baseQueryFn(ctx);
        }
        return [];
      },
    },
  });
  return mock;
});
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());
vi.mock("../../client/src/hooks/useSubscription", () => ({
  useSubscription: () => ({
    subscription: null,
    usage: null,
    limits: null,
    tierName: "enterprise",
    isFreeTier: false,
    canAccess: () => true,
    getRequiredTier: () => "starter",
    isLoading: false,
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mqlListeners = new Set<() => void>();

function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", {
    value: width,
    configurable: true,
    writable: true,
  });
  window.dispatchEvent(new Event("resize"));
  for (const listener of mqlListeners) {
    listener();
  }
}

const INVOICES_PATH = `/api/companies/${COMPANY_ID}/invoices`;
const COMPLIANCE_PATH = `/api/companies/${COMPANY_ID}/einvoicing/compliance`;
const CONTACTS_PATH = `/api/companies/${COMPANY_ID}/customer-contacts`;
const EINVOICE_SETTINGS_PATH = `/api/companies/${COMPANY_ID}/einvoicing/settings`;
const QUOTES_PATH = `/api/companies/${COMPANY_ID}/quotes`;

const SAMPLE_INVOICES = [
  {
    id: "i-1",
    number: "INV-001",
    customerName: "Palm Co",
    status: "sent",
    date: "2026-10-01",
    total: 100,
    currency: "AED",
    invoiceType: "invoice",
  },
  {
    id: "i-2",
    number: "INV-002",
    customerName: "Oasis Trading",
    status: "sent",
    date: "2026-10-05",
    total: 250,
    currency: "AED",
    invoiceType: "invoice",
  },
];

function setInvoiceFixtures() {
  setFixtures({
    [`${INVOICES_PATH}?all=true`]: SAMPLE_INVOICES,
    [INVOICES_PATH]: {
      items: SAMPLE_INVOICES,
      nextCursor: null,
    },
    [COMPLIANCE_PATH]: {
      items: [],
      documents: [],
    },
    [CONTACTS_PATH]: [{ id: "c-1", name: "Palm Co", trnNumber: "100123456700003" }],
    [EINVOICE_SETTINGS_PATH]: { scope: { scope: "off" } },
  });
}

function allRequestedUrls() {
  return [...queryFetches, ...apiCalls("GET").map((c) => c.url)];
}

beforeAll(async () => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.matchMedia = ((query: string) => ({
    matches: window.innerWidth < 768,
    media: query,
    onchange: null,
    addEventListener: (_event: string, cb: () => void) => {
      mqlListeners.add(cb);
    },
    removeEventListener: (_event: string, cb: () => void) => {
      mqlListeners.delete(cb);
    },
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(() => {
  resetHarness();
  queryFetches.length = 0;
  window.localStorage.clear();
  setViewportWidth(1024);
});

afterEach(async () => {
  await unmountPage();
  mqlListeners.clear();
  setViewportWidth(1024);
});

describe("T-1036 invoices, quotes and contacts list speed", () => {
  it("mounts only the desktop invoice table at width 1024 and only the mobile list at width 375", async () => {
    setInvoiceFixtures();
    const { default: Invoices } = await import("../../client/src/pages/Invoices");

    setViewportWidth(1024);
    await renderPage(Invoices);
    await flush();
    expect(byTestId("invoice-row-i-1")?.textContent).toContain("Palm Co");
    expect(byTestId("mobile-invoice-list")).toBeNull();

    await unmountPage();

    setViewportWidth(375);
    await renderPage(Invoices);
    await flush();
    expect(byTestId("mobile-invoice-list")?.textContent).toContain("Palm Co");
    expect(byTestId("invoice-row-i-1")).toBeNull();
  });

  it("does not request customer-contacts or einvoicing/settings on the invoices list until the editor opens", async () => {
    setInvoiceFixtures();
    const { default: Invoices } = await import("../../client/src/pages/Invoices");

    await renderPage(Invoices);
    await flush();
    expect(byTestId("invoice-row-i-1")).not.toBeNull();

    const listUrls = allRequestedUrls();
    expect(listUrls.filter((url) => url.includes("/customer-contacts"))).toHaveLength(0);
    expect(listUrls.filter((url) => url.includes("/einvoicing/settings"))).toHaveLength(0);

    await click(byTestId("button-create-invoice"));
    await flush();

    const afterOpenUrls = allRequestedUrls();
    expect(afterOpenUrls.some((url) => url.includes("/customer-contacts"))).toBe(true);
    expect(afterOpenUrls.some((url) => url.includes("/einvoicing/settings"))).toBe(true);
  });

  it("keeps compliance batch ids unchanged and does not refetch compliance when filtering loaded invoices", async () => {
    setInvoiceFixtures();
    const { queryClient } = await import("../../client/src/lib/queryClient");
    const { default: Invoices } = await import("../../client/src/pages/Invoices");

    await renderPage(Invoices);
    await flush();
    expect(byTestId("invoice-row-i-1")).not.toBeNull();
    expect(byTestId("invoice-row-i-2")).not.toBeNull();

    const complianceCalls = () =>
      apiCalls("GET").filter((c) => c.url.includes("/einvoicing/compliance"));
    const complianceBatchIds = () =>
      queryClient
        .getQueryCache()
        .getAll()
        .map((q) => q.queryKey)
        .filter((k) => k[2] === "einvoicing" && k[3] === "compliance")
        .map((k) => k[4]);

    expect(complianceCalls()).toHaveLength(1);
    expect(complianceCalls()[0].url).toContain("invoiceIds=i-1,i-2");
    expect(complianceBatchIds()).toEqual([["i-1", "i-2"]]);

    await type(byTestId("input-search-invoices"), "Palm");
    await flush();

    expect(byTestId("invoice-row-i-1")).not.toBeNull();
    expect(byTestId("invoice-row-i-2")).toBeNull();
    expect(complianceCalls()).toHaveLength(1);
    expect(complianceBatchIds()).toEqual([["i-1", "i-2"]]);
  });

  it("does not request customer-contacts on the quotes list before the editor opens", async () => {
    setFixtures({
      [QUOTES_PATH]: [],
    });
    const { default: Quotes } = await import("../../client/src/pages/Quotes");

    await renderPage(Quotes);
    await flush();

    const listUrls = allRequestedUrls();
    expect(listUrls.filter((url) => url.includes("/customer-contacts"))).toHaveLength(0);
  });

  it("mounts only the desktop contacts table at width 1024 and only the mobile contact list at width 375", async () => {
    setFixtures({
      [CONTACTS_PATH]: [
        { id: "k-1", name: "Noor Traders", email: "sales@noor.ae", isCustomer: true },
      ],
    });
    const { default: CustomerContacts } = await import("../../client/src/pages/CustomerContacts");

    setViewportWidth(1024);
    await renderPage(CustomerContacts);
    await flush();
    expect(byTestId("row-contact-k-1")?.textContent).toContain("Noor Traders");
    expect(byTestId("mobile-contact-list")).toBeNull();

    await unmountPage();

    setViewportWidth(375);
    await renderPage(CustomerContacts);
    await flush();
    expect(byTestId("mobile-contact-list")?.textContent).toContain("Noor Traders");
    expect(byTestId("row-contact-k-1")).toBeNull();
  });
});
