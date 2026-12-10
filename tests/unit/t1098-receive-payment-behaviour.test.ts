// @vitest-environment jsdom
// T-1098: the Receive payment page, rendered, against a stubbed network. One request on a fast
// triple-click; a lost answer keeps the typing, refetches the open invoices, shows the "could not
// confirm" notice (never the "failed" toast) and needs a tick before it sends again; a real error
// shows as before; a write offline is refused, not queued.
import { act, createElement, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";
import { clearUnconfirmedSave } from "../../client/src/lib/submit-guard";
import ReceivePayment from "../../client/src/pages/sales/ReceivePayment";

const toast = vi.hoisted(() => vi.fn());

vi.mock("../../client/src/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("../../client/src/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "c1", company: { id: "c1" }, companies: [] }),
}));
vi.mock("../../client/src/hooks/useCompanyPermission", () => ({
  useCompanyPermission: () => ({ can: () => true, gate: () => ({}) }),
}));
// Radix Select needs pointer geometry jsdom does not have: a plain list of buttons stands in.
vi.mock("../../client/src/components/ui/select", async () => {
  const React = await import("react");
  const Ctx = React.createContext<(v: string) => void>(() => undefined);
  return {
    Select: ({
      onValueChange,
      children,
    }: {
      onValueChange: (v: string) => void;
      children: ReactNode;
    }) => React.createElement(Ctx.Provider, { value: onValueChange }, children),
    SelectTrigger: ({ children, ...p }: { children: ReactNode }) =>
      React.createElement("button", { type: "button", ...p }, children),
    SelectValue: () => null,
    SelectContent: ({ children }: { children: ReactNode }) =>
      React.createElement("div", null, children),
    SelectItem: ({ value, children }: { value: string; children: ReactNode }) => {
      const set = React.useContext(Ctx);
      return React.createElement(
        "button",
        { type: "button", "data-testid": `opt-${value}`, onClick: () => set(value) },
        children
      );
    },
  };
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const openInvoice = (openBalance: number) => ({
  id: "i1",
  number: "INV-1",
  date: "2026-12-01",
  dueDate: "2026-12-30",
  currency: "AED",
  exchangeRate: 1,
  total: 1000,
  openBalance,
});

describe("Receive payment: unconfirmed saves", () => {
  let container: HTMLDivElement;
  let root: Root;
  let posts: number;
  let postKeys: string[];
  let openInvoiceFetches: number;
  let openBalance: number;
  let onPost: () => Response | Promise<Response>;

  const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
  const waitFor = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await settle();
    expect(check()).toBe(true);
  };
  const byId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const type = async (id: string, value: string) => {
    const el = byId(id) as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const click = async (id: string) => {
    await act(async () => {
      byId(id)!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    await settle();
  };
  const fillForm = async () => {
    await click("opt-ct1");
    await waitFor(
      () =>
        byId("button-auto-apply") !== null &&
        !(byId("button-auto-apply") as HTMLButtonElement).disabled === false
    );
    await type("input-receive-amount", "100");
    await click("button-auto-apply");
  };
  const record = () => byId("button-record-receipt") as HTMLButtonElement;
  const notice = () => byId("unconfirmed-save-notice");
  const failedToasts = () => toast.mock.calls.filter(([a]) => a?.variant === "destructive");

  beforeAll(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await loadLocale("en");
    useI18n.getState().setLocale("en");
  });

  beforeEach(() => {
    toast.mockClear();
    posts = 0;
    postKeys = [];
    openInvoiceFetches = 0;
    openBalance = 1000;
    onPost = () => json({ customerCredit: "0" }, 201);
    clearUnconfirmedSave("invoice-payment:receive:c1:ct1");
    // The page invalidates through the app-wide client, so that is the one it is rendered with.
    queryClient.clear();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown, init?: RequestInit) => {
        const u = String(url);
        if (u.includes("/api/csrf-token")) return json({ csrfToken: "t" });
        if (init?.method === "POST" && u.endsWith("/receive-payments")) {
          posts++;
          postKeys.push(new Headers(init.headers).get("Idempotency-Key") ?? "");
          return onPost();
        }
        if (u.includes("/receive-payments/open-invoices")) {
          openInvoiceFetches++;
          return json([openInvoice(openBalance)]);
        }
        if (u.endsWith("/customer-contacts")) return json([{ id: "ct1", name: "Acme" }]);
        if (u.endsWith("/accounts")) {
          return json([{ id: "a1", code: "1020", name: "Bank", type: "asset", subType: "bank" }]);
        }
        return json([]);
      })
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    queryClient.clear();
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const mount = async () => {
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(ReceivePayment))
      );
    });
    await waitFor(() => byId("opt-ct1") !== null);
  };

  const readyToSend = async () => {
    await mount();
    await fillForm();
    await waitFor(() => !record().disabled);
  };

  it("sends one request for a fast triple click", async () => {
    let release!: (r: Response) => void;
    onPost = () => new Promise<Response>((r) => (release = r));
    await readyToSend();
    const button = record();
    await act(async () => {
      for (let i = 0; i < 3; i++) button.click();
    });
    expect(posts).toBe(1);
    await act(async () => release(json({ customerCredit: "0" }, 201)));
  });

  it("a lost answer shows the notice, not 'failed', keeps the typing and refetches", async () => {
    onPost = () => Promise.reject(new TypeError("Failed to fetch"));
    await readyToSend();
    const fetchesBefore = openInvoiceFetches;
    openBalance = 900; // the server did save: the refetched balance is lower
    await click("button-record-receipt");
    await waitFor(() => notice() !== null);

    expect(failedToasts()).toHaveLength(0);
    expect((byId("input-receive-amount") as HTMLInputElement).value).toBe("100");
    expect(openInvoiceFetches).toBeGreaterThan(fetchesBefore);
    expect(record().disabled).toBe(true);

    // Locked: a click on the disabled button sends nothing.
    await click("button-record-receipt");
    expect(posts).toBe(1);

    // A deliberate tick unlocks it, and exactly one more request goes out.
    onPost = () => json({ customerCredit: "0" }, 201);
    await click("checkbox-unconfirmed-save");
    expect(record().disabled).toBe(false);
    await click("button-record-receipt");
    expect(posts).toBe(2);
    expect(failedToasts()).toHaveLength(0);
  });

  it("treats a 502 HTML page like a lost answer", async () => {
    onPost = () =>
      new Response("<!DOCTYPE html><html>Bad Gateway</html>", {
        status: 502,
        headers: { "content-type": "text/html" },
      });
    await readyToSend();
    await click("button-record-receipt");
    await waitFor(() => notice() !== null);
    expect(failedToasts()).toHaveLength(0);
    expect(record().disabled).toBe(true);
  });

  it("shows a real 400 and an app 503 with a code as errors and allows an immediate retry", async () => {
    for (const status of [400, 503]) {
      toast.mockClear();
      posts = 0;
      onPost = () => json({ message: "nope", code: "SOME_CODE" }, status);
      await readyToSend();
      await click("button-record-receipt");
      await waitFor(() => failedToasts().length === 1);
      expect(notice()).toBeNull();
      expect(record().disabled).toBe(false);
      await click("button-record-receipt");
      expect(posts).toBe(2);
      act(() => root.unmount());
      root = createRoot(container);
    }
  });

  // T-1099: one Idempotency-Key per form attempt.
  it("keeps one key through a lost answer and an edit, and starts a new one on a reopened form", async () => {
    onPost = () => Promise.reject(new TypeError("Failed to fetch"));
    await readyToSend();
    await click("button-record-receipt");
    await waitFor(() => notice() !== null);
    // Edit the amount, tick the notice, send again: still the same key.
    await type("input-receive-amount", "80");
    await click("button-auto-apply");
    onPost = () => json({ customerCredit: "0" }, 201);
    await click("checkbox-unconfirmed-save");
    await click("button-record-receipt");
    expect(posts).toBe(2);
    expect(postKeys[0]).toMatch(/^req-/);
    expect(postKeys[1]).toBe(postKeys[0]);

    // The save is confirmed; a reopened form is a new attempt with a new key.
    act(() => root.unmount());
    root = createRoot(container);
    clearUnconfirmedSave("invoice-payment:receive:c1:ct1");
    await readyToSend();
    await click("button-record-receipt");
    expect(posts).toBe(3);
    expect(postKeys[2]).toMatch(/^req-/);
    expect(postKeys[2]).not.toBe(postKeys[0]);
  });

  it("keeps the key after a clear refusal, so a corrected retry is the same attempt", async () => {
    onPost = () => json({ message: "nope", code: "SOME_CODE" }, 400);
    await readyToSend();
    await click("button-record-receipt");
    await waitFor(() => failedToasts().length === 1);
    onPost = () => json({ customerCredit: "0" }, 201);
    await click("button-record-receipt");
    expect(posts).toBe(2);
    expect(postKeys[1]).toBe(postKeys[0]);
  });

  it("a replayed answer says it was already saved, not that it was recorded", async () => {
    onPost = () =>
      new Response(JSON.stringify({ customerCredit: "0" }), {
        status: 201,
        headers: { "content-type": "application/json", "Idempotent-Replayed": "true" },
      });
    await readyToSend();
    await click("button-record-receipt");
    await waitFor(() => toast.mock.calls.length > 0);
    const titles = toast.mock.calls.map(([a]) => a?.title);
    expect(titles).toContain("This was already saved earlier; nothing new was recorded.");
    expect(titles).not.toContain("Payment recorded");
    expect(failedToasts()).toHaveLength(0);
  });

  it("a refused key offers 'Start a new one', which clears the form and starts a new key", async () => {
    onPost = () =>
      json(
        {
          message: "An earlier save from this form already went through.",
          code: "REQUEST_KEY_REUSED",
        },
        409
      );
    await readyToSend();
    await click("button-record-receipt");
    await waitFor(() => byId("request-key-refused-notice") !== null);
    expect(failedToasts()).toHaveLength(0);
    const firstKey = postKeys[0];
    await click("button-start-new");
    expect(byId("request-key-refused-notice")).toBeNull();
    await waitFor(() => byId("opt-ct1") !== null);
    expect((byId("input-receive-amount") as HTMLInputElement).value).toBe("");
    onPost = () => json({ customerCredit: "0" }, 201);
    await fillForm();
    await waitFor(() => !record().disabled);
    await click("button-record-receipt");
    expect(postKeys[1]).toMatch(/^req-/);
    expect(postKeys[1]).not.toBe(firstKey);
  });

  it("refuses a write while offline instead of queueing it for later", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await readyToSend();
    await click("button-record-receipt");
    await waitFor(() => failedToasts().length === 1);
    expect(posts).toBe(0);
    expect(notice()).toBeNull();
    // Back online: nothing was queued, so nothing is sent by itself.
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    await settle();
    expect(posts).toBe(0);
  });
});
