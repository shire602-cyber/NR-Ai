// @vitest-environment jsdom
/**
 * T-126: the Receipts > Automation settings page needs settings.company on the server (T-110), so
 * roles without it (accountant, bookkeeper) see the controls disabled with a hint instead of
 * toggles that answer 403.
 */
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { ReceiptAutomation } from "../../client/src/pages/ReceiptAutopilot";

const mocks = vi.hoisted(() => ({
  allowed: true,
  apiRequest: vi.fn(),
}));

vi.mock("@/lib/queryClient", () => ({
  apiRequest: mocks.apiRequest,
  queryClient: { invalidateQueries: vi.fn() },
}));
vi.mock("@/hooks/use-toast", () => ({
  toast: vi.fn(),
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ company: { id: "c1" }, companyId: "c1", isLoading: false }),
}));
vi.mock("@/hooks/useCompanyPermission", () => ({
  useCompanyPermission: () => ({
    can: (permission: string) => (permission === "settings.company" ? mocks.allowed : true),
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const stats = {
  totalPredictions: 0,
  totalAccepted: 0,
  totalRejected: 0,
  overallAccuracy: 0,
  belowThreshold: false,
  threshold: 0.8,
  config: {
    mode: "hybrid",
    accuracyThreshold: 0.8,
    autopilotEnabled: false,
    autopostThreshold: 0.9,
  },
};

let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLDivElement | null = null;

async function render(allowed: boolean) {
  mocks.allowed = allowed;
  mocks.apiRequest.mockResolvedValue(stats);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root!.render(createElement(QueryClientProvider, { client }, createElement(ReceiptAutomation)));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  return container;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("T-126 ReceiptAutomation gating", () => {
  it("disables the switch and threshold with a hint when the role lacks settings.company", async () => {
    const el = await render(false);
    const toggle = el.querySelector(
      '[data-testid="switch-autopilot-enabled"]'
    ) as HTMLButtonElement;
    const threshold = el.querySelector(
      '[data-testid="select-autopost-threshold"]'
    ) as HTMLButtonElement;
    expect(toggle).toBeTruthy();
    expect(toggle.disabled).toBe(true);
    expect(threshold.disabled).toBe(true);
    expect(el.querySelector('[data-testid="text-automation-manager-only"]')).toBeTruthy();
  });

  it("leaves the controls live for a role with settings.company", async () => {
    const el = await render(true);
    const toggle = el.querySelector(
      '[data-testid="switch-autopilot-enabled"]'
    ) as HTMLButtonElement;
    const threshold = el.querySelector(
      '[data-testid="select-autopost-threshold"]'
    ) as HTMLButtonElement;
    expect(toggle.disabled).toBe(false);
    expect(threshold.disabled).toBe(false);
    expect(el.querySelector('[data-testid="text-automation-manager-only"]')).toBeNull();
  });

  it("has the hint in both catalogs", () => {
    for (const lang of ["en", "ar"]) {
      const json = JSON.parse(
        readFileSync(`client/src/locales/${lang}/purchases.json`, "utf8")
      ) as Record<string, string>;
      expect(json["purchases.automation.managerOnly"], lang).toBeTruthy();
    }
  });
});
