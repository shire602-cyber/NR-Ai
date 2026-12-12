// @vitest-environment jsdom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import ar from "../../client/src/locales/ar/invoices.json";
import {
  COMPANY_ID,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";
import RecurringInvoices from "../../client/src/pages/RecurringInvoices";
import { RecurringLineCaptions } from "../../client/src/components/RecurringLineCaptions";

vi.mock("../../client/src/lib/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../client/src/lib/i18n")>();
  const screens = (await import("../../client/src/locales/ar/screens.json")).default;
  const components = (await import("../../client/src/locales/ar/components.json")).default;
  const invoices = (await import("../../client/src/locales/ar/invoices.json")).default;
  const dict = { ...components, ...screens, ...invoices } as Record<string, string>;
  return { ...actual, useTranslation: () => ({ t: dict, locale: "ar" }) };
});
vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());

const row = (id: string, name: string, extra: Record<string, unknown>) => ({
  id,
  customerName: name,
  currency: "AED",
  frequency: "monthly",
  nextRunDate: "2026-12-01",
  linesJson: "[]",
  totalGenerated: 0,
  isActive: true,
  ...extra,
});

describe("T-1080 recurring list warns when the last run did not bill", () => {
  afterEach(async () => {
    await unmountPage();
    vi.unstubAllGlobals();
  });

  it("warns in words on failing rows only, never with a raw status code", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    setFixtures({
      [`/api/companies/${COMPANY_ID}/recurring-invoices`]: [
        row("a", "Failing Co", {
          lastRunStatus: "invalid",
          lastRunMessage: "A template line refers to a product that no longer exists",
        }),
        row("b", "Fine Co", { lastRunStatus: "issued", lastRunMessage: "Issued INV-1" }),
        row("c", "Never Run Co", {}),
      ],
    });
    await renderPage(RecurringInvoices);
    const warnings = [...document.querySelectorAll('[data-testid="recurring-run-warning"]')];
    expect(warnings).toHaveLength(1);
    expect(warnings[0].textContent).toContain(ar["invoices.recurring.runWarn.invalid"]);
    expect(warnings[0].textContent).toContain(ar["invoices.recurring.runWarn.label"]);
    expect(warnings[0].textContent).not.toContain("invalid");
    expect(warnings[0].closest("tr")?.textContent).toContain("Failing Co");
  });
});

describe("T-1080 line captions", () => {
  it("an archived income account that still exists is not called gone; a deleted one is", () => {
    const line = { revenueAccountId: "acc-1", productId: "prod-gone" };
    const html = renderToStaticMarkup(
      createElement(RecurringLineCaptions, {
        line,
        lists: { accounts: [{ id: "acc-1", nameEn: "Archived income" }], products: [] },
        onClear: () => undefined,
      })
    );
    expect(html).toContain("Archived income");
    expect(html).toContain(ar["invoices.recurring.line.goneProduct"]);
    expect(html).not.toContain(ar["invoices.recurring.line.goneIncomeAccount"]);
  });
});
