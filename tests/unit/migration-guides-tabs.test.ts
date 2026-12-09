// @vitest-environment jsdom
/**
 * T-979: behaviour test that renders the real MigrationGuides page in jsdom and verifies
 * source-system tab switching and the collapsible import/bank-reconciliation disclosures.
 */
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import enMarketing from "../../client/src/locales/en/marketing.json";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/components/marketing/MarketingLayout", () => ({
  MarketingLayout: ({ children }: { children: ReactNode }) => children,
}));

let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await loadLocale("en");
});

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function renderPage() {
  const { default: MigrationGuides } = await import("../../client/src/pages/MigrationGuides");
  await act(async () => {
    root.render(createElement(MigrationGuides));
  });
}

describe("MigrationGuides tabs and collapsible sections", () => {
  const xeroStep1Prefix = enMarketing["marketing.migrationXero1"].slice(0, 65);
  const mazeedStep1Prefix = enMarketing["marketing.migrationMazeed1"].slice(0, 46);
  const filesBodyPrefix = enMarketing["marketing.migrationFilesBody"].slice(0, 50);

  it("shows Xero selected by default with Xero steps visible and Mazeed hidden", async () => {
    await renderPage();

    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const xeroTab = tabs.find(
      (tab) => tab.textContent?.trim() === enMarketing["marketing.migrationTabXero"]
    );
    const mazeedTab = tabs.find(
      (tab) => tab.textContent?.trim() === enMarketing["marketing.migrationTabMazeed"]
    );

    expect(xeroTab).toBeDefined();
    expect(mazeedTab).toBeDefined();
    expect(xeroTab?.getAttribute("aria-selected")).toBe("true");
    expect(mazeedTab?.getAttribute("aria-selected")).toBe("false");
    expect(container.textContent).toContain(xeroStep1Prefix);
    expect(container.textContent).not.toContain(mazeedStep1Prefix);
  });

  it("switches to Mazeed steps and removes Xero steps on Mazeed tab activation", async () => {
    await renderPage();

    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const xeroTab = tabs.find(
      (tab) => tab.textContent?.trim() === enMarketing["marketing.migrationTabXero"]
    );
    const mazeedTab = tabs.find(
      (tab) => tab.textContent?.trim() === enMarketing["marketing.migrationTabMazeed"]
    );

    expect(mazeedTab).toBeDefined();
    await act(async () => {
      mazeedTab!.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, button: 0, cancelable: true })
      );
    });

    expect(mazeedTab?.getAttribute("aria-selected")).toBe("true");
    expect(xeroTab?.getAttribute("aria-selected")).toBe("false");
    expect(container.textContent).toContain(mazeedStep1Prefix);
    expect(container.textContent).not.toContain(xeroStep1Prefix);
  });

  it("keeps import files and bank disclosures collapsed by default and opens one", async () => {
    await renderPage();

    const triggers = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")
    );
    const filesTrigger = triggers.find((button) =>
      button.textContent?.includes("Supported import files")
    );
    const bankTrigger = triggers.find((button) =>
      button.textContent?.includes("Bank reconciliation after migration")
    );

    expect(filesTrigger).toBeDefined();
    expect(bankTrigger).toBeDefined();
    expect(filesTrigger?.getAttribute("aria-expanded")).toBe("false");
    expect(bankTrigger?.getAttribute("aria-expanded")).toBe("false");

    const filesRegionId = filesTrigger?.getAttribute("aria-controls");
    const bankRegionId = bankTrigger?.getAttribute("aria-controls");
    const filesRegion = filesRegionId ? document.getElementById(filesRegionId) : null;
    const bankRegion = bankRegionId ? document.getElementById(bankRegionId) : null;
    expect(filesRegion?.hidden).toBe(true);
    expect(bankRegion?.hidden).toBe(true);

    await act(async () => {
      filesTrigger!.click();
    });

    expect(filesTrigger?.getAttribute("aria-expanded")).toBe("true");
    expect(filesRegion?.hidden).toBe(false);
    expect(filesRegion?.textContent).toContain(filesBodyPrefix);
    expect(container.textContent).toContain(filesBodyPrefix);
    expect(bankTrigger?.getAttribute("aria-expanded")).toBe("false");
    expect(bankRegion?.hidden).toBe(true);
  });
});
