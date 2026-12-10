// @vitest-environment jsdom
/**
 * Draft edit conflict (screen): the editor sends the fingerprint it loaded; a 409 DRAFT_CHANGED
 * opens a dialog and keeps what was typed; "Save mine anyway" sends the fingerprint from that 409;
 * "Load latest" asks first and then replaces the form with the saved draft.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  apiCalls,
  byTestId,
  click,
  COMPANY_ID,
  flush,
  flushUntil,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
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
const ID = "e0000000-0000-4000-8000-0000000000d1";
const DRAFT = (over: Record<string, unknown> = {}) => ({
  id: ID,
  companyId: COMPANY_ID,
  number: "INV-DRAFT-1",
  customerName: "Saved Customer",
  customerTrn: null,
  placeOfSupplyEmirate: "dubai",
  paymentTerms: "net30",
  date: "2026-03-01",
  dueDate: "2026-03-31",
  currency: "AED",
  status: "draft",
  invoiceType: "invoice",
  total: 105,
  draftFingerprint: "fp-opened",
  lines: [
    {
      description: "Consulting",
      quantity: 1,
      unitPrice: 100,
      vatRate: 0.05,
      vatSupplyType: "standard_rated",
    },
  ],
  ...over,
});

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
});
afterEach(async () => {
  await unmountPage();
  vi.useRealTimers();
  window.history.replaceState({}, "", "/");
});

/** Open the draft, type a new customer name, and press Save; `putResults` answers the PUTs in turn. */
async function openAndSave(putResults: Array<"conflict" | "ok">) {
  const qc = (await import("../../client/src/lib/queryClient")) as any;
  const real = qc.apiRequest.getMockImplementation();
  let putIndex = 0;
  qc.apiRequest.mockImplementation(async (method: string, url: string, ...rest: unknown[]) => {
    if (method === "PUT" && url === `/api/invoices/${ID}`) {
      const result = putResults[putIndex++] ?? "ok";
      await real(method, url, ...rest);
      if (result === "conflict") {
        const err = new qc.ApiError("This draft was changed elsewhere since you opened it.");
        err.status = 409;
        err.body = { code: "DRAFT_CHANGED", details: { draftFingerprint: "fp-latest" } };
        throw err;
      }
      return { ...DRAFT(), draftFingerprint: "fp-saved" };
    }
    return real(method, url, ...rest);
  });
  setFixtures({
    [`${C}/invoices?limit=50`]: { items: [DRAFT()], nextCursor: null },
    [`/api/invoices/${ID}`]: DRAFT(),
  });
  const { default: Invoices } = await import("../../client/src/pages/Invoices");
  await renderPage(Invoices);
  await click(byTestId(`button-edit-invoice-${ID}`));
  await flushUntil(() => !!byTestId("input-customer-name"));
  await type(byTestId("input-customer-name"), "My Typed Customer");
  await flush();
  await click(byTestId("button-submit-invoice"));
}
const puts = () => apiCalls("PUT").filter((c) => c.url === `/api/invoices/${ID}`);

describe("draft edit conflict screen", () => {
  it("sends the fingerprint it loaded, and nothing extra when creating", async () => {
    await openAndSave(["ok"]);
    await flushUntil(() => puts().length === 1);
    expect((puts()[0].body as any).draftFingerprint).toBe("fp-opened");
    expect(byTestId("dialog-draft-changed")).toBeNull();
  });

  it("a conflict shows the dialog and keeps what was typed; Save mine anyway resends with the 409 fingerprint", async () => {
    await openAndSave(["conflict", "ok"]);
    await flushUntil(() => !!byTestId("dialog-draft-changed"));
    const dialog = byTestId("dialog-draft-changed")!;
    expect(dialog.textContent).toContain("This draft was changed elsewhere since you opened it.");
    expect(dialog.getAttribute("role")).toBe("alertdialog");
    expect(puts()).toHaveLength(1);
    expect((byTestId("input-customer-name") as HTMLInputElement).value).toBe("My Typed Customer");

    await click(byTestId("button-draft-changed-save-mine"));
    await flushUntil(() => puts().length === 2);
    expect((puts()[1].body as any).draftFingerprint).toBe("fp-latest");
    expect((puts()[1].body as any).customerName).toBe("My Typed Customer");
  });

  it("a third conflict is shown again", async () => {
    await openAndSave(["conflict", "conflict"]);
    await flushUntil(() => !!byTestId("dialog-draft-changed"));
    await click(byTestId("button-draft-changed-save-mine"));
    await flushUntil(() => puts().length === 2);
    await flushUntil(() => !!byTestId("dialog-draft-changed"));
    expect(byTestId("dialog-draft-changed")).not.toBeNull();
  });

  it("Load latest warns first, then replaces the form with the saved draft", async () => {
    await openAndSave(["conflict"]);
    await flushUntil(() => !!byTestId("dialog-draft-changed"));
    await click(byTestId("button-draft-changed-load-latest"));
    // Warned, nothing replaced yet.
    expect(byTestId("dialog-draft-changed")!.textContent).toContain(
      "replaces everything you typed"
    );
    expect((byTestId("input-customer-name") as HTMLInputElement).value).toBe("My Typed Customer");
    setFixtures({
      [`${C}/invoices?limit=50`]: { items: [DRAFT()], nextCursor: null },
      [`/api/invoices/${ID}`]: DRAFT({
        customerName: "Latest Saved",
        draftFingerprint: "fp-latest",
      }),
    });
    await click(byTestId("button-draft-changed-confirm-load"));
    await flushUntil(
      () => (byTestId("input-customer-name") as HTMLInputElement)?.value === "Latest Saved"
    );
    expect(byTestId("dialog-draft-changed")).toBeNull();
  });

  it("Keep editing closes the dialog and keeps what was typed", async () => {
    await openAndSave(["conflict"]);
    await flushUntil(() => !!byTestId("dialog-draft-changed"));
    await click(byTestId("button-draft-changed-keep-editing"));
    expect(byTestId("dialog-draft-changed")).toBeNull();
    expect((byTestId("input-customer-name") as HTMLInputElement).value).toBe("My Typed Customer");
  });
});
