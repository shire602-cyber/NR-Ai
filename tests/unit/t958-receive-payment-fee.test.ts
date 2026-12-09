// @vitest-environment jsdom
/**
 * T-958 (sales-15): Receive payment keeps the bank fee behind an "Add bank fee" toggle. The field
 * is hidden by default, the toggle shows it, a fee that already has a value opens it, and hiding
 * it sends exactly the payload a blank field sends. Reference stays visible throughout.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPANY_ID,
  apiCalls,
  byTestId,
  click,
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

const C = `/api/companies/${COMPANY_ID}`;
const CONTACT = {
  id: "d0000000-0000-4000-8000-000000000958",
  name: "Gulf Retail LLC",
  trnNumber: "100123456700003",
  emirate: "dubai",
  paymentTerms: 15,
  email: "ap@gulfretail.example",
};
const BANK = {
  id: "a0000000-0000-4000-8000-000000000958",
  code: "1021",
  nameEn: "Emirates NBD",
  type: "asset",
  subType: "bank",
  isActive: true,
};

const toggle = () => byTestId("button-receive-fee-toggle") as HTMLButtonElement;
const feeField = () => document.getElementById("receive-fee-field");
const referenceInput = () => document.getElementById("receive-reference") as HTMLInputElement;
/** Visible means no ancestor carries the hidden attribute. */
const isShown = (el: Element | null) => !!el && !el.closest("[hidden]");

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
        id: "inv-t958",
        number: "INV-958",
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
  vi.useRealTimers();
  window.history.replaceState({}, "", "/");
});

const bodyOf = (method: string, url: string) => {
  const c = apiCalls(method).filter((x) => x.url === url);
  return JSON.parse(JSON.stringify(c[c.length - 1]?.body ?? null));
};

/** Pick the customer, enter 100 and apply it to the one open invoice (the form is then complete). */
async function fillReceipt() {
  const { default: ReceivePayment } = await import("../../client/src/pages/sales/ReceivePayment");
  await renderPage(ReceivePayment);
  await pickOption(byTestId("select-receive-customer"), CONTACT.name);
  await flushUntil(() => !!byTestId("receive-row-inv-t958"));
  await type(byTestId("input-receive-amount"), "100");
  await click(byTestId("button-auto-apply"));
}

describe("T-958 receive payment bank fee toggle", () => {
  it("hides the bank fee by default and offers an Add bank fee toggle", async () => {
    await fillReceipt();
    expect(isShown(feeField())).toBe(false);
    expect(toggle().textContent).toBe("Add bank fee");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
  });

  it("the toggle shows the fee field and a second press hides it again", async () => {
    await fillReceipt();
    await click(toggle());
    expect(isShown(feeField())).toBe(true);
    expect(toggle().textContent).toBe("Remove bank fee");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    await click(toggle());
    expect(isShown(feeField())).toBe(false);
    expect(toggle().textContent).toBe("Add bank fee");
  });

  it("opens by itself when the fee already has a value", async () => {
    await fillReceipt();
    // The field is in the form even while hidden; a value typed into it counts as a fee entered.
    expect(isShown(feeField())).toBe(false);
    await type(byTestId("input-receive-fee"), "5");
    expect(isShown(feeField())).toBe(true);
    expect(toggle().textContent).toBe("Remove bank fee");
  });

  it("sends the fee when it is shown and filled", async () => {
    await fillReceipt();
    await click(toggle());
    await type(byTestId("input-receive-fee"), "5");
    await submit(byTestId("button-record-receipt"));
    expect(bodyOf("POST", `${C}/receive-payments`)).toEqual({
      contactId: CONTACT.id,
      paymentAccountId: BANK.id,
      date: "2026-03-15",
      amount: "100.00",
      bankFee: "5.00",
      allocations: [{ invoiceId: "inv-t958", amount: "100.00" }],
    });
  });

  it("hiding the fee clears it, so the payload matches a blank fee exactly", async () => {
    await fillReceipt();
    await click(toggle());
    await type(byTestId("input-receive-fee"), "5");
    await click(toggle());
    expect(isShown(feeField())).toBe(false);
    await submit(byTestId("button-record-receipt"));
    const sent = bodyOf("POST", `${C}/receive-payments`);
    expect(sent).toEqual({
      contactId: CONTACT.id,
      paymentAccountId: BANK.id,
      date: "2026-03-15",
      amount: "100.00",
      allocations: [{ invoiceId: "inv-t958", amount: "100.00" }],
    });
    expect(sent).not.toHaveProperty("bankFee");
  });

  it("keeps the Reference field visible and sends what is typed in it", async () => {
    await fillReceipt();
    expect(isShown(referenceInput())).toBe(true);
    await type(referenceInput(), "BANK-REF-958");
    await submit(byTestId("button-record-receipt"));
    expect(bodyOf("POST", `${C}/receive-payments`)).toMatchObject({
      reference: "BANK-REF-958",
    });
  });
});
