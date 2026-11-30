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
  refreshSession.mockClear();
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

  it("does not refresh on a plain server disconnect", async () => {
    act(() => handlers.disconnect("io server disconnect"));
    await tick();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(refreshSession).not.toHaveBeenCalled();
  });

  it("T-082: refreshes once after an auth connect_error, reconnects, and does not loop", async () => {
    act(() => handlers.connect_error(new Error("Invalid token")));
    await tick();
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(1);

    // The reconnect fails again within the same burst: no second refresh, no second connect.
    act(() => handlers.connect_error(new Error("Invalid token")));
    await tick();
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(1);

    // A good connect ends the burst; a later expiry may refresh again.
    act(() => handlers.connect());
    act(() => handlers.connect_error(new Error("Authentication required")));
    await tick();
    expect(refreshSession).toHaveBeenCalledTimes(2);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("T-082: ignores connect_error that is not auth expiry, and does not connect when refresh fails", async () => {
    act(() => handlers.connect_error(new Error("Not allowed by CORS")));
    await tick();
    expect(refreshSession).not.toHaveBeenCalled();

    refreshSession.mockResolvedValueOnce(false);
    act(() => handlers.connect_error(new Error("Invalid token")));
    await tick();
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(connect).not.toHaveBeenCalled();
  });

  it("T-082: a failed refresh does not reconnect and re-arms the flag", async () => {
    refreshSession.mockRejectedValueOnce(new Error("network"));
    act(() => handlers.connect_error(new Error("Invalid token")));
    await tick();
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(connect).not.toHaveBeenCalled();

    // Re-armed: a later genuine expiry may refresh again, once.
    act(() => handlers.connect_error(new Error("Invalid token")));
    await tick();
    expect(refreshSession).toHaveBeenCalledTimes(2);
    expect(connect).toHaveBeenCalledTimes(1);
  });
});
