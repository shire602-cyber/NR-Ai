// @vitest-environment jsdom
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadLocale, t, useI18n } from "@/lib/i18n";
import MonthEndClose from "@/pages/MonthEndClose";

vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "company-1", isLoading: false }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let unmount: (() => void) | undefined;

const LOCKED_HISTORY = [
  { id: "close-1", periodEnd: "2025-01-31", status: "locked", closedBy: "Reviewer" },
];

beforeAll(async () => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  await Promise.all([
    loadLocale("en"),
    loadLocale("ar"),
    import("@/pages/month-end/YearEndCloseCard"),
  ]);
});

afterEach(() => {
  unmount?.();
  onlineManager.setOnline(true);
  vi.restoreAllMocks();
  useI18n.getState().setLocale("en");
});

async function mountPage(
  options?: {
    canLock?: boolean;
    canUnlock?: boolean;
    canReopenHardClose?: boolean;
  },
  historyQuery = async (): Promise<unknown> => LOCKED_HISTORY
) {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        queryFn: async ({ queryKey: [path] }) => {
          const endpoint = String(path);
          if (endpoint.includes("/checklist?")) {
            return {
              checklist: [
                {
                  id: 1,
                  title: "Bank reconciliation",
                  description: "Review",
                  status: "complete",
                },
              ],
            };
          }
          if (endpoint.endsWith("/history")) return historyQuery();
          if (endpoint.endsWith("/settings")) {
            return {
              postYearEndClosingEntry: false,
              requireChecklistToLock: false,
              lockThroughDate: null,
              permissions: {
                canLock: options?.canLock ?? true,
                canUnlock: options?.canUnlock ?? false,
                canReopenHardClose: options?.canReopenHardClose ?? false,
              },
            };
          }
          return [];
        },
      },
    },
  });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  unmount = () => {
    act(() => root.unmount());
    client.clear();
    container.remove();
  };
  await act(async () => {
    useI18n.getState().setLocale("en");
    root.render(createElement(QueryClientProvider, { client }, createElement(MonthEndClose)));
    await vi.dynamicImportSettled();
  });
  await vi.waitFor(async () => {
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(client.isFetching()).toBe(0);
    expect(document.querySelector("table")).not.toBeNull();
  });
  return client;
}

describe("month-end close row actions", () => {
  it("keeps Unlock inline and moves Request reopen into the row menu when canUnlock and canLock are true", async () => {
    await mountPage({ canLock: true, canUnlock: true, canReopenHardClose: false });
    const table = document.querySelector("table")!;

    const unlockButton = table.querySelector<HTMLElement>(
      '[data-testid="button-unlock-2025-01-31"]'
    );
    expect(unlockButton).not.toBeNull();
    expect(unlockButton!.textContent).toContain(t.en["monthEnd.unlock"]);
    expect(table.querySelector('[data-testid="button-reopen-2025-01-31"]')).toBeNull();
    expect(document.querySelector('[data-testid="button-reopen-2025-01-31"]')).toBeNull();

    const trigger = table.querySelector<HTMLElement>(
      '[data-testid="button-row-actions-2025-01-31"]'
    );
    expect(trigger).not.toBeNull();
    expect(trigger!.getAttribute("aria-label")).toBe(t.en["components.rowMoreActions"]);

    await act(async () => {
      trigger!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    });

    const reopenItem = document.querySelector<HTMLElement>(
      '[data-testid="button-reopen-2025-01-31"]'
    );
    expect(reopenItem).not.toBeNull();
    expect(reopenItem!.getAttribute("role")).toBe("menuitem");
    expect(reopenItem!.textContent).toContain(t.en["compliance.closeRequestReopen"]);
    expect(table.querySelector('[data-testid="button-reopen-2025-01-31"]')).toBeNull();
  });

  it("shows the visible Unlock button with no menu when canUnlock is true and canLock is false", async () => {
    await mountPage({ canLock: false, canUnlock: true, canReopenHardClose: false });
    const table = document.querySelector("table")!;

    const unlockButton = table.querySelector<HTMLElement>(
      '[data-testid="button-unlock-2025-01-31"]'
    );
    expect(unlockButton).not.toBeNull();
    expect(unlockButton!.textContent).toContain(t.en["monthEnd.unlock"]);
    expect(document.querySelector('[data-testid="button-row-actions-2025-01-31"]')).toBeNull();
    expect(document.querySelector('[data-testid="button-reopen-2025-01-31"]')).toBeNull();
  });

  it("keeps Request reopen inline with no menu when canLock is true and canUnlock is false", async () => {
    await mountPage({ canLock: true, canUnlock: false, canReopenHardClose: false });
    const table = document.querySelector("table")!;

    const reopenButton = table.querySelector('[data-testid="button-reopen-2025-01-31"]');
    expect(reopenButton).not.toBeNull();
    expect(reopenButton!.textContent).toContain(t.en["compliance.closeRequestReopen"]);
    expect(document.querySelector('[data-testid="button-row-actions-2025-01-31"]')).toBeNull();
    expect(document.querySelector('[data-testid="button-unlock-2025-01-31"]')).toBeNull();
  });

  it("renders no row actions or menu trigger when the user has neither permission", async () => {
    await mountPage({ canLock: false, canUnlock: false, canReopenHardClose: false });

    expect(document.querySelector('[data-testid="button-reopen-2025-01-31"]')).toBeNull();
    expect(document.querySelector('[data-testid="button-unlock-2025-01-31"]')).toBeNull();
    expect(document.querySelector('[data-testid="button-row-actions-2025-01-31"]')).toBeNull();
  });

  it("renders the Lock Period button with default variant classes rather than destructive", async () => {
    await mountPage({ canLock: true, canUnlock: false, canReopenHardClose: false });
    const copy = t.en;

    const lockButton = Array.from(document.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === copy["pages.lockPeriod"]
    );
    expect(lockButton).toBeDefined();
    expect(lockButton!.classList.contains("bg-destructive")).toBe(false);
    expect(lockButton!.classList.contains("text-destructive-foreground")).toBe(false);
    expect(lockButton!.classList.contains("bg-primary")).toBe(true);
    expect(lockButton!.classList.contains("text-primary-foreground")).toBe(true);
    expect(lockButton!.getAttribute("data-variant")).toBe("default");
  });
});
