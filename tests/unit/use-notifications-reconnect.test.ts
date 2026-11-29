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
vi.mock("@/lib/auth", () => ({ getAuthHeaders: () => ({}) }));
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

describe("useNotifications reconnect", () => {
  it("reconnects once after a server disconnect and does not loop", () => {
    act(() => handlers.disconnect("io server disconnect"));
    act(() => void vi.advanceTimersByTime(1500));
    expect(connect).toHaveBeenCalledTimes(1);

    // Without a successful connect in between, a second server disconnect is not retried.
    act(() => handlers.disconnect("io server disconnect"));
    act(() => void vi.advanceTimersByTime(1500));
    expect(connect).toHaveBeenCalledTimes(1);

    act(() => handlers.connect());
    act(() => handlers.disconnect("io server disconnect"));
    act(() => void vi.advanceTimersByTime(1500));
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("does not reconnect after a client-initiated disconnect", () => {
    act(() => handlers.disconnect("io client disconnect"));
    act(() => void vi.advanceTimersByTime(1500));
    expect(connect).not.toHaveBeenCalled();
  });
});
