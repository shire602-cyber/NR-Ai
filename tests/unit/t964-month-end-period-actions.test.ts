// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadLocale, t, useI18n } from "@/lib/i18n";
import MonthEndClose from "@/pages/MonthEndClose";

vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "company-1", isLoading: false }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LOCKED_RECORD = {
  id: "close-1",
  periodEnd: "2025-01-31",
  status: "locked",
  closedBy: "Reviewer",
};

let unmount: (() => void) | undefined;

beforeAll(async () => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.scrollIntoView ??= () => undefined;
  Element.prototype.hasPointerCapture ??= () => false;

  await Promise.all([loadLocale("en"), import("@/pages/month-end/YearEndCloseCard")]);
});

afterEach(() => {
  unmount?.();
  unmount = undefined;
  vi.restoreAllMocks();
  useI18n.getState().setLocale("en");
});

async function mountPage(options?: {
  canLock?: boolean;
  canUnlock?: boolean;
  canReopenHardClose?: boolean;
}) {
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
          if (endpoint.endsWith("/history")) return [LOCKED_RECORD];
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
    expect(document.querySelector("table")?.textContent).toContain("Reviewer");
  });

  return client;
}

describe("T-964 month-end period actions", () => {
  it("keeps Unlock visible in the row only when canUnlock is true", async () => {
    await mountPage({ canLock: true, canUnlock: true });
    const row = document.querySelector("table tbody tr");
    expect(row).not.toBeNull();
    const unlockButton = row!.querySelector('[data-testid="button-unlock-2025-01-31"]');
    expect(unlockButton).not.toBeNull();
    expect(unlockButton!.textContent).toContain(t.en["monthEnd.unlock"]);
  });

  it("omits Unlock when canUnlock is false", async () => {
    await mountPage({ canLock: true, canUnlock: false });
    expect(document.querySelector('[data-testid="button-unlock-2025-01-31"]')).toBeNull();
  });

  it("places Request reopen inside the row overflow menu when canLock is true", async () => {
    await mountPage({ canLock: true, canUnlock: true });
    const row = document.querySelector("table tbody tr");
    expect(row).not.toBeNull();

    const reopenLabel = t.en["compliance.closeRequestReopen"];
    expect(row!.textContent).not.toContain(reopenLabel);
    expect(document.body.textContent).not.toContain(reopenLabel);

    const trigger = row!.querySelector<HTMLButtonElement>(
      '[data-testid="button-reopen-2025-01-31"]'
    );
    expect(trigger).not.toBeNull();
    expect(trigger!.getAttribute("aria-label")).toBe(t.en["monthEnd.moreActions"]);
    expect(t.en["monthEnd.moreActions"]).toBe("More actions");

    const event =
      typeof PointerEvent === "function"
        ? new PointerEvent("pointerdown", {
            bubbles: true,
            cancelable: true,
            button: 0,
            ctrlKey: false,
          })
        : new MouseEvent("pointerdown", {
            bubbles: true,
            cancelable: true,
            button: 0,
            ctrlKey: false,
          });
    await act(async () => {
      trigger!.dispatchEvent(event);
    });

    const reopenItem = await vi.waitFor(() => {
      const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
        (el) => el.textContent?.trim() === reopenLabel
      );
      expect(item).toBeDefined();
      return item!;
    });

    await act(async () => {
      reopenItem.click();
    });

    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="reopen-requests"]')).not.toBeNull();
      expect(document.querySelector("#reopen-reason")).not.toBeNull();
    });
  });

  it("hides both the overflow trigger and Request reopen when canLock is false", async () => {
    await mountPage({ canLock: false, canUnlock: true });
    expect(document.querySelector('[data-testid="button-reopen-2025-01-31"]')).toBeNull();
    expect(document.body.textContent).not.toContain(t.en["compliance.closeRequestReopen"]);
    expect(document.querySelector('[data-testid="button-unlock-2025-01-31"]')).not.toBeNull();
  });

  it("uses default styling on Lock period trigger and keeps confirmation dialog", async () => {
    await mountPage({ canLock: true, canUnlock: true });
    const lockLabel = t.en["pages.lockPeriod"];
    const trigger = Array.from(document.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === lockLabel
    );
    expect(trigger).toBeDefined();
    expect(trigger!.className).not.toContain("bg-destructive");

    await act(async () => {
      trigger!.click();
    });

    const dialog = document.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    const confirmAction = Array.from(dialog!.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === lockLabel
    );
    expect(confirmAction).toBeDefined();
    expect(confirmAction!.className).toContain("bg-destructive");
  });
});
