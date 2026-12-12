// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));

vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({
    company: { fiscalYearStartMonth: 1 },
    companyId: "c1",
    isLoading: false,
  }),
}));
vi.mock("@/hooks/useCompanyPermission", () => ({
  useCompanyPermission: () => ({ gate: () => ({}), gateApproval: () => ({}) }),
}));
vi.mock("@/components/firm/AskNajmaButton", () => ({ AskNajmaButton: () => null }));
vi.mock("@/pages/corporateTax/CtYearEndPanel", () => ({ CtYearEndPanel: () => null }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));

import CorporateTax from "../../client/src/pages/CorporateTax";
import { loadLocale, translateNow, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";

const RETURNS_PATH = "/api/companies/c1/corporate-tax/returns";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

let root: Root;
let container: HTMLElement;

function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/csrf-token")) return Promise.resolve(json({ csrfToken: "t" }));
      if (url.endsWith(RETURNS_PATH) && method === "GET") return Promise.resolve(json([]));
      if (url.endsWith("/related-parties")) return Promise.resolve(json([]));
      return Promise.resolve(json({}));
    })
  );
}

async function waitForUi(assertion: () => void) {
  await vi.waitFor(
    async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      assertion();
    },
    { timeout: 3000, interval: 20 }
  );
}

function typeRevenue(value: string) {
  const input = container.querySelector<HTMLInputElement>(
    '[data-testid="mobile-workpaper-list"] input[type="number"]'
  )!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setValue.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

/** Notes sit after each row's label and amount, so the first row's note is the second text input. */
function typeNote(value: string) {
  const input = container.querySelectorAll<HTMLInputElement>(
    '[data-testid="mobile-workpaper-list"] input:not([type="number"])'
  )[1]!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setValue.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

const workpaperSection = () =>
  container.querySelector<HTMLElement>('[data-testid="ct-manual-workpaper"]');
const workpaperToggle = () =>
  container.querySelector<HTMLButtonElement>('[data-testid="ct-manual-workpaper"] button');
const workpaperRegion = () =>
  workpaperSection()?.querySelector<HTMLElement>('[role="region"]') ?? null;
const workpaperBadge = () =>
  container.querySelector<HTMLElement>('[data-testid="badge-ct-manual-workpaper"]');

async function renderPage() {
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client: queryClient }, createElement(CorporateTax))
    );
  });
  await waitForUi(() => {
    expect(workpaperSection()).not.toBeNull();
    expect(workpaperToggle()).not.toBeNull();
    expect(workpaperRegion()).not.toBeNull();
    expect(queryClient.isFetching()).toBe(0);
  });
}

describe("T-823: corporate tax manual workpaper disclosure", () => {
  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useI18n.setState({ locale: "en" });
    await loadLocale("en");
    toast.mockClear();
    stubFetch();
    queryClient.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  it("renders collapsed by default", async () => {
    await renderPage();

    expect(workpaperToggle()!.getAttribute("aria-expanded")).toBe("false");
    expect(workpaperRegion()!.hasAttribute("hidden")).toBe(true);
  });

  it("opens and reveals workpaper inputs when toggled", async () => {
    await renderPage();

    await act(async () => {
      workpaperToggle()!.click();
    });

    expect(workpaperToggle()!.getAttribute("aria-expanded")).toBe("true");
    expect(workpaperRegion()!.hasAttribute("hidden")).toBe(false);
    expect(
      container.querySelector('[data-testid="mobile-workpaper-list"] input[type="number"]')
    ).not.toBeNull();
  });

  it("shows the in-use badge and keeps the section open when amounts are entered", async () => {
    await renderPage();

    expect(workpaperBadge()).toBeNull();

    await act(async () => {
      workpaperToggle()!.click();
    });
    expect(workpaperToggle()!.getAttribute("aria-expanded")).toBe("true");
    expect(workpaperRegion()!.hasAttribute("hidden")).toBe(false);

    await act(async () => {
      typeRevenue("500000");
    });

    await waitForUi(() => {
      expect(workpaperBadge()).not.toBeNull();
      expect(workpaperBadge()!.textContent?.trim()).toBe(
        translateNow("corporateTax.workpaperInUse")
      );
      expect(workpaperToggle()!.getAttribute("aria-expanded")).toBe("true");
      expect(workpaperRegion()!.hasAttribute("hidden")).toBe(false);
    });

    await act(async () => {
      workpaperToggle()!.click();
    });

    expect(workpaperToggle()!.getAttribute("aria-expanded")).toBe("true");
    expect(workpaperRegion()!.hasAttribute("hidden")).toBe(false);
  });

  it("forces the section open with the badge when only a note is entered", async () => {
    await renderPage();

    expect(workpaperBadge()).toBeNull();

    await act(async () => {
      typeNote("Owner drawings reconciled");
    });

    await waitForUi(() => {
      expect(workpaperBadge()).not.toBeNull();
      expect(workpaperBadge()!.textContent?.trim()).toBe(
        translateNow("corporateTax.workpaperInUse")
      );
      expect(workpaperToggle()!.getAttribute("aria-expanded")).toBe("true");
      expect(workpaperRegion()!.hasAttribute("hidden")).toBe(false);
    });
  });
});
