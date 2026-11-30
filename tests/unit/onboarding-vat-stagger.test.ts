// @vitest-environment jsdom
/**
 * T-073: the onboarding wizard asks the VAT stagger (first VAT quarter start) of quarterly VAT
 * filers, so a February or March stagger company is not left on January-aligned periods. Renders
 * the real wizard in English and Arabic and reads back the POST body it sends.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  apiCalls,
  byTestId,
  click,
  flush,
  flushUntil,
  formHarnessQueryClientMock,
  resetHarness,
  setFixtures,
} from "./helpers/form-harness";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const active = vi.hoisted(() => ({ company: undefined as Record<string, unknown> | undefined }));
vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/components/ActiveCompanyProvider", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useActiveCompany: () => ({ company: active.company, isLoading: false }),
}));
vi.mock("../../client/src/hooks/useSubscription", () => ({
  useSubscription: () => ({ chosenPlan: null, planState: "trial" }),
}));
vi.mock("../../client/src/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "c1", companies: [] }),
}));

let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  };
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(async () => {
  resetHarness();
  setFixtures({ "/api/onboarding/coa-templates": [] });
  active.company = undefined;
  const { useI18n } = await import("../../client/src/lib/i18n");
  act(() => useI18n.getState().setLocale("en"));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

async function renderWizard(locale: "en" | "ar" = "en") {
  const { useI18n } = await import("../../client/src/lib/i18n");
  act(() => useI18n.getState().setLocale(locale));
  const { CustomerOnboarding } =
    await import("../../client/src/pages/onboarding/CustomerOnboarding");
  const { queryClient } = (await import("../../client/src/lib/queryClient")) as unknown as {
    queryClient: import("@tanstack/react-query").QueryClient;
  };
  const { QueryClientProvider } = await import("@tanstack/react-query");
  queryClient.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client: queryClient }, createElement(CustomerOnboarding))
    );
  });
  await flushUntil(() => !!byTestId("express-vat-yes"));
}

// Radix renders a hidden native <select> per Select inside the form; the stagger one offers 1-3.
const staggerSelect = () =>
  (Array.from(document.querySelectorAll("form select")) as HTMLSelectElement[]).find(
    (s) =>
      Array.from(s.options)
        .map((o) => o.value)
        .join(",") === "1,2,3"
  ) ?? null;

async function fillCompany() {
  const name = byTestId("express-company-name") as HTMLInputElement;
  const trn = byTestId("express-trn") as HTMLInputElement;
  const set = (el: HTMLInputElement, v: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  };
  await act(async () => {
    set(name, "Synthetic Trading LLC");
    set(trn, "100000000000003");
  });
}

async function chooseStagger(value: string) {
  const sel = staggerSelect()!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(sel, value);
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function submit() {
  await act(async () => {
    document
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await flush();
}

describe.each(["en", "ar"] as const)("[T-073] onboarding VAT stagger (%s)", (locale) => {
  it("shows the stagger select for quarterly filers only", async () => {
    await renderWizard(locale);
    expect(byTestId("express-vat-stagger")).toBeNull();
    await click(byTestId("express-vat-yes"));
    expect(byTestId("express-vat-stagger")).not.toBeNull();
    const monthly = byTestId("express-vat-period")?.querySelectorAll("button")[1] as HTMLElement;
    await click(monthly);
    expect(byTestId("express-vat-stagger")).toBeNull();
    await click(byTestId("express-vat-no"));
    expect(byTestId("express-vat-stagger")).toBeNull();
  });

  it("posts vatPeriodStartMonth 2 when February is chosen", async () => {
    await renderWizard(locale);
    await click(byTestId("express-vat-yes"));
    await fillCompany();
    await chooseStagger("2");
    await submit();
    const post = apiCalls("POST").find((c) => c.url === "/api/companies");
    expect(post?.body).toMatchObject({
      vatFilingFrequency: "Quarterly",
      vatPeriodStartMonth: 2,
    });
  });

  it("sends no stagger for monthly filers", async () => {
    await renderWizard(locale);
    await click(byTestId("express-vat-yes"));
    await fillCompany();
    await click(byTestId("express-vat-period")?.querySelectorAll("button")[1] as HTMLElement);
    await submit();
    const post = apiCalls("POST").find((c) => c.url === "/api/companies");
    expect(post?.body).toMatchObject({ vatFilingFrequency: "Monthly" });
    expect(post?.body).not.toHaveProperty("vatPeriodStartMonth");
  });
});

describe("[T-073] prefill", () => {
  it("starts on the company's saved stagger", async () => {
    active.company = {
      id: "c1",
      name: "Synthetic Trading LLC",
      emirate: "dubai",
      trnVatNumber: "100000000000003",
      vatFilingFrequency: "Quarterly",
      vatPeriodStartMonth: 3,
      locale: "en",
      companyType: "customer",
    };
    setFixtures({
      "/api/onboarding/coa-templates": [],
      "/api/companies/c1/onboarding/progress": { step: "company" },
    });
    await renderWizard("en");
    await flushUntil(() => !!staggerSelect());
    expect(staggerSelect()!.value).toBe("3");
  });
});
