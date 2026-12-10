// @vitest-environment jsdom
// Behaviour test: renders the components; the Details and link checks read the rendered DOM, not source text.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { InvoiceCheck } from "../../client/src/lib/invoice-checks";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.setConfig({ testTimeout: 10000, hookTimeout: 10000 });

const enInvoices = JSON.parse(
  readFileSync(resolve(process.cwd(), "client/src/locales/en/invoices.json"), "utf8")
) as Record<string, string>;
const arInvoices = JSON.parse(
  readFileSync(resolve(process.cwd(), "client/src/locales/ar/invoices.json"), "utf8")
) as Record<string, string>;

let container: HTMLDivElement;
let root: Root;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeAll(async () => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("/api/csrf-token")) return json({ csrfToken: "x" });
      return json([]);
    })
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  const { useI18n } = await import("../../client/src/lib/i18n");
  useI18n.getState().setLocale("en");
});

async function flush() {
  for (let i = 0; i < 10; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount(el: ReturnType<typeof createElement>) {
  const { queryClient } = await import("../../client/src/lib/queryClient");
  queryClient.clear();
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: queryClient }, el));
  });
  await flush();
}

describe("T-895: plain invoice messages", () => {
  it("puts rule IDs in a tooltip and omits them from visible checks text", async () => {
    const { InvoiceChecksPanel } =
      await import("../../client/src/components/invoices/InvoiceChecksPanel");
    const check: InvoiceCheck = {
      id: "trn-1",
      severity: "error",
      messageKey: "invoices.checks.customerTrnInvalid",
      ruleId: "BR-TEST-1",
      field: "customerTrn",
    };

    await mount(
      createElement(InvoiceChecksPanel, {
        checks: [check],
        onFocusField: () => {},
      })
    );

    const list = container.querySelector('[data-testid="invoice-checks-list"]');
    expect(list).not.toBeNull();
    expect(list!.textContent).toContain(enInvoices["invoices.checks.customerTrnInvalid"]);
    expect(list!.textContent).not.toContain("BR-TEST-1");

    const ruleEl = container.querySelector('[data-testid="invoice-check-rule-trn-1"]');
    expect(ruleEl).not.toBeNull();
    expect(ruleEl!.getAttribute("title")).toContain("BR-TEST-1");
  });

  it("shows plain deposit hint, collapses details, and links to /invoices", async () => {
    const { CustomerDepositsDialog } =
      await import("../../client/src/pages/invoices/CustomerDepositsDialog");

    await mount(
      createElement(CustomerDepositsDialog, {
        companyId: "c-1",
        open: true,
        onOpenChange: () => {},
      })
    );

    const dialog = document.querySelector('[data-testid="dialog-customer-deposits"]');
    expect(dialog).not.toBeNull();

    const plainHint = enInvoices["invoices.deposits.hint"];
    const hintDetails = enInvoices["invoices.deposits.hintDetails"];
    const paragraphs = [...dialog!.querySelectorAll("p")];

    const visibleHint = paragraphs.find((p) => p.textContent?.trim() === plainHint);
    expect(visibleHint).toBeDefined();
    expect(visibleHint!.closest("[hidden]")).toBeNull();

    const collapsedDetails = paragraphs.find((p) => p.textContent?.trim() === hintDetails);
    expect(collapsedDetails).toBeDefined();
    expect(collapsedDetails!.closest("[hidden]")).not.toBeNull();

    const link = dialog!.querySelector('a[href="/invoices"]');
    expect(link).not.toBeNull();
    expect(link!.textContent?.trim()).toBe(enInvoices["invoices.deposits.fixLink"]);
  });

  it("collapses buyer-endpoint technical detail under Details in the checks panel", async () => {
    const { InvoiceChecksPanel } =
      await import("../../client/src/components/invoices/InvoiceChecksPanel");
    const check: InvoiceCheck = {
      id: "buyer-ep",
      severity: "error",
      messageKey: "invoices.einvoiceField.customerEndpoint",
      message: "Buyer has no electronic address",
      detailKey: "invoices.einvoiceIssue.buyerEndpointMissing",
      ruleId: "PINT-EndpointID",
      href: "/contacts",
    };

    await mount(
      createElement(InvoiceChecksPanel, {
        checks: [check],
        onFocusField: () => {},
      })
    );

    const list = container.querySelector('[data-testid="invoice-checks-list"]');
    expect(list).not.toBeNull();
    expect(list!.textContent).not.toContain("PINT-EndpointID");

    const plainDetail = enInvoices["invoices.einvoiceIssue.buyerEndpointMissing"];
    const technicalDetail = enInvoices["invoices.einvoiceIssue.buyerEndpointMissingDetails"];
    const paragraphs = [...list!.querySelectorAll("p")];

    const visibleDetail = paragraphs.find((p) => p.textContent?.trim() === plainDetail);
    expect(visibleDetail).toBeDefined();
    expect(visibleDetail!.closest("[hidden]")).toBeNull();

    const collapsedDetail = paragraphs.find((p) => p.textContent?.trim() === technicalDetail);
    expect(collapsedDetail).toBeDefined();
    expect(collapsedDetail!.closest("[hidden]")).not.toBeNull();
  });

  it("resolves buyer-endpoint Details key in en and ar catalogs", async () => {
    const { einvoiceIssueDetailKey, einvoiceIssueTextKey } =
      await import("../../client/src/lib/einvoice-issues");

    const detailKey = einvoiceIssueDetailKey(
      einvoiceIssueTextKey("EINVOICE_BUYER_ENDPOINT_MISSING")
    );
    expect(detailKey).toBe("invoices.einvoiceIssue.buyerEndpointMissingDetails");
    expect(einvoiceIssueDetailKey(null)).toBeNull();

    const key = detailKey as string;
    expect(typeof enInvoices[key]).toBe("string");
    expect(enInvoices[key].trim().length).toBeGreaterThan(0);
    expect(typeof arInvoices[key]).toBe("string");
    expect(arInvoices[key].trim().length).toBeGreaterThan(0);
  });
});
