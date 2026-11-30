// @vitest-environment jsdom
/**
 * T-118: cookie-session mutations must send X-CSRF-Token. The notification mark-read calls and
 * the receipt AI categorize call used a raw fetch and were refused with 403 (silently ignored).
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("socket.io-client", () => ({
  io: () => ({ on: vi.fn(), connect: vi.fn(), disconnect: vi.fn() }),
}));
const currentUser = { data: { id: "u1" } };
vi.mock("@/hooks/useCurrentUser", () => ({ useCurrentUser: () => currentUser }));
vi.mock("@/lib/auth", () => ({
  getAuthHeaders: () => ({}),
  refreshSession: vi.fn(async () => true),
}));
vi.mock("@/lib/api", () => ({ API_BASE_URL: "", apiUrl: (p: string) => p }));

import { useNotifications } from "@/hooks/useNotifications";
import { categorizeReceiptWithAI } from "@/lib/receipt-categorize";
import { clearCsrfToken } from "@/lib/csrf";

type Call = { url: string; init?: RequestInit };
let calls: Call[];

function headerOf(call: Call | undefined, name: string): string | undefined {
  const h = (call?.init?.headers ?? {}) as Record<string, string>;
  const key = Object.keys(h).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? h[key] : undefined;
}

beforeEach(() => {
  calls = [];
  clearCsrfToken();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.includes("/api/csrf-token")) {
        return { ok: true, status: 200, json: async () => ({ csrfToken: "tok-123" }) };
      }
      return { ok: true, status: 200, json: async () => ({ suggestedAccountName: "Travel" }) };
    })
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("T-118 CSRF on raw fetches", () => {
  it("notifications mark-read and read-all send X-CSRF-Token", async () => {
    let api!: ReturnType<typeof useNotifications>;
    function Probe() {
      api = useNotifications();
      return null;
    }
    const root: Root = createRoot(document.createElement("div"));
    await act(async () => {
      root.render(createElement(Probe));
    });
    await act(async () => {
      await api.markAsRead("n1");
      await api.markAllAsRead();
    });
    const read = calls.find((c) => c.url.endsWith("/api/notifications/n1/read"));
    const all = calls.find((c) => c.url.endsWith("/api/notifications/read-all"));
    const list = calls.find((c) => c.url.endsWith("/api/notifications") && !c.init?.method);
    expect(list).toBeDefined();
    expect(headerOf(list, "x-csrf-token")).toBeUndefined();
    expect(read?.init?.method).toBe("PATCH");
    expect(headerOf(read, "x-csrf-token")).toBe("tok-123");
    expect(headerOf(all, "x-csrf-token")).toBe("tok-123");
    act(() => root.unmount());
  });

  it("receipt AI categorize sends X-CSRF-Token", async () => {
    const name = await categorizeReceiptWithAI({
      companyId: "c1",
      description: "Shop - 10 AED",
      amount: 10,
      currency: "AED",
    });
    expect(name).toBe("Travel");
    const call = calls.find((c) => c.url.endsWith("/api/ai/categorize"));
    expect(headerOf(call, "x-csrf-token")).toBe("tok-123");
  });
});
