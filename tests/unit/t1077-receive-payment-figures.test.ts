// @vitest-environment jsdom
/**
 * T-1077: recording a customer payment marks this company's dashboard figures stale, and only
 * this company's. Drives the real Receive payment form through the form harness (its queryClient
 * is a real QueryClient) and checks the cached dashboard query before and after the save.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPANY_ID,
  byTestId,
  click,
  flush,
  flushUntil,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  pickOption,
  renderPage,
  resetHarness,
  setFixtures,
  submit,
  type,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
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

const OTHER_COMPANY_ID = "c0000000-0000-4000-8000-000000000002";
const C = `/api/companies/${COMPANY_ID}`;
const CONTACT = {
  id: "d0000000-0000-4000-8000-000000001077",
  name: "Gulf Retail LLC",
  trnNumber: "100123456700003",
  emirate: "dubai",
  paymentTerms: 15,
  email: "ap@gulfretail.example",
};
const BANK = {
  id: "a0000000-0000-4000-8000-000000001077",
  code: "1021",
  nameEn: "Emirates NBD",
  type: "asset",
  subType: "bank",
  isActive: true,
};
const DASHBOARD_KEY = ["/api/companies", COMPANY_ID, "dashboard/stats", "month"] as const;
const OTHER_DASHBOARD_KEY = [
  "/api/companies",
  OTHER_COMPANY_ID,
  "dashboard/stats",
  "month",
] as const;
const DASHBOARD_FIGURES = { revenue: "1000.00" };

beforeAll(async () => {
  await loadLocale("en");
  (globalThis as any).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (Element.prototype as any).scrollIntoView ??= () => {};
  (Element.prototype as any).hasPointerCapture ??= () => false;
  (Element.prototype as any).releasePointerCapture ??= () => {};
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as any;
});

beforeEach(() => {
  resetHarness();
  window.history.replaceState({}, "", "/");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-03-15T09:00:00Z"));
  setFixtures({
    [`${C}/customer-contacts`]: [CONTACT],
    [`${C}/accounts`]: [BANK],
    [`${C}/receive-payments/open-invoices?contactId=${CONTACT.id}`]: [
      {
        id: "inv-t1077",
        number: "INV-1077",
        date: "2026-01-05",
        dueDate: "2026-02-04",
        currency: "AED",
        exchangeRate: 1,
        total: 1000,
        openBalance: 1000,
      },
    ],
  });
});

afterEach(async () => {
  await unmountPage();
  queryClient.clear();
  vi.useRealTimers();
  window.history.replaceState({}, "", "/");
});

/** Pick the customer, enter 100 and apply it to the one open invoice (the form is then complete). */
async function fillReceipt() {
  const { default: ReceivePayment } = await import("../../client/src/pages/sales/ReceivePayment");
  await renderPage(ReceivePayment);
  await pickOption(byTestId("select-receive-customer"), CONTACT.name);
  await flushUntil(() => !!byTestId("receive-row-inv-t1077"));
  await type(byTestId("input-receive-amount"), "100");
  await click(byTestId("button-auto-apply"));
  // renderPage clears the cache, so the dashboards are seeded once the page is up.
  queryClient.setQueryData(DASHBOARD_KEY, DASHBOARD_FIGURES);
  queryClient.setQueryData(OTHER_DASHBOARD_KEY, DASHBOARD_FIGURES);
}

describe("T-1077 receive payment marks figures stale", () => {
  it("marks this company's cached dashboard stale after the payment is saved, keeping its data", async () => {
    await fillReceipt();
    await submit(byTestId("button-record-receipt"));
    await flush(50);

    expect(queryClient.getQueryState(DASHBOARD_KEY)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryData(DASHBOARD_KEY)).toEqual(DASHBOARD_FIGURES);
  });

  it("leaves another company's cached dashboard alone", async () => {
    await fillReceipt();
    await submit(byTestId("button-record-receipt"));
    await flush(50);

    expect(queryClient.getQueryState(OTHER_DASHBOARD_KEY)?.isInvalidated).toBe(false);
  });
});
