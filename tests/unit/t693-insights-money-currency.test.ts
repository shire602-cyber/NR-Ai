// @vitest-environment jsdom
/**
 * T-693: Insights figures and chart tooltips use the company base currency (provided through
 * MoneyCurrencyContext by InsightsPanel), not a hard-coded AED. An explicit currency prop still
 * wins, and AED stays the fallback where no provider is mounted.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { Money, MoneyCell } from "../../client/src/components/ui/money";
import {
  MoneyCurrencyContext,
  moneyCurrencyOf,
} from "../../client/src/components/ui/money-currency";
import { InsightsTooltip } from "../../client/src/pages/reports/insights/shared";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(() => {
  useI18n.getState().setLocale("en");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const text = () => container.textContent ?? "";

async function render(node: unknown) {
  await act(async () => root.render(node as never));
}

const tooltip = () =>
  createElement(InsightsTooltip, {
    active: true,
    label: "Nov",
    payload: [{ dataKey: "inflow", value: 1234.5 }],
    seriesLabel: (key: string) => key,
  });

describe("T-693 insights currency", () => {
  it("moneyCurrencyOf falls back to AED for blank or missing", () => {
    expect(moneyCurrencyOf("USD")).toBe("USD");
    expect(moneyCurrencyOf("  ")).toBe("AED");
    expect(moneyCurrencyOf(undefined)).toBe("AED");
  });

  it("Money and the tooltip use the USD base currency of the provider", async () => {
    await render(
      createElement(
        MoneyCurrencyContext.Provider,
        { value: "USD" },
        createElement(Money, { amount: 99.5 }),
        tooltip()
      )
    );
    expect(text()).toContain("99.50");
    expect(text()).toContain("1,234.50");
    expect(text()).toContain("USD");
    expect(text()).not.toContain("AED");
  });

  it("an explicit currency prop wins over the provider", async () => {
    await render(
      createElement(
        MoneyCurrencyContext.Provider,
        { value: "USD" },
        createElement(Money, { amount: 5, currency: "EUR" })
      )
    );
    expect(text()).toContain("EUR");
    expect(text()).not.toContain("USD");
  });

  it("falls back to AED without a provider", async () => {
    await render(createElement("div", null, createElement(Money, { amount: 7 }), tooltip()));
    expect(text()).toContain("AED");
  });

  it("MoneyCell without a currency inherits the provider", async () => {
    await render(
      createElement(
        MoneyCurrencyContext.Provider,
        { value: "USD" },
        createElement(
          "table",
          null,
          createElement(
            "tbody",
            null,
            createElement("tr", null, createElement(MoneyCell, { amount: 3 }))
          )
        )
      )
    );
    expect(text()).toContain("USD");
  });
});
