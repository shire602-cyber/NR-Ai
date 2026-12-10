// @vitest-environment jsdom
/**
 * T-869: NotificationBell renders navigable notifications as links, actionless rows as buttons,
 * and keeps the "View all notifications" footer visible when empty; AccountMenu shows the signed-in
 * user's name and email in a non-interactive label.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeNotification(overrides: {
  id: string;
  title: string;
  message: string;
  actionUrl?: string | null;
  isRead?: boolean;
}) {
  return {
    userId: "u1",
    type: "info",
    priority: "normal",
    actionUrl: null as string | null,
    isRead: false,
    isDismissed: false,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

type TestNotification = ReturnType<typeof makeNotification>;

const mockState = vi.hoisted(() => ({
  notifications: [] as TestNotification[],
  unreadCount: 0,
  user: null as { name?: string | null; email?: string | null } | null,
}));

vi.mock("@/hooks/useNotifications", () => ({
  useNotifications: () => ({
    notifications: mockState.notifications,
    unreadCount: mockState.unreadCount,
    otherCompaniesUnread: 0,
    markAsRead: vi.fn(async () => {}),
    markAllAsRead: vi.fn(async () => {}),
    isConnected: false,
  }),
}));

vi.mock("@/components/ActiveCompanyProvider", () => ({
  useActiveCompany: () => ({
    companyId: undefined,
    companyListState: "empty",
    companies: [],
    isPaused: false,
    retryCompanyList: vi.fn(),
  }),
}));

vi.mock("@/hooks/useCurrentUser", () => ({
  useCurrentUser: () => ({ data: mockState.user }),
}));

vi.mock("@/hooks/useSessionActions", () => ({
  useSessionActions: () => ({
    signOut: vi.fn(async () => {}),
    toggleLanguage: vi.fn(),
    locale: "en",
  }),
}));

let container: HTMLDivElement;
let root: Root;

async function openMenuTrigger(selector: string) {
  const trigger = container.querySelector<HTMLElement>(selector);
  expect(trigger).not.toBeNull();
  await act(async () => {
    trigger!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
}

async function renderAndOpenBell() {
  const { NotificationBell } = await import("@/components/NotificationBell");
  await act(async () => {
    root.render(createElement(Router, null, createElement(NotificationBell)));
  });
  await openMenuTrigger('[data-testid="button-notifications"]');
  const menu = document.querySelector('[role="menu"]');
  expect(menu).not.toBeNull();
  return menu!;
}

beforeAll(async () => {
  if (typeof Element.prototype.scrollIntoView !== "function") {
    Element.prototype.scrollIntoView = () => {};
  }
  if (typeof window.matchMedia !== "function") {
    window.matchMedia = ((query: string) =>
      ({
        matches: false,
        media: query,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
      }) as unknown as MediaQueryList) as typeof window.matchMedia;
  }
  const { loadLocale, useI18n } = await import("@/lib/i18n");
  await loadLocale("en");
  useI18n.setState({ locale: "en" });
});

beforeEach(() => {
  mockState.notifications = [];
  mockState.unreadCount = 0;
  mockState.user = null;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

describe("T-869 NotificationBell and AccountMenu", () => {
  it("renders notifications with actionUrl as links and those without as buttons", async () => {
    mockState.notifications = [
      makeNotification({
        id: "n-with-url",
        title: "Draft ready for review",
        message: "Open the target page to continue.",
        actionUrl: "/some/target",
      }),
      makeNotification({
        id: "n-without-url",
        title: "Routine status update",
        message: "No further action is required.",
        isRead: true,
      }),
    ];
    mockState.unreadCount = 1;

    const menu = await renderAndOpenBell();

    const link = menu.querySelector<HTMLAnchorElement>('a[href="/some/target"]');
    expect(link).not.toBeNull();
    expect(link!.tagName).toBe("A");
    expect(link!.textContent).toContain("Draft ready for review");

    const plainButton = Array.from(menu.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Routine status update")
    );
    expect(plainButton).toBeDefined();
    expect(plainButton!.tagName).toBe("BUTTON");
    expect(plainButton!.closest("a")).toBeNull();
  });

  it("renders View all notifications even when there are zero notifications", async () => {
    const menu = await renderAndOpenBell();
    expect(menu.textContent).toContain("View all notifications");
  });

  it("shows signed-in user name and email in a non-interactive AccountMenu label", async () => {
    mockState.user = { name: "Test Person", email: "person@example.test" };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { AccountMenu } = await import("@/components/layout/AccountMenu");
    try {
      await act(async () => {
        root.render(
          createElement(
            QueryClientProvider,
            { client },
            createElement(Router, null, createElement(AccountMenu))
          )
        );
      });

      await openMenuTrigger('[data-testid="button-profile"]');

      const menu = document.querySelector('[data-testid="menu-account"]');
      expect(menu).not.toBeNull();
      expect(menu!.textContent).toContain("Test Person");
      expect(menu!.textContent).toContain("person@example.test");

      const emailEl = Array.from(menu!.querySelectorAll("*")).find(
        (el) => el.childElementCount === 0 && el.textContent?.trim() === "person@example.test"
      );
      expect(emailEl).toBeDefined();
      expect(emailEl!.closest('button, a, [role="menuitem"]')).toBeNull();
    } finally {
      client.clear();
    }
  });
});
