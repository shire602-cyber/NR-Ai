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
  navigate: vi.fn(),
  companyId: undefined as string | undefined,
  companyListState: "ready" as string,
  currentUser: { data: { id: "u1", companyId: "alpha-id" } },
  socketHandlers: {} as Record<string, SocketHandler>,
  socketDisconnect: vi.fn(),
}));

vi.mock("wouter", () => ({
  Link: ({
    href,
    children,
    onClick,
    className,
  }: {
    href: string;
    children: ReactNode;
    onClick?: () => void;
    className?: string;
  }) => createElement("a", { href, onClick, className }, children),
  useLocation: () => [h.location, h.navigate] as const,
}));

vi.mock("@/components/ActiveCompanyProvider", () => ({
  useActiveCompany: () => ({ companyId: h.companyId, companyListState: h.companyListState }),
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
  io: () => ({
    on: (event: string, fn: SocketHandler) => {
      h.socketHandlers[event] = fn;
    },
    connect: vi.fn(),
    disconnect: h.socketDisconnect,
  }),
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
  DropdownMenu: ({ children }: { children: ReactNode }) => children,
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

const listPayload = (rows: Array<typeof alphaRow | typeof echoRow | typeof accountRow>) => ({
  notifications: rows,
  unreadCount: rows.filter((r) => !r.isRead).length,
});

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
  h.companyId = ALPHA_ID;
  h.apiRequest.mockReset();
  h.apiRequest.mockResolvedValue({});
  h.toast.mockReset();
  h.navigate.mockReset();
  h.socketDisconnect.mockReset();
  h.socketHandlers = {};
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

  it("loads pageLabels.notificationCompany in firm namespaces for both English and Arabic", async () => {
    expect(namespacesForPath("/firm/staff")).toContain("pageLabels");
    await Promise.all([loadFirmNamespaces("en"), loadFirmNamespaces("ar")]);
    expect(t.en["pageLabels.notificationCompany"]).toContain("{name}");
    expect(t.ar["pageLabels.notificationCompany"]).toContain("{name}");
    expect(t.ar["pageLabels.notificationCompany"]).not.toBe("pageLabels.notificationCompany");
    expect(t.ar["pageLabels.notificationCompany"]).not.toBe(t.en["pageLabels.notificationCompany"]);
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
    h.companyId = ALPHA_ID;

    await renderPage(client);

    expect(queryUrls).toContain(`/api/notifications?companyId=${ALPHA_ID}`);
    expect(queryUrls).not.toContain("/api/notifications");
    expect(container.querySelector('[data-testid="card-notification-n-alpha"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="card-notification-n-account"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="card-notification-n-echo"]')).toBeNull();
    expect(container.querySelector('[data-testid="notification-company-n-alpha"]')).toBeNull();
  });

  it("fetches the new company scope and updates the list when switching active company", async () => {
    const client = makeClient();
    h.client = client;
    h.location = "/notifications";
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

  it("POSTs mark-all-read with the active companyId", async () => {
    const client = makeClient();
    h.client = client;
    h.location = "/notifications";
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
  });

  it("uses unscoped request and displays localized company labels on firm routes", async () => {
    const client = makeClient();
    h.client = client;
    h.location = "/firm/clients";
    h.companyId = ALPHA_ID;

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
});

describe.each(["en", "ar"] as const)("NotificationBell company scope (%s)", (locale) => {
  beforeEach(() => {
    act(() => useI18n.getState().setLocale(locale));
  });

  it("uses the scoped count on an app route and ignores socket pushes for another company", async () => {
    const fetchedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        fetchedUrls.push(String(url));
        return {
          ok: true,
          status: 200,
          json: async () => listPayload([alphaRow, accountRow]),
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

    expect(fetchedUrls).toContain(`/api/notifications?companyId=${ALPHA_ID}`);
    const badge = () => container.querySelector('[data-testid="button-notifications"] span');
    expect(badge()?.textContent).toBe("2");
    expect(container.querySelector('[data-testid="notification-company-n-alpha"]')).toBeNull();

    // Socket push for another company is ignored on ALPHA scope.
    await act(async () => {
      h.socketHandlers["notification:new"]({
        ...echoRow,
        id: "n-echo-live",
        title: "Echo live push",
      });
    });
    expect(badge()?.textContent).toBe("2");
    expect(container.textContent).not.toContain("Echo live push");

    // Socket push for the active company updates the count and list.
    await act(async () => {
      h.socketHandlers["notification:new"]({
        ...alphaRow,
        id: "n-alpha-live",
        title: "Alpha live push",
      });
    });
    expect(badge()?.textContent).toBe("3");
    expect(container.textContent).toContain("Alpha live push");
  });

  it("bell: uses unscoped fetch and displays localized company labels on firm routes", async () => {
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
  });
});

describe("notification scope waits for the company list", () => {
  afterEach(() => {
    h.companyListState = "ready";
    h.companyId = undefined;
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
