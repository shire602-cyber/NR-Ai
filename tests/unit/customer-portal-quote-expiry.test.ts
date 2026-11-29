// @vitest-environment jsdom
/**
 * Customer portal quote list: a sent quote whose Dubai expiry day is before Dubai today shows
 * "Expired" and no answer buttons; one expiring today (or with no expiry) can still be answered.
 * Renders the real page with the portal API stubbed and only Date faked.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Route, Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const info = {
  customerName: "Acme",
  customerNameAr: null,
  contactPerson: null,
  companyId: "c1",
  companyName: "Al Noor Trading",
  companyLogo: null,
  preferredLanguage: null,
  companyLocale: "en",
  onlinePayment: { available: false, status: "off" },
};

const quote = (id: string, expiryDate: string | null) => ({
  id,
  number: id,
  date: "2026-03-01",
  expiryDate,
  currency: "AED",
  total: 525,
  status: "sent",
});

function stubApi() {
  const quotes = [
    quote("QT-EXPIRED", "2026-03-31"),
    quote("QT-TODAY", "2026-04-01"),
    quote("QT-NONE", null),
  ];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const u = String(url);
      const body = u.endsWith("/overview")
        ? { info, invoices: [] }
        : u.endsWith("/info")
          ? info
          : u.endsWith("/quotes")
            ? quotes
            : u.endsWith("/statement")
              ? { asOf: "2026-01-01", sections: [] }
              : [];
      return new Response(JSON.stringify(body), { status: 200 });
    })
  );
}

async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => await new Promise((r) => setTimeout(r, 20)));
}

beforeAll(async () => {
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(async () => {
  localStorage.clear();
  const { useI18n } = await import("../../client/src/lib/i18n");
  act(() => useI18n.getState().setLocale("en"));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("customer portal quotes: expiry on the Dubai day", () => {
  it("shows Expired (no answer buttons) only for a quote whose expiry day has passed", async () => {
    stubApi();
    // 10:00 in Dubai on 1 April 2026. Only Date is faked so timers and promises keep running.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-04-01T06:00:00.000Z") });
    const { default: CustomerPortal } = await import("../../client/src/pages/CustomerPortal");
    const { hook } = memoryLocation({ path: "/portal/tok123" });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(
            Router,
            { hook },
            createElement(Route, { path: "/portal/:token", component: CustomerPortal })
          )
        )
      );
    });
    await settle();

    const tab = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((e) =>
      /quotation/i.test(e.textContent ?? "")
    );
    expect(tab).toBeDefined();
    await act(async () => {
      tab!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
    await settle();

    const rows = [...container.querySelectorAll("li")];
    const row = (n: string) => rows.find((r) => r.textContent?.includes(n))!;
    expect(row("QT-EXPIRED").textContent).toMatch(/Expired/);
    expect(row("QT-EXPIRED").querySelector("button")).toBeNull();
    for (const n of ["QT-TODAY", "QT-NONE"]) {
      expect(row(n).textContent).not.toMatch(/Expired/);
      expect(row(n).querySelectorAll("button").length).toBe(2);
    }
  });
});
