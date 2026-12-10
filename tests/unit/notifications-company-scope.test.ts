// @vitest-environment jsdom
import { createElement, act } from "react";
import type { ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatMessage,
  loadFirmNamespaces,
  loadLocale,
  namespacesForPath,
  t,
  useI18n,
} from "../../client/src/lib/i18n";

type SocketHandler = (...args: unknown[]) => void;

const h = vi.hoisted(() => ({
  client: null as unknown,
  apiRequest: vi.fn(),
  toast: vi.fn(),
  location: "/notifications",
  search: "",
  navigate: vi.fn(),
  companyId: undefined as string | undefined,
  companyListState: "ready" as string,
  companies: [] as Array<{ id: string; name: string }>,
  isPaused: false,
  companyError: null as unknown,
  retryCompanyList: vi.fn(),
  currentUser: { data: { id: "u1", companyId: "alpha-id" } },
  socketHandlers: {} as Record<string, SocketHandler>,
  socketDisconnect: vi.fn(),
  io: vi.fn(),
  dropdownOpen: false,
  dropdownOnOpenChange: undefined as ((open: boolean) => void) | undefined,
}));

vi.mock("wouter", () => ({
  Link: ({
    href,
    children,
    onClick,
    className,
    ...rest
  }: {
    href: string;
    children: ReactNode;
    onClick?: () => void;
    className?: string;
    [key: string]: unknown;
  }) => createElement("a", { href, onClick, className, ...rest }, children),
  useLocation: () => [h.location, h.navigate] as const,
  useSearch: () => h.search,
}));

vi.mock("@/components/ActiveCompanyProvider", () => ({
  useActiveCompany: () => ({
    companyId: h.companyId,
    companyListState: h.companyListState,
    companies: h.companies,
    isPaused: h.isPaused,
    error: h.companyError,
    retryCompanyList: h.retryCompanyList,
  }),
}));

vi.mock("@/hooks/useCurrentUser", () => ({
  useCurrentUser: () => h.currentUser,
}));

vi.mock("@/lib/auth", () => ({
  getAuthHeaders: () => ({}),
  refreshSession: vi.fn(async () => true),
}));

vi.mock("@/lib/api", () => ({
  API_BASE_URL: "",
  apiUrl: (p: string) => p,
}));

vi.mock("@/lib/csrf", () => ({
  withCsrfHeader: async (_method: string, headers: Record<string, string>) => headers,
}));

vi.mock("socket.io-client", () => ({
  io: (...args: unknown[]) => {
    h.io(...args);
    return {
      on: (event: string, fn: SocketHandler) => {
        h.socketHandlers[event] = fn;
      },
      connect: vi.fn(),
      disconnect: h.socketDisconnect,
    };
  },
}));

vi.mock("@/lib/queryClient", () => {
  class ApiError extends Error {
    constructor(
      message: string,
      public readonly status: number
    ) {
      super(message);
    }
  }
  return {
    ApiError,
    apiRequest: (...args: unknown[]) => h.apiRequest(...args),
    get queryClient() {
      return h.client;
    },
  };
});

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: h.toast }) }));

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({
    children,
    open,
    onOpenChange,
  }: {
    children: ReactNode;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
  }) => {
    h.dropdownOpen = !!open;
    h.dropdownOnOpenChange = onOpenChange;
    return children;
  },
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => children,
  DropdownMenuContent: ({ children }: { children: ReactNode }) =>
    createElement("div", { "data-testid": "dropdown-content" }, children),
  DropdownMenuItem: ({
    children,
    onSelect,
    disabled,
    asChild,
    ...rest
  }: {
    children: ReactNode;
    onSelect?: () => void;
    disabled?: boolean;
    asChild?: boolean;
    "data-testid"?: string;
  }) =>
    asChild
      ? children
      : createElement("button", { ...rest, disabled, onClick: () => onSelect?.() }, children),
}));

import Notifications from "../../client/src/pages/Notifications";
import { NotificationBell } from "../../client/src/components/NotificationBell";
import {
  isNotificationInScope,
  isNotificationsQueryKey,
  notificationScopeCompanyId,
  notificationsPath,
  notificationsReadAllPath,
  parseNotificationScope,
  resolvePageNotificationScope,
} from "../../client/src/lib/notification-scope";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ALPHA_ID = "11111111-1111-4111-8111-111111111111";
const ECHO_ID = "22222222-2222-4222-8222-222222222222";

