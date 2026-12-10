// @vitest-environment jsdom
/**
 * T-720: a plan whose yearly price is not below twelve monthly payments (the default Starter, now
 * 660 yearly against 12 x 55 = 660) has no saving to claim. Its card must never show a "Saves"
 * badge or a negative or zero amount, and the "save up to N%" note must disappear when no plan saves.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultPriceBook } from "../../shared/plan-price-defaults";
import { setPriceBook } from "../../shared/plan-prices";
import { maxYearlySavingPercent, yearlySavingAed } from "../../shared/plans";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  vi.resetModules();
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  setPriceBook(defaultPriceBook());
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const { loadLocale, useI18n } = await import("../../client/src/lib/i18n");
  await loadLocale("en");
  await act(async () => useI18n.getState().setLocale("en"));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  setPriceBook(defaultPriceBook());
});

async function renderCard(id: "starter" | "professional") {
  const { PlanCard } = await import("../../client/src/components/marketing/PlanCard");
  const { PLANS } = await import("../../client/src/components/marketing/plans");
  const plan = PLANS.find((p) => p.id === id)!;
  await act(async () => {
    root.render(createElement(PlanCard, { plan, cycle: "yearly" }));
  });
  return container.querySelector(`[data-testid=billed-${id}]`)?.textContent ?? "";
}

describe("T-720 yearly saving display", () => {
  it("default Starter has no saving and shows no saving claim", async () => {
    expect(yearlySavingAed("starter")).toBeLessThanOrEqual(0);
    const text = await renderCard("starter");
    expect(text).toMatch(/Billed yearly/);
    expect(text).not.toMatch(/Saves|-/);
  });

  it("a plan that does save still shows the saving", async () => {
    expect(yearlySavingAed("professional")).toBeGreaterThan(0);
    expect(await renderCard("professional")).toMatch(/Saves/);
  });

  it("hides the save-up-to note on sign-up when no plan saves", async () => {
    const d = defaultPriceBook();
    for (const id of ["starter", "professional", "enterprise"] as const) {
      d[id].yearly = d[id].monthly * 12 + 10;
    }
    setPriceBook(d);
    expect(maxYearlySavingPercent()).toBeLessThanOrEqual(0);
    const { SignupPlanStep } = await import("../../client/src/components/auth/SignupPlanStep");
    await act(async () => {
      root.render(
        createElement(SignupPlanStep, {
          planId: "starter",
          cycle: "yearly",
          onPlanChange: () => {},
          onCycleChange: () => {},
          onContinue: () => {},
        })
      );
    });
    expect(container.textContent).not.toMatch(/save up to|-\d+%|0%/i);
  });
});
