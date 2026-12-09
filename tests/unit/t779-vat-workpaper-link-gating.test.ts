// @vitest-environment jsdom
/**
 * T-779: the firm VAT workpaper gates each control on what the firm role can really do on the
 * client's link (firm role capped at the link level, as assertFirmLinkAllowsWrite does), not only
 * on a "view" link. A preparer on a bookkeeping link can edit and post but cannot generate the
 * return (tax.submit); a reviewer on a full link can generate; a view link disables everything.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../client/src/components/ui/tooltip";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";
import { workpaperLinkCan } from "../../client/src/lib/vat-workpaper-access";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WP_ID = "wp-1";
const CLIENT_ID = "client-1";
let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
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
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
  await import("../../client/src/pages/firm/portfolio/VatWorkspace");
}, 120_000);

afterAll(() => queryClient.clear());

describe("workpaperLinkCan", () => {
  it("caps the firm role at the link level", () => {
    expect(workpaperLinkCan("preparer", "bookkeeping", "documents.write")).toBe(true);
    expect(workpaperLinkCan("preparer", "bookkeeping", "tax.submit")).toBe(false);
    expect(workpaperLinkCan("firm_admin", "bookkeeping", "tax.submit")).toBe(false);
    expect(workpaperLinkCan("firm_admin", "full", "tax.submit")).toBe(true);
    expect(workpaperLinkCan("reviewer", "full", "tax.submit")).toBe(true);
    expect(workpaperLinkCan("firm_owner", "view", "documents.write")).toBe(false);
    expect(workpaperLinkCan("viewer", "full", "documents.write")).toBe(false);
  });
  it("allows when the role or the link is unknown (the server still decides)", () => {
    expect(workpaperLinkCan(undefined, "bookkeeping", "tax.submit")).toBe(true);
    expect(workpaperLinkCan("preparer", null, "tax.submit")).toBe(true);
  });
});

function mockFetch(role: string, accessLevel: string) {
  const summary = {
    id: WP_ID,
    companyId: CLIENT_ID,
    companyName: "Client LLC",
    periodStart: "2026-01-01",
    periodEnd: "2026-03-31",
    dueDate: "2026-04-28",
    status: "draft",
    generatedVatReturnId: null,
    totalsSnapshot: {},
    updatedAt: "2026-04-01T00:00:00.000Z",
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      const path = url.pathname;
      const body =
        path === "/api/firm/context"
          ? { membership: { firm: { name: "Firm" }, role, permissions: [] } }
          : path === "/api/firm/vat-workpapers"
            ? { workpapers: [summary] }
            : path === `/api/firm/vat-workpapers/${WP_ID}`
              ? {
                  workpaper: summary,
                  company: { id: CLIENT_ID, name: "Client LLC", trnVatNumber: null },
                  rows: [],
                  attachments: [],
                  totals: {},
                  accessLevel,
                }
              : {};
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    })
  );
}

beforeEach(() => {
  queryClient.clear();
  useI18n.getState().setLocale("en");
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

async function mount(role: string, accessLevel: string) {
  mockFetch(role, accessLevel);
  const { VatWorkspaceView } = await import("../../client/src/pages/firm/portfolio/VatWorkspace");
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          TooltipProvider,
          null,
          createElement(VatWorkspaceView, {
            client: { id: CLIENT_ID, name: "Client LLC" } as any,
            ops: undefined,
            pickedWorkpaperId: null,
            onPickWorkpaper: () => {},
            onBack: () => {},
          })
        )
      )
    );
  });
  const find = () =>
    document.body.querySelector(
      '[data-testid="button-generate-return"]'
    ) as HTMLButtonElement | null;
  const tab = () =>
    Array.from(document.body.querySelectorAll('[role="tab"]')).find(
      (el) => el.getAttribute("data-state") !== undefined && el.textContent === "VAT 201 Review"
    ) as HTMLElement | undefined;
  for (let i = 0; i < 100 && !tab(); i++)
    await act(async () => new Promise((r) => setTimeout(r, 30)));
  await act(async () => {
    const el = tab()!;
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, ctrlKey: false }));
    el.focus();
  });
  // The firm context (role) and the detail (link level) both load before the gating settles.
  for (let i = 0; i < 40; i++) await act(async () => new Promise((r) => setTimeout(r, 30)));
  return find();
}

describe("T-779 firm VAT workpaper control gating", () => {
  it(
    "disables Generate return for a preparer on a bookkeeping link",
    { timeout: 30_000 },
    async () => {
      const button = await mount("preparer", "bookkeeping");
      expect(button).not.toBeNull();
      expect(button!.disabled).toBe(true);
      expect(button!.title).toContain("link level");
    }
  );
  it(
    "disables Generate return for a firm admin on a bookkeeping link",
    { timeout: 30_000 },
    async () => {
      const button = await mount("firm_admin", "bookkeeping");
      expect(button!.disabled).toBe(true);
    }
  );
  it("disables Generate return on a view link", { timeout: 30_000 }, async () => {
    const button = await mount("firm_owner", "view");
    expect(button!.disabled).toBe(true);
  });
  it("enables Generate return for a reviewer on a full link", { timeout: 30_000 }, async () => {
    const button = await mount("reviewer", "full");
    expect(button!.disabled).toBe(false);
    expect(button!.title).toBe("");
  });
});
