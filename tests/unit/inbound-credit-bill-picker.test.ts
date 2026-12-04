// @vitest-environment jsdom
/**
 * T-481: the supplier credit note card posts `{}`; when the server answers
 * INBOUND_CREDIT_AE_NEEDS_RC_BILL the reviewer picks the bill the note corrects and the card
 * re-posts it with `{ bill_id }`.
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

describe("T-481 inbound credit note bill picker", () => {
  it("offers the supplier's bills after INBOUND_CREDIT_AE_NEEDS_RC_BILL and sends bill_id", async () => {
    setFixtures({
      [`/api/companies/${COMPANY_ID}/einvoicing/inbound?review=vendor-credits`]: {
        items: [
          {
            id: "d1",
            supplierName: "Gold Vendor",
            documentNumber: "CN-1",
            vendorCreditReviewable: true,
          },
        ],
        nextCursor: null,
      },
      [`/api/companies/${COMPANY_ID}/bills?vendor=Gold%20Vendor`]: [
        { id: "b1", bill_number: "B-1", total_amount: "5000.00", currency: "AED" },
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
        if (!body?.bill_id) {
          throw Object.assign(new Error("needs a bill"), {
            body: { code: "INBOUND_CREDIT_AE_NEEDS_RC_BILL" },
          });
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

    await flushUntil(() => document.querySelectorAll("option").length === 2);
    await act(async () => setValue(byTestId("inbound-credit-bill-select"), "b1"));
    await click(byTestId("inbound-credit-bill-confirm"));
    await flushUntil(() => posts.length === 2);
    expect(posts[1]).toEqual({ bill_id: "b1" });
    await flushUntil(() => byTestId("inbound-credit-bill-picker") === null);
  });
});
