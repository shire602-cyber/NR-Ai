// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Handler = (...args: unknown[]) => void;

const { ioMock, disconnect, refreshSession, userHolder, getHandlers, resetHandlers } = vi.hoisted(
  () => {
    let currentHandlers: Record<string, Handler> = {};
    const disconnectFn = vi.fn();
    const connectFn = vi.fn();
    const ioFn = vi.fn(() => {
      currentHandlers = {};
      return {
        on: (event: string, fn: Handler) => {
          currentHandlers[event] = fn;
        },
        connect: connectFn,
        disconnect: disconnectFn,
      };
    });
    const refreshFn = vi.fn(async () => true);
    const holder: { data: Record<string, unknown> | undefined } = { data: undefined };
    return {
      ioMock: ioFn,
      disconnect: disconnectFn,
      refreshSession: refreshFn,
      userHolder: holder,
      getHandlers: () => currentHandlers,
      resetHandlers: () => {
        currentHandlers = {};
      },
    };
  }
);

vi.mock("socket.io-client", () => ({ io: ioMock }));
vi.mock("@/hooks/useCurrentUser", () => ({ useCurrentUser: () => userHolder }));
vi.mock("@/lib/auth", () => ({ getAuthHeaders: () => ({}), refreshSession }));
vi.mock("@/lib/api", () => ({ API_BASE_URL: "", apiUrl: (p: string) => p }));

import {
  useNotifications,
  type AppNotification,
  type UseNotificationsReturn,
} from "@/hooks/useNotifications";
import { toast, useToast, useToastState } from "@/hooks/use-toast";

function makeNotification(id: string, userId: string): AppNotification {
  return {
    id,
    userId,
    companyId: "c1",
    type: "info",
    title: `Notification ${id}`,
    message: `Body ${id}`,
    priority: "normal",
    isRead: false,
    isDismissed: false,
    createdAt: "2026-12-10T00:00:00.000Z",
  };
}

function NotificationProbe({
  onState,
}: {
  renderKey?: number;
  onState: (state: UseNotificationsReturn) => void;
}) {
  const state = useNotifications();
  onState(state);
  return null;
}

let root: Root | null = null;

afterEach(() => {
  if (root) {
    const currentRoot = root;
    root = null;
    act(() => {
      currentRoot.unmount();
    });
  }
  vi.unstubAllGlobals();
});

describe("useNotifications identity lifecycle", () => {
  beforeEach(() => {
    userHolder.data = undefined;
    ioMock.mockClear();
    disconnect.mockClear();
    refreshSession.mockClear();
    resetHandlers();
  });

  it("refetching the same user keeps the socket and does not refetch", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ notifications: [], unreadCount: 0 }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    userHolder.data = { id: "u1", companyId: "c1" };
    const latest: { current: UseNotificationsReturn | null } = { current: null };
    const onState = (state: UseNotificationsReturn) => {
      latest.current = state;
    };

    root = createRoot(document.createElement("div"));
    await act(async () => {
      root!.render(createElement(NotificationProbe, { renderKey: 1, onState }));
    });
    await vi.waitFor(() => expect(getHandlers().disconnect).toBeTypeOf("function"));

    userHolder.data = { id: "u1", companyId: "c1" };
    await act(async () => {
      root!.render(createElement(NotificationProbe, { renderKey: 2, onState }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(ioMock).toHaveBeenCalledTimes(1);
    expect(disconnect).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(latest.current).not.toBeNull();
  });

  it("a different user disconnects and clears the previous user's list", async () => {
    const fetchMock = vi.fn(async () => ({ ok: false }));
    vi.stubGlobal("fetch", fetchMock);

    userHolder.data = { id: "u1", companyId: "c1" };
    const latest: { current: UseNotificationsReturn | null } = { current: null };
    const onState = (state: UseNotificationsReturn) => {
      latest.current = state;
    };

    root = createRoot(document.createElement("div"));
    await act(async () => {
      root!.render(createElement(NotificationProbe, { renderKey: 1, onState }));
    });
    await vi.waitFor(() => expect(getHandlers()["notification:new"]).toBeTypeOf("function"));

    act(() => {
      getHandlers()["notification:new"](makeNotification("n1", "u1"));
    });
    expect(latest.current?.notifications).toHaveLength(1);
    expect(latest.current?.unreadCount).toBe(1);

    userHolder.data = { id: "u2", companyId: "c1" };
    await act(async () => {
      root!.render(createElement(NotificationProbe, { renderKey: 2, onState }));
    });
    await vi.waitFor(() => expect(ioMock).toHaveBeenCalledTimes(2));

    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(latest.current?.notifications).toEqual([]);
    expect(latest.current?.unreadCount).toBe(0);
  });

  it("sign-out disconnects and clears", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false }))
    );

    userHolder.data = { id: "u1", companyId: "c1" };
    const latest: { current: UseNotificationsReturn | null } = { current: null };
    const onState = (state: UseNotificationsReturn) => {
      latest.current = state;
    };

    root = createRoot(document.createElement("div"));
    await act(async () => {
      root!.render(createElement(NotificationProbe, { renderKey: 1, onState }));
    });
    await vi.waitFor(() => expect(getHandlers()["notification:new"]).toBeTypeOf("function"));

    act(() => {
      getHandlers()["notification:new"](makeNotification("n1", "u1"));
    });
    expect(latest.current?.notifications).toHaveLength(1);

    userHolder.data = undefined;
    await act(async () => {
      root!.render(createElement(NotificationProbe, { renderKey: 2, onState }));
    });

    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(ioMock).toHaveBeenCalledTimes(1);
    expect(latest.current?.notifications).toEqual([]);
    expect(latest.current?.unreadCount).toBe(0);
  });

  it("a company change reconnects", async () => {
    const fetchMock = vi.fn(async () => ({ ok: false }));
    vi.stubGlobal("fetch", fetchMock);

    userHolder.data = { id: "u1", companyId: "c1" };
    const onState = () => undefined;

    root = createRoot(document.createElement("div"));
    await act(async () => {
      root!.render(createElement(NotificationProbe, { renderKey: 1, onState }));
    });
    await vi.waitFor(() => expect(getHandlers().disconnect).toBeTypeOf("function"));

    userHolder.data = { id: "u1", companyId: "c2" };
    await act(async () => {
      root!.render(createElement(NotificationProbe, { renderKey: 2, onState }));
    });
    await vi.waitFor(() => expect(ioMock).toHaveBeenCalledTimes(2));

    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("a late initial fetch from a previous user does not overwrite state", async () => {
    let resolveFirstFetch!: (value: {
      ok: boolean;
      json: () => Promise<{ notifications: AppNotification[]; unreadCount: number }>;
    }) => void;
    const firstFetchPromise = new Promise<{
      ok: boolean;
      json: () => Promise<{ notifications: AppNotification[]; unreadCount: number }>;
    }>((resolve) => {
      resolveFirstFetch = resolve;
    });

    const fetchMock = vi
      .fn()
      .mockImplementationOnce(() => firstFetchPromise)
      .mockImplementationOnce(async () => ({
        ok: true,
        json: async () => ({ notifications: [], unreadCount: 0 }),
      }));
    vi.stubGlobal("fetch", fetchMock);

    userHolder.data = { id: "u1", companyId: "c1" };
    const latest: { current: UseNotificationsReturn | null } = { current: null };
    const onState = (state: UseNotificationsReturn) => {
      latest.current = state;
    };

    root = createRoot(document.createElement("div"));
    await act(async () => {
      root!.render(createElement(NotificationProbe, { renderKey: 1, onState }));
    });
    await vi.waitFor(() => expect(getHandlers().disconnect).toBeTypeOf("function"));

    userHolder.data = { id: "u2", companyId: "c1" };
    await act(async () => {
      root!.render(createElement(NotificationProbe, { renderKey: 2, onState }));
    });
    await vi.waitFor(() => expect(ioMock).toHaveBeenCalledTimes(2));

    await act(async () => {
      resolveFirstFetch({
        ok: true,
        json: async () => ({ notifications: [makeNotification("stale", "u1")], unreadCount: 1 }),
      });
      await Promise.resolve();
    });

    expect(latest.current?.notifications).toEqual([]);
    expect(latest.current?.unreadCount).toBe(0);
  });
});

