// @vitest-environment jsdom
/**
 * T-481: the supplier credit note card posts `{}`; when the server refuses with a code that needs
 * a different bill (or none) the reviewer picks from that supplier's posted bills and the card
 * re-posts with `{ bill_id }` (`null` = record stand-alone, only where that is valid).
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  byTestId,
  COMPANY_ID,
  click,
  flushUntil,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  setValue,
  unmountPage,
} from "./helpers/form-harness";
import { act } from "react";
import { loadLocale } from "../../client/src/lib/i18n";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(async () => {
  await loadLocale("en");
  (globalThis as any).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as any;
}, 90_000);

afterEach(async () => {
  await unmountPage();
  resetHarness();
  vi.restoreAllMocks();
});

const bill = (over: Record<string, unknown>) => ({
  id: "b1",
  bill_number: "B-1",
  bill_date: "2027-01-10T00:00:00.000Z",
  vendor_name: "Gold Vendor",
  vendor_trn: null,
  status: "approved",
  total_amount: "5000.00",
  currency: "AED",
  ...over,
});

async function setup(code: string) {
  setFixtures({
    [`/api/companies/${COMPANY_ID}/einvoicing/inbound?review=vendor-credits`]: {
      items: [
        {
          id: "d1",
          supplierName: "Gold Vendor",
          supplierTrn: "100123456700003",
          documentNumber: "CN-1",
          vendorCreditReviewable: true,
        },
      ],
      nextCursor: null,
    },
    // T-496: the card asks by the credit note's supplier TRN (the server matches the resolved TRN,
    // so a bill with no vendor id or its own TRN still comes back); it keeps posted bills only.
    [`/api/companies/${COMPANY_ID}/bills?vendor_trn=100123456700003`]: [
      bill({ id: "b1", vendor_trn: "100123456700003" }),
      bill({ id: "b2", vendor_name: "Registry Name", bill_number: "B-2", vendor_trn: null }),
      bill({ id: "b3", bill_number: "B-3", status: "draft" }),
    ],
  });
  const posts: unknown[] = [];
  const { apiRequest } = (await import("../../client/src/lib/queryClient")) as unknown as {
    apiRequest: ReturnType<typeof vi.fn>;
  };
  const original = apiRequest.getMockImplementation()!;
  apiRequest.mockImplementation(async (method: string, url: string, body?: any) => {
    if (method === "POST") {
      posts.push(body);
      if (!body || !("bill_id" in body)) {
        throw Object.assign(new Error("needs a bill"), { body: { code } });
      }
    }
    return original(method, url, body);
  });
  const { InboundCreditNotesCard } =
    await import("../../client/src/components/bills/InboundCreditNotesCard");
  await renderPage(InboundCreditNotesCard, { companyId: COMPANY_ID });
  await flushUntil(() => byTestId("record-vendor-credit-d1") !== null);
  expect(byTestId("inbound-credit-bill-picker")).toBeNull();
  await click(byTestId("record-vendor-credit-d1"));
  await flushUntil(() => byTestId("inbound-credit-bill-select") !== null);
  expect(posts).toEqual([{}]);
  return posts;
}

const optionTexts = () => [...document.querySelectorAll("option")].map((o) => o.textContent);

describe("T-481 inbound credit note bill picker", () => {
  it("offers only this supplier's posted bills after AE_NEEDS_RC_BILL and sends bill_id", async () => {
    const posts = await setup("INBOUND_CREDIT_AE_NEEDS_RC_BILL");
    await flushUntil(() => document.querySelectorAll("option").length === 3);
    // Posted TRN matches only (b1, b2; draft b3 dropped); no stand-alone option for AE.
    expect(optionTexts()[1]).toBe("Gold Vendor · 2027-01-10 · B-1 · 5000.00 AED");
    await act(async () => setValue(byTestId("inbound-credit-bill-select"), "b1"));
    await click(byTestId("inbound-credit-bill-confirm"));
    await flushUntil(() => posts.length === 2);
    expect(posts[1]).toEqual({ bill_id: "b1" });
    await flushUntil(() => byTestId("inbound-credit-bill-picker") === null);
  });

  it("opens for NON_RC_AGAINST_RC_BILL and can record the note without a bill (bill_id null)", async () => {
    const posts = await setup("INBOUND_CREDIT_NON_RC_AGAINST_RC_BILL");
    await flushUntil(() => document.querySelectorAll("option").length === 4);
    expect(optionTexts()[3]).toBe("No bill: record as a stand-alone credit");
    await act(async () => setValue(byTestId("inbound-credit-bill-select"), "__none__"));
    await click(byTestId("inbound-credit-bill-confirm"));
    await flushUntil(() => posts.length === 2);
    expect(posts[1]).toEqual({ bill_id: null });
  });

  it("shows the VAT review hint once the stand-alone option is chosen", async () => {
    await setup("INBOUND_CREDIT_NON_RC_AGAINST_RC_BILL");
    await flushUntil(() => document.querySelectorAll("option").length === 4);
    expect(byTestId("inbound-credit-standalone-hint")).toBeNull();
    await act(async () => setValue(byTestId("inbound-credit-bill-select"), "__none__"));
    await flushUntil(() => byTestId("inbound-credit-standalone-hint") !== null);
    expect(byTestId("inbound-credit-standalone-hint")?.textContent).toMatch(/VAT/);
  });
});
