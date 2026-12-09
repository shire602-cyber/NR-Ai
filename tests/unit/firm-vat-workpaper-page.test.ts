// @vitest-environment jsdom
/**
 * T-966: the firm VAT workpaper is a page at /firm/clients/:companyId/vat-workpaper (it was a 96vw
 * dialog on the Service plan tab). Direct URL, the opener link, a client the user may not see,
 * server warnings, and the source icon's accessible name in English and Arabic.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { Route, Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../client/src/components/ui/tooltip";
import { loadFirmNamespaces, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CLIENT_ID = "client-1";
const PAGE = `/firm/clients/${CLIENT_ID}/vat-workpaper`;
let container: HTMLDivElement;
let root: Root;
let detailRequests: string[] = [];

const summary = (id: string) => ({
  id,
  companyId: CLIENT_ID,
  companyName: "Client LLC",
  periodStart: "2026-01-01",
  periodEnd: "2026-03-31",
  dueDate: "2026-04-28",
  status: "draft",
  generatedVatReturnId: null,
  totalsSnapshot: {},
  updatedAt: "2026-04-01T00:00:00.000Z",
});
const row = (id: string, sourceMethod: string) => ({
  id,
  rowCategory: "standard_sale",
  vat201Box: "box1bDubaiAmount",
  invoiceNumber: `INV-${id}`,
  documentDate: "2026-01-05",
  counterpartyName: "Buyer",
  counterpartyTrn: null,
  emirate: "dubai",
  taxableAmount: 100,
  vatAmount: 5,
  adjustmentAmount: 0,
  grossAmount: 105,
  status: "approved",
  sourceMethod,
  notes: null,
  auditReason: null,
  journalEntryId: null,
});

function mockFetch(clients: Array<{ id: string; name: string }>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), "http://localhost").pathname;
      const wpId = path.match(/^\/api\/firm\/vat-workpapers\/([^/]+)$/)?.[1];
      if (wpId) detailRequests.push(wpId);
      const body =
        path === "/api/firm/clients"
          ? clients.map((c) => ({ assignedStaff: [], ...c }))
          : path === "/api/firm/bookkeeper-dashboard"
            ? {
                generatedAt: "2026-11-01T00:00:00Z",
                summary: {
                  totalClients: 0,
                  critical: 0,
                  attention: 0,
                  onTrack: 0,
                  vatDue28Days: 0,
                  corporateTaxDue90Days: 0,
                  bookkeepingBlocked: 0,
                },
                vatCohorts: [],
                clients: [],
              }
            : path === "/api/firm/context"
              ? { membership: { firm: { name: "Firm" }, role: "firm_owner", permissions: [] } }
              : path === "/api/firm/vat-workpapers"
                ? { workpapers: [summary("wp-1"), summary("wp-2")] }
                : wpId
                  ? {
                      workpaper: summary(wpId),
                      company: { id: CLIENT_ID, name: "Client LLC", trnVatNumber: null },
                      rows: [row("r1", "ocr"), row("r2", "manual")],
                      attachments: [],
                      totals: {},
                      warnings: [{ code: "IMPORT_RECOVERY_MIRROR_OFF", message: "Mirror is off" }],
                      accessLevel: "full",
                    }
                  : {};
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    })
  );
}

async function mountAt(url: string, locale: "en" | "ar" = "en") {
  await loadFirmNamespaces(locale);
  useI18n.getState().setLocale(locale);
  const { default: VatWorkpaperPage } =
    await import("../../client/src/pages/firm/VatWorkpaperPage");
  const loc = memoryLocation({ path: url, record: true });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          TooltipProvider,
          null,
          createElement(
            Router,
            { hook: loc.hook, searchHook: loc.searchHook },
            createElement(Route, { path: "/firm/clients/:companyId/vat-workpaper" }, () =>
              createElement(VatWorkpaperPage)
            )
          )
        )
      )
    );
  });
  for (let i = 0; i < 40; i++) await act(async () => new Promise((r) => setTimeout(r, 30)));
  return loc;
}

beforeAll(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (Element.prototype as any).scrollIntoView ??= () => {};
  (Element.prototype as any).hasPointerCapture ??= () => false;
  (Element.prototype as any).releasePointerCapture ??= () => {};
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as any;
});
beforeEach(() => {
  queryClient.clear();
  detailRequests = [];
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  queryClient.clear();
  vi.unstubAllGlobals();
});
afterAll(() => queryClient.clear());

const q = (id: string) => document.body.querySelector(`[data-testid="${id}"]`);

describe("T-966 firm VAT workpaper page", () => {
  it("opens from a direct URL and keeps the workpaper named in ?workpaper=", async () => {
    mockFetch([{ id: CLIENT_ID, name: "Client LLC" }]);
    await mountAt(`${PAGE}?workpaper=wp-2`);
    expect(q("vat-workpaper-page")).not.toBeNull();
    expect(document.body.querySelector("h1")?.textContent).toBe("Client LLC");
    expect(detailRequests).toContain("wp-2");
    expect(detailRequests).not.toContain("wp-1");
  }, 60_000);

  it("shows the normal not-found state for a client the user may not see", async () => {
    mockFetch([{ id: "other-client", name: "Other LLC" }]);
    await mountAt(PAGE);
    expect(q("vat-workpaper-not-found")).not.toBeNull();
    expect(q("vat-workpaper-page")).toBeNull();
    expect(detailRequests).toEqual([]);
  }, 60_000);

  it("shows the server warnings and the engine Box 14 comparison", async () => {
    mockFetch([{ id: CLIENT_ID, name: "Client LLC" }]);
    await mountAt(PAGE);
    expect(q("vat-workpaper-warning-IMPORT_RECOVERY_MIRROR_OFF")).not.toBeNull();
    expect(q("vat-workpaper-box14-compare")).not.toBeNull();
  }, 60_000);

  it("names each source icon in English", async () => {
    mockFetch([{ id: CLIENT_ID, name: "Client LLC" }]);
    await mountAt(PAGE);
    expect(q("vat-row-source-ocr")?.getAttribute("aria-label")).toBe("ocr");
    expect(q("vat-row-source-manual")?.getAttribute("aria-label")).toBe("manual");
  }, 60_000);

  it("names each source icon in Arabic", async () => {
    mockFetch([{ id: CLIENT_ID, name: "Client LLC" }]);
    await mountAt(PAGE, "ar");
    expect(q("vat-row-source-ocr")?.getAttribute("aria-label")).toBe("قراءة ضوئية");
    expect(q("vat-row-source-manual")?.getAttribute("aria-label")).toBe("يدوي");
  }, 60_000);

  it("the Service plan opener navigates to the page", async () => {
    mockFetch([{ id: CLIENT_ID, name: "Client LLC" }]);
    await loadFirmNamespaces("en");
    useI18n.getState().setLocale("en");
    const { PracticePlanTab } = await import("../../client/src/pages/firm/PracticePlanTab");
    const { ActiveCompanyProvider } =
      await import("../../client/src/components/ActiveCompanyProvider");
    const loc = memoryLocation({ path: "/firm/command-center?tab=plan", record: true });
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(
            Router,
            { hook: loc.hook, searchHook: loc.searchHook },
            createElement(ActiveCompanyProvider, null, createElement(PracticePlanTab))
          )
        )
      );
    });
    for (let i = 0; i < 30; i++) await act(async () => new Promise((r) => setTimeout(r, 30)));
    const open = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Create for first client")
    );
    expect(open).toBeDefined();
    await act(async () => open!.click());
    expect(loc.history?.at(-1)).toBe(PAGE);
  }, 60_000);
});