describe("useToast and useToastState subscriptions", () => {
  type ToastList = ReturnType<typeof useToastState>["toasts"];

  it("a toast does not re-render a component that only calls useToast()", () => {
    let renders = 0;
    const latestHook: { current?: ReturnType<typeof useToast> } = {};
    function ToastCallerProbe() {
      renders += 1;
      latestHook.current = useToast();
      return null;
    }

    root = createRoot(document.createElement("div"));
    act(() => {
      root!.render(createElement(ToastCallerProbe));
    });
    expect(renders).toBe(1);

    act(() => {
      toast({ title: "first" });
      toast({ title: "second" });
      toast({ title: "third" });
    });

    expect(renders).toBe(1);
    expect(latestHook.current?.toasts[0]?.title).toBe("third");
  });

  it("Toaster-style subscriber renders on toast", () => {
    const latestToasts: { current: ToastList } = { current: [] };
    function ToastStateProbe() {
      latestToasts.current = useToastState().toasts;
      return null;
    }

    root = createRoot(document.createElement("div"));
    act(() => {
      root!.render(createElement(ToastStateProbe));
    });

    act(() => {
      toast({ title: "Saved changes" });
    });

    expect(latestToasts.current.some((item) => item.title === "Saved changes")).toBe(true);
  });

  it("dismiss and the one-toast limit still apply", () => {
    vi.useFakeTimers();
    try {
      const latestToasts: { current: ToastList } = { current: [] };
      const dismissRef: { current?: (toastId?: string) => void } = {};
      function ToastPairProbe() {
        latestToasts.current = useToastState().toasts;
        dismissRef.current = useToast().dismiss;
        return null;
      }

      root = createRoot(document.createElement("div"));
      act(() => {
        root!.render(createElement(ToastPairProbe));
      });

      let second!: ReturnType<typeof toast>;
      act(() => {
        toast({ title: "First toast" });
        second = toast({ title: "Second toast" });
      });

      expect(latestToasts.current).toHaveLength(1);
      expect(latestToasts.current[0]?.title).toBe("Second toast");
      expect(latestToasts.current[0]?.open).toBe(true);

      act(() => {
        dismissRef.current?.(second.id);
      });

      expect(latestToasts.current).toHaveLength(1);
      expect(latestToasts.current[0]?.id).toBe(second.id);
      expect(latestToasts.current[0]?.open).toBe(false);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});