const nowIso = new Date().toISOString();
const alphaRow = {
  id: "n-alpha",
  userId: "u1",
  companyId: ALPHA_ID,
  companyName: "Alpha LLC",
  type: "system",
  priority: "normal",
  title: "Alpha VAT notice",
  message: "Alpha books updated.",
  isRead: false,
  isDismissed: false,
  actionUrl: null,
  createdAt: nowIso,
};
const echoRow = {
  id: "n-echo",
  userId: "u1",
  companyId: ECHO_ID,
  companyName: "Echo Trading",
  type: "system",
  priority: "normal",
  title: "Echo payroll notice",
  message: "Echo payroll ready.",
  isRead: false,
  isDismissed: false,
  actionUrl: null,
  createdAt: nowIso,
};
const accountRow = {
  id: "n-account",
  userId: "u1",
  companyId: null,
  companyName: null,
  type: "system",
  priority: "normal",
  title: "Account security notice",
  message: "New device sign-in.",
  isRead: false,
  isDismissed: false,
  actionUrl: null,
  createdAt: nowIso,
};

const listPayload = (
  rows: Array<typeof alphaRow | typeof echoRow | typeof accountRow>,
  otherCompaniesUnread = 0
) => ({
  notifications: rows,
  unreadCount: rows.filter((r) => !r.isRead).length,
  otherCompaniesUnread,
});

const twoCompanies = [
  { id: ALPHA_ID, name: "Alpha LLC" },
  { id: ECHO_ID, name: "Echo Trading" },
];

let root: Root;
let container: HTMLElement;
let queryUrls: string[];
let queryHandlers: Record<string, () => Promise<unknown>>;

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: 0,
        queryFn: ({ queryKey }) => {
          const url = String(queryKey[0]);
          queryUrls.push(url);
          const fn = queryHandlers[url];
          if (!fn) throw new Error(`Unexpected query URL: ${url}`);
          return fn();
        },
      },
      mutations: { retry: false },
    },
  });
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
  });
}

async function renderPage(client: QueryClient) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(Notifications)));
  });
  await flush();
}

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

