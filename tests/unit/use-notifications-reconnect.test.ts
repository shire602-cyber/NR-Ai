// @vitest-environment jsdom
/**
 * T-078: socket.io-client does not reconnect after a server-side disconnect
 * ("io server disconnect"), so useNotifications calls connect() once.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Handler = (...args: unknown[]) => void;
const handlers: Record<string, Handler> = {};
const connect = vi.fn();
const fakeSocket = {
  on: (event: string, fn: Handler) => {
    handlers[event] = fn;
  },
  connect,
  disconnect: vi.fn(),
};

vi.mock("socket.io-client", () => ({ io: () => fakeSocket }));
const currentUser = { data: { id: "u1" } }; // stable identity: the hook effect depends on it
vi.mock("@/hooks/useCurrentUser", () => ({ useCurrentUser: () => currentUser }));
const refreshSession = vi.hoisted(() => vi.fn(async () => true));
vi.mock("@/lib/auth", () => ({ getAuthHeaders: () => ({}), refreshSession }));
vi.mock("@/lib/api", () => ({ API_BASE_URL: "", apiUrl: (p: string) => p }));

import { useNotifications } from "@/hooks/useNotifications";

function Probe() {
  useNotifications();
  return null;
}

let root: Root;
beforeEach(async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: false }))
  );
  connect.mockClear();
  refreshSession.mockReset();
  refreshSession.mockResolvedValue(true);
  root = createRoot(document.createElement("div"));
  await act(async () => {
    root.render(createElement(Probe));
  });
  // let the dynamic socket.io-client import resolve and register handlers
  await vi.waitFor(() => expect(handlers.disconnect).toBeTypeOf("function"));
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

const tick = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(1500);
  });

describe("useNotifications reconnect", () => {
  it("reconnects once after a server disconnect and does not loop", async () => {
    act(() => handlers.disconnect("io server disconnect"));
    await tick();
    expect(connect).toHaveBeenCalledTimes(1);

    // Without a successful connect in between, a second server disconnect is not retried.
    act(() => handlers.disconnect("io server disconnect"));
    await tick();
    expect(connect).toHaveBeenCalledTimes(1);

    act(() => handlers.connect());
    act(() => handlers.disconnect("io server disconnect"));
    await tick();
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("does not reconnect after a client-initiated disconnect", async () => {
    act(() => handlers.disconnect("io client disconnect"));
    await tick();
    expect(connect).not.toHaveBeenCalled();
  });

  it("does not reconnect when the session refresh fails", async () => {
    refreshSession.mockResolvedValue(false);
    act(() => handlers.disconnect("io server disconnect"));
    await tick();
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(connect).not.toHaveBeenCalled();
  });

  it("refreshes the session before it reconnects", async () => {
    act(() => handlers.disconnect("io server disconnect"));
    await tick();
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(1);
  });
});