beforeEach(() => {
  h.location = "/notifications";
  h.search = "";
  h.companyId = ALPHA_ID;
  h.companyListState = "ready";
  h.companies = [twoCompanies[0]];
  h.isPaused = false;
  h.companyError = null;
  h.retryCompanyList.mockReset();
  h.apiRequest.mockReset();
  h.apiRequest.mockResolvedValue({});
  h.toast.mockReset();
  h.navigate.mockReset();
  h.socketDisconnect.mockReset();
  h.io.mockReset();
  h.socketHandlers = {};
  h.dropdownOpen = false;
  h.dropdownOnOpenChange = undefined;
  queryUrls = [];
  queryHandlers = {
    [`/api/notifications?companyId=${ALPHA_ID}`]: async () => listPayload([alphaRow, accountRow]),
    [`/api/notifications?companyId=${ECHO_ID}`]: async () => listPayload([echoRow, accountRow]),
    "/api/notifications": async () => listPayload([alphaRow, echoRow, accountRow]),
    "/api/regulatory-news": async () => [],
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("notification-scope helper", () => {
  it("resolves scope company id by route", () => {
    expect(notificationScopeCompanyId("/firm", ALPHA_ID)).toBeUndefined();
    expect(notificationScopeCompanyId("/firm/", ALPHA_ID)).toBeUndefined();
    expect(notificationScopeCompanyId("/firm/clients", ALPHA_ID)).toBeUndefined();
    expect(notificationScopeCompanyId("/firm/command-center?tab=1", ALPHA_ID)).toBeUndefined();
    expect(notificationScopeCompanyId("/firmware", ALPHA_ID)).toBe(ALPHA_ID);
    expect(notificationScopeCompanyId("/notifications", ALPHA_ID)).toBe(ALPHA_ID);
    expect(notificationScopeCompanyId("/dashboard", undefined)).toBeUndefined();
  });

  it("parses page scope from query string and resolves page scope without a /firm branch", () => {
    expect(parseNotificationScope("")).toBe("company");
    expect(parseNotificationScope("scope=company")).toBe("company");
    expect(parseNotificationScope("?scope=company")).toBe("company");
    expect(parseNotificationScope("scope=all")).toBe("all");
    expect(parseNotificationScope("?scope=all&foo=1")).toBe("all");

    expect(resolvePageNotificationScope("scope=all", undefined, "error")).toEqual({
      ready: true,
      scopeCompanyId: undefined,
      mode: "all",
    });
    expect(resolvePageNotificationScope("scope=company", ALPHA_ID, "ready")).toEqual({
      ready: true,
      scopeCompanyId: ALPHA_ID,
      mode: "company",
    });
    expect(resolvePageNotificationScope("", undefined, "error")).toEqual({
      ready: false,
      scopeCompanyId: undefined,
      mode: "company",
    });
    expect(resolvePageNotificationScope("", undefined, "empty")).toEqual({
      ready: true,
      scopeCompanyId: undefined,
      mode: "company",
    });
  });

  it("builds notifications and read-all paths with optional companyId", () => {
    expect(notificationsPath()).toBe("/api/notifications");
    expect(notificationsPath(ALPHA_ID)).toBe(`/api/notifications?companyId=${ALPHA_ID}`);
    expect(notificationsPath("a&b")).toBe("/api/notifications?companyId=a%26b");
    expect(notificationsReadAllPath()).toBe("/api/notifications/read-all");
    expect(notificationsReadAllPath(ALPHA_ID)).toBe(
      `/api/notifications/read-all?companyId=${ALPHA_ID}`
    );
  });

  it("matches notification query keys with or without query string", () => {
    expect(isNotificationsQueryKey(["/api/notifications"])).toBe(true);
    expect(isNotificationsQueryKey([`/api/notifications?companyId=${ALPHA_ID}`])).toBe(true);
    expect(isNotificationsQueryKey(["/api/regulatory-news"])).toBe(false);
    expect(isNotificationsQueryKey(["/api/notification-preferences"])).toBe(false);
    expect(isNotificationsQueryKey([])).toBe(false);
    expect(isNotificationsQueryKey([42])).toBe(false);
  });

  it("checks whether a notification belongs to the active scope", () => {
    expect(isNotificationInScope({ companyId: ALPHA_ID }, undefined)).toBe(true);
    expect(isNotificationInScope({ companyId: ECHO_ID }, undefined)).toBe(true);
    expect(isNotificationInScope({ companyId: null }, undefined)).toBe(true);
    expect(isNotificationInScope({ companyId: ALPHA_ID }, ALPHA_ID)).toBe(true);
    expect(isNotificationInScope({ companyId: null }, ALPHA_ID)).toBe(true);
    expect(isNotificationInScope({ companyId: undefined }, ALPHA_ID)).toBe(true);
    expect(isNotificationInScope({}, ALPHA_ID)).toBe(true);
    expect(isNotificationInScope({ companyId: ECHO_ID }, ALPHA_ID)).toBe(false);
  });

  it("loads notification scope and company copy in firm namespaces for both English and Arabic", async () => {
    expect(namespacesForPath("/firm/staff")).toContain("pageLabels");
    await Promise.all([loadFirmNamespaces("en"), loadFirmNamespaces("ar")]);
    expect(t.en["pageLabels.notificationCompany"]).toBe("Company: {name}");
    expect(t.ar["pageLabels.notificationCompany"]).toBe("الشركة: {name}");
    expect(t.en["pageLabels.notificationScopeCompany"]).toBe("This company");
    expect(t.ar["pageLabels.notificationScopeCompany"]).toBe("هذه الشركة");
    expect(t.en["pageLabels.notificationScopeAll"]).toBe("All companies");
    expect(t.ar["pageLabels.notificationScopeAll"]).toBe("كل الشركات");
    expect(t.en["pageLabels.notificationOtherCompanies"]).toBe("{count} unread in other companies");
    expect(t.ar["pageLabels.notificationOtherCompanies"]).toBe("{count} غير مقروء في شركات أخرى");
  });
});

describe.each(["en", "ar"] as const)("Notifications page company scope (%s)", (locale) => {
  beforeEach(() => {
    act(() => useI18n.getState().setLocale(locale));
  });

  it("scopes the list request to activeCompany and hides other clients and company labels", async () => {
    const client = makeClient();
    h.client = client;
    h.location = "/notifications";
    h.search = "";
    h.companyId = ALPHA_ID;

    await renderPage(client);

    expect(queryUrls).toContain(`/api/notifications?companyId=${ALPHA_ID}`);
    expect(queryUrls).not.toContain("/api/notifications");
    expect(container.querySelector('[data-testid="card-notification-n-alpha"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="card-notification-n-account"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="card-notification-n-echo"]')).toBeNull();
    expect(container.querySelector('[data-testid="notification-company-n-alpha"]')).toBeNull();
  });

  it("ignores /firm route pathname on the page and stays in company mode without ?scope=all", async () => {
    const client = makeClient();
    h.client = client;
    h.location = "/firm/clients";
    h.search = "";
    h.companyId = ALPHA_ID;

    await renderPage(client);

    expect(queryUrls).toContain(`/api/notifications?companyId=${ALPHA_ID}`);
    expect(queryUrls).not.toContain("/api/notifications");
    expect(container.querySelector('[data-testid="notification-company-n-alpha"]')).toBeNull();
  });

  it("fetches the new company scope and updates the list when switching active company", async () => {
    const client = makeClient();
    h.client = client;
    h.location = "/notifications";
    h.search = "scope=company";
    h.companyId = ALPHA_ID;

    await renderPage(client);
    expect(container.querySelector('[data-testid="card-notification-n-alpha"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="card-notification-n-echo"]')).toBeNull();

    h.companyId = ECHO_ID;
    await renderPage(client);

    expect(queryUrls).toContain(`/api/notifications?companyId=${ECHO_ID}`);
    expect(container.querySelector('[data-testid="card-notification-n-echo"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="card-notification-n-account"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="card-notification-n-alpha"]')).toBeNull();
  });

  it("POSTs mark-all-read with the active companyId in company mode and unscoped in ?scope=all", async () => {
    const client = makeClient();
    h.client = client;
    h.location = "/notifications";
    h.search = "";
    h.companyId = ALPHA_ID;

    await renderPage(client);
    const markAllBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="button-mark-all-read"]'
    );
    expect(markAllBtn).not.toBeNull();

    await act(async () => {
      markAllBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();

    expect(h.apiRequest).toHaveBeenCalledWith(
      "POST",
      `/api/notifications/read-all?companyId=${ALPHA_ID}`
    );
    expect(
      queryUrls.filter((u) => u === `/api/notifications?companyId=${ALPHA_ID}`).length
    ).toBeGreaterThanOrEqual(2);

    h.apiRequest.mockClear();
    h.search = "scope=all";
    await renderPage(client);

    const markAllInAllMode = container.querySelector<HTMLButtonElement>(
      '[data-testid="button-mark-all-read"]'
    );
    expect(markAllInAllMode).not.toBeNull();
    await act(async () => {
      markAllInAllMode!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(h.apiRequest).toHaveBeenCalledWith("POST", "/api/notifications/read-all");
  });

  it("uses unscoped request and displays localized Company labels when ?scope=all is set, even if company list errored", async () => {
    const client = makeClient();
    h.client = client;
    h.location = "/notifications";
    h.search = "scope=all";
    h.companyId = undefined;
    h.companyListState = "error";

    await renderPage(client);

    expect(queryUrls).toContain("/api/notifications");
    expect(queryUrls).not.toContain(`/api/notifications?companyId=${ALPHA_ID}`);
    expect(container.querySelector('[data-testid="card-notification-n-alpha"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="card-notification-n-echo"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="card-notification-n-account"]')).not.toBeNull();

    const expectedAlphaLabel = formatMessage(t[locale]["pageLabels.notificationCompany"], {
      name: alphaRow.companyName,
    });
    const expectedEchoLabel = formatMessage(t[locale]["pageLabels.notificationCompany"], {
      name: echoRow.companyName,
    });
    expect(
      container.querySelector('[data-testid="notification-company-n-alpha"]')?.textContent
    ).toBe(expectedAlphaLabel);
    expect(
      container.querySelector('[data-testid="notification-company-n-echo"]')?.textContent
    ).toBe(expectedEchoLabel);
    expect(container.querySelector('[data-testid="notification-company-n-account"]')).toBeNull();
  });

  it("shows the segmented scope switch only when the person has more than one company", async () => {
    const client = makeClient();
    h.client = client;
    h.location = "/notifications";
    h.search = "";
    h.companyId = ALPHA_ID;
    h.companies = [twoCompanies[0]];

    await renderPage(client);
    expect(container.querySelector('[data-testid="notification-scope-switch"]')).toBeNull();

    h.companies = twoCompanies;
    await renderPage(client);

    const switcher = container.querySelector('[data-testid="notification-scope-switch"]');
    expect(switcher).not.toBeNull();
    const companyOption = switcher!.querySelector<HTMLAnchorElement>(
      '[data-testid="notification-scope-company"]'
    );
    const allOption = switcher!.querySelector<HTMLAnchorElement>(
      '[data-testid="notification-scope-all"]'
    );
    expect(companyOption?.textContent).toBe(t[locale]["pageLabels.notificationScopeCompany"]);
    expect(companyOption?.getAttribute("href")).toBe("/notifications?scope=company");
    expect(companyOption?.getAttribute("aria-current")).toBe("page");
    expect(allOption?.textContent).toBe(t[locale]["pageLabels.notificationScopeAll"]);
    expect(allOption?.getAttribute("href")).toBe("/notifications?scope=all");
    expect(allOption?.getAttribute("aria-current")).toBeNull();
  });

  it("shows the other-companies unread link in company mode when otherCompaniesUnread > 0", async () => {
    const client = makeClient();
    h.client = client;
    h.location = "/notifications";
    h.search = "";
    h.companyId = ALPHA_ID;
    queryHandlers[`/api/notifications?companyId=${ALPHA_ID}`] = async () =>
      listPayload([alphaRow, accountRow], 3);

    await renderPage(client);

    const banner = container.querySelector('[data-testid="notifications-other-companies"]');
    expect(banner).not.toBeNull();
    const link = banner!.querySelector<HTMLAnchorElement>('a[href="/notifications?scope=all"]');
    expect(link).not.toBeNull();
    expect(link!.textContent).toBe(
      formatMessage(t[locale]["pageLabels.notificationOtherCompanies"], { count: 3 })
    );

    // Switching to ?scope=all hides the other-companies banner.
    h.search = "scope=all";
    await renderPage(client);
    expect(container.querySelector('[data-testid="notifications-other-companies"]')).toBeNull();
  });

  it("shows LoadErrorState with Retry when company list is in error or paused state", async () => {
    for (const state of [
      { companyListState: "error", isPaused: false },
      { companyListState: "waiting", isPaused: true },
    ]) {
      const client = makeClient();
      h.client = client;
      h.location = "/notifications";
      h.search = "";
      h.companyId = undefined;
      h.companyListState = state.companyListState;
      h.isPaused = state.isPaused;
      h.retryCompanyList.mockReset();
      queryUrls = [];

      await renderPage(client);

      expect(queryUrls.filter((u) => u.startsWith("/api/notifications"))).toEqual([]);
      const errorPanel = container.querySelector('[role="alert"]');
      expect(errorPanel).not.toBeNull();
      expect(container.textContent).not.toContain(t[locale]["pageLabels.noNotifications"]);

      const retryBtn = errorPanel!.querySelector<HTMLButtonElement>("button");
      expect(retryBtn).not.toBeNull();
      expect(retryBtn!.textContent).toContain(t[locale]["firm.retry"]);
      await act(async () => {
        retryBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(h.retryCompanyList).toHaveBeenCalledTimes(1);
    }
  });
});

describe.each(["en", "ar"] as const)("NotificationBell company scope (%s)", (locale) => {
  beforeEach(() => {
    act(() => useI18n.getState().setLocale(locale));
  });

  it("refetches on socket push, updates otherCompaniesUnread for another company, and updates active company rows", async () => {
    const fetchedUrls: string[] = [];
    let currentResponse = listPayload([alphaRow, accountRow], 0);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        fetchedUrls.push(String(url));
        return {
          ok: true,
          status: 200,
          json: async () => currentResponse,
        };
      })
    );

    h.location = "/dashboard";
    h.companyId = ALPHA_ID;

    await act(async () => {
      root.render(createElement(NotificationBell));
    });
    await vi.waitFor(() => expect(h.socketHandlers["notification:new"]).toBeTypeOf("function"));
    await flush();

    expect(fetchedUrls).toEqual([`/api/notifications?companyId=${ALPHA_ID}`]);
    const badge = () => container.querySelector('[data-testid="button-notifications"] span');
    expect(badge()?.textContent).toBe("2");
    expect(container.querySelector('[data-testid="notification-company-n-alpha"]')).toBeNull();
    expect(container.querySelector('[data-testid="bell-other-companies"]')).toBeNull();

    // Socket push for another company triggers a refetch and surfaces otherCompaniesUnread.
    currentResponse = listPayload([alphaRow, accountRow], 1);
    await act(async () => {
      h.socketHandlers["notification:new"]({
        ...echoRow,
        id: "n-echo-live",
        title: "Echo live push",
      });
    });
    await flush();

    expect(badge()?.textContent).toBe("2");
    expect(container.textContent).not.toContain("Echo live push");
    const otherLink = container.querySelector<HTMLAnchorElement>(
      '[data-testid="bell-other-companies"] a[href="/notifications?scope=all"]'
    );
    expect(otherLink).not.toBeNull();
    expect(otherLink!.textContent).toBe(
      formatMessage(t[locale]["pageLabels.notificationOtherCompanies"], { count: 1 })
    );

    // Clicking the other-companies link closes the bell menu.
    await act(async () => h.dropdownOnOpenChange?.(true));
    expect(h.dropdownOpen).toBe(true);
    await act(async () => {
      otherLink!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(h.dropdownOpen).toBe(false);

    // Non-firm bell footer links to /notifications (not ?scope=all).
    const appViewAll = container.querySelector<HTMLAnchorElement>('[data-testid="bell-view-all"]');
    expect(appViewAll?.getAttribute("href")).toBe("/notifications");

    // Socket push for the active company refetches and updates the count and list.
    currentResponse = listPayload(
      [
        {
          ...alphaRow,
          id: "n-alpha-live",
          title: "Alpha live push",
        },
        alphaRow,
        accountRow,
      ],
      1
    );
    await act(async () => {
      h.socketHandlers["notification:new"]({
        ...alphaRow,
        id: "n-alpha-live",
        title: "Alpha live push",
      });
    });
    await flush();
    expect(badge()?.textContent).toBe("3");
    expect(container.textContent).toContain("Alpha live push");
  });

  it("refetches on company switch without disconnecting or recreating the socket", async () => {
    const fetchedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const u = String(url);
        fetchedUrls.push(u);
        if (u.includes(ECHO_ID)) {
          return {
            ok: true,
            status: 200,
            json: async () => listPayload([echoRow, accountRow], 1),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => listPayload([alphaRow, accountRow], 1),
        };
      })
    );

    h.location = "/dashboard";
    h.companyId = ALPHA_ID;

    await act(async () => {
      root.render(createElement(NotificationBell));
    });
    await vi.waitFor(() => expect(h.socketHandlers["notification:new"]).toBeTypeOf("function"));
    await flush();

    expect(h.io).toHaveBeenCalledTimes(1);
    expect(h.socketDisconnect).not.toHaveBeenCalled();
    expect(fetchedUrls).toEqual([`/api/notifications?companyId=${ALPHA_ID}`]);

    // Switch company: must refetch ECHO scope without recreating the socket.
    h.companyId = ECHO_ID;
    await act(async () => {
      root.render(createElement(NotificationBell));
    });
    await flush();

    expect(h.io).toHaveBeenCalledTimes(1);
    expect(h.socketDisconnect).not.toHaveBeenCalled();
    expect(fetchedUrls).toEqual([
      `/api/notifications?companyId=${ALPHA_ID}`,
      `/api/notifications?companyId=${ECHO_ID}`,
    ]);

    // Subsequent socket push refetches using the updated ref scope (ECHO_ID).
    await act(async () => {
      h.socketHandlers["notification:new"]({ ...echoRow, id: "n-echo-2" });
    });
    await flush();
    expect(fetchedUrls[fetchedUrls.length - 1]).toBe(`/api/notifications?companyId=${ECHO_ID}`);
  });

  it("bell: uses unscoped fetch, localized Company labels, and View all link to /notifications?scope=all on firm routes", async () => {
    const fetchedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        fetchedUrls.push(String(url));
        return {
          ok: true,
          status: 200,
          json: async () => listPayload([alphaRow, echoRow, accountRow]),
        };
      })
    );

    h.location = "/firm/command-center";
    h.companyId = ALPHA_ID;

    await act(async () => {
      root.render(createElement(NotificationBell));
    });
    await flush();

    expect(fetchedUrls).toContain("/api/notifications");
    expect(fetchedUrls).not.toContain(`/api/notifications?companyId=${ALPHA_ID}`);

    const expectedAlphaLabel = formatMessage(t[locale]["pageLabels.notificationCompany"], {
      name: alphaRow.companyName,
    });
    const expectedEchoLabel = formatMessage(t[locale]["pageLabels.notificationCompany"], {
      name: echoRow.companyName,
    });
    expect(
      container.querySelector('[data-testid="notification-company-n-alpha"]')?.textContent
    ).toBe(expectedAlphaLabel);
    expect(
      container.querySelector('[data-testid="notification-company-n-echo"]')?.textContent
    ).toBe(expectedEchoLabel);
    expect(container.querySelector('[data-testid="notification-company-n-account"]')).toBeNull();

    const viewAllLink = container.querySelector<HTMLAnchorElement>('[data-testid="bell-view-all"]');
    expect(viewAllLink).not.toBeNull();
    expect(viewAllLink!.getAttribute("href")).toBe("/notifications?scope=all");
    expect(viewAllLink!.textContent).toBe(t[locale]["components.notificationsViewAll"]);

    await act(async () => h.dropdownOnOpenChange?.(true));
    expect(h.dropdownOpen).toBe(true);
    await act(async () => {
      viewAllLink!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(h.dropdownOpen).toBe(false);
  });

  it("bell: shows no count badge and renders Retry when company list is in error or paused state", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    for (const state of [
      { companyListState: "error", isPaused: false },
      { companyListState: "waiting", isPaused: true },
    ]) {
      fetchSpy.mockClear();
      h.retryCompanyList.mockReset();
      h.location = "/dashboard";
      h.companyId = undefined;
      h.companyListState = state.companyListState;
      h.isPaused = state.isPaused;

      await act(async () => {
        root.render(createElement(NotificationBell));
      });
      await flush();

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(container.querySelector('[data-testid="button-notifications"] span')).toBeNull();

      const errorPanel = container.querySelector('[role="alert"]');
      expect(errorPanel).not.toBeNull();
      const retryBtn = errorPanel!.querySelector<HTMLButtonElement>("button");
      expect(retryBtn).not.toBeNull();
      expect(retryBtn!.textContent).toContain(t[locale]["firm.retry"]);
      await act(async () => {
        retryBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(h.retryCompanyList).toHaveBeenCalledTimes(1);
    }
  });
});

describe("notification scope waits for the company list", () => {
  afterEach(() => {
    h.companyListState = "ready";
    h.companyId = undefined;
    h.isPaused = false;
  });

  it("requests nothing while the company list is still loading", async () => {
    const client = makeClient();
    h.client = client;
    h.location = "/notifications";
    h.companyId = undefined;
    h.companyListState = "loading";

    await renderPage(client);

    expect(queryUrls.filter((u) => u.startsWith("/api/notifications"))).toEqual([]);
  });

  it("requests account-level notices only when the person has no company", async () => {
    const client = makeClient();
    h.client = client;
    h.location = "/notifications";
    h.companyId = undefined;
    h.companyListState = "empty";

    await renderPage(client);

    expect(queryUrls.filter((u) => u.startsWith("/api/notifications"))).toEqual([
      "/api/notifications",
    ]);
  });
});
