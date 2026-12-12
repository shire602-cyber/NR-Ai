// @vitest-environment jsdom
/**
 * T-202d: the free-trade-zone / disclosed-agent form on the e-invoice panel (en and ar).
 * Renders the real component against a stubbed fetch and checks the switches and inputs, the
 * exact PUT body, the friendly 409, the documents.write gate, the read-only state past
 * generated, and that the customer's free_zone flag is only a hint.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let allowWrite = true;
vi.mock("@/hooks/useCompanyPermission", () => ({
  useCompanyPermission: () => ({
    can: () => allowWrite,
    known: true,
    gate: () =>
      allowWrite ? {} : { disabled: true, title: "no", "data-permission-denied": "true" },
  }),
}));

let container: HTMLDivElement;
let root: Root;
let calls: Array<{ method: string; url: string; body: unknown }> = [];
let putStatus = 200;
let contacts: unknown[] = [];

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
  calls = [];
  putStatus = 200;
  allowWrite = true;
  contacts = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      if (url.includes("/api/csrf-token")) return json({ csrfToken: "x" });
      if (method === "PUT" && url.includes("/einvoice/transaction")) {
        return putStatus === 200
          ? json({ transaction: body })
          : json({ code: "EINVOICE_TRANSACTION_CHANGE_UNAVAILABLE", message: "x" }, putStatus);
      }
      if (url.includes("customer-contacts")) return json(contacts);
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
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

const baseView = {
  status: "generated",
  contactId: "k-1",
  transaction: null,
  transactionEditable: true,
  issues: [],
} as Record<string, unknown>;

async function mount(view: Record<string, unknown> = baseView, locale: "en" | "ar" = "en") {
  const { queryClient } = await import("../../client/src/lib/queryClient");
  const { useI18n } = await import("../../client/src/lib/i18n");
  const { EInvoiceTransactionForm } =
    await import("../../client/src/components/einvoice/EInvoiceTransactionForm");
  queryClient.clear();
  await act(async () => useI18n.getState().setLocale(locale));
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(EInvoiceTransactionForm, {
          invoiceId: "inv-1",
          companyId: "c-1",
          view: view as never,
          onSaved: () => {},
        })
      )
    );
  });
  await flush();
}

const q = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

async function toggle(id: string) {
  await act(async () => q(id)!.click());
}

async function type(id: string, value: string) {
  const input = q(id) as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submit() {
  await act(async () => {
    (q("einvoice-transaction-form") as HTMLFormElement).requestSubmit();
  });
  await flush();
}

const puts = () => calls.filter((c) => c.method === "PUT");

describe.each(["en", "ar"] as const)("EInvoiceTransactionForm (%s)", (locale) => {
  it("renders the switches and reveals each identifier input with its flag", async () => {
    await mount(baseView, locale);
    expect(q("einvoice-ftz-switch")).not.toBeNull();
    expect(q("einvoice-agent-switch")).not.toBeNull();
    expect(q("einvoice-beneficiary-input")).toBeNull();
    expect(q("einvoice-principal-input")).toBeNull();
    await toggle("einvoice-ftz-switch");
    await toggle("einvoice-agent-switch");
    expect(q("einvoice-beneficiary-input")).not.toBeNull();
    expect(q("einvoice-principal-input")).not.toBeNull();
    if (locale === "en") {
      expect(container.textContent).toContain("15-digit TRN");
      expect(container.textContent).toContain("different from your own TRN");
    } else {
      expect(container.textContent).not.toMatch(/[A-Za-z]{3}/);
    }
  });

  it("saves only true flags with their ids", async () => {
    await mount(baseView, locale);
    await toggle("einvoice-ftz-switch");
    await type("einvoice-beneficiary-input", " BEN-1 ");
    await toggle("einvoice-agent-switch");
    await type("einvoice-principal-input", "100123456700003");
    await submit();
    expect(puts()).toHaveLength(1);
    expect(puts()[0].url).toContain("/api/invoices/inv-1/einvoice/transaction");
    expect(puts()[0].body).toEqual({
      freeTradeZone: true,
      beneficiaryId: "BEN-1",
      disclosedAgent: true,
      principalId: "100123456700003",
    });
  });

  it("prefills from the saved value and clears with an empty body", async () => {
    await mount({ ...baseView, transaction: { disclosedAgent: true, principalId: "1" } }, locale);
    expect((q("einvoice-principal-input") as HTMLInputElement).value).toBe("1");
    await toggle("einvoice-agent-switch");
    await submit();
    expect(puts()[0].body).toEqual({});
  });

  it("shows the friendly message on a 409", async () => {
    putStatus = 409;
    await mount(baseView, locale);
    await toggle("einvoice-ftz-switch");
    await submit();
    const catalog = (await import(`../../client/src/locales/${locale}/einvoicing.json`))
      .default as Record<string, string>;
    // The error renders after the mutation settles; on a slow CI runner that can take longer than
    // submit()'s fixed flush, so wait for it instead of checking once.
    await vi.waitFor(
      () => {
        expect(q("einvoice-transaction-error")?.textContent).toBe(
          catalog["einvoicing.transactionChangeUnavailable"]
        );
      },
      { timeout: 5_000 }
    );
  });

  it("shows preflight issue messages inline", async () => {
    await mount(
      {
        ...baseView,
        transaction: { disclosedAgent: true },
        issues: [
          { field: "x", message: "raw", code: "EINVOICE_PRINCIPAL_REQUIRED" },
          { field: "y", message: "other", code: "EINVOICE_SUPPLIER_NAME_REQUIRED" },
        ],
      },
      locale
    );
    const items = document.querySelectorAll('[data-testid="einvoice-transaction-issue"]');
    expect(items).toHaveLength(1);
    expect(items[0].textContent).not.toBe("raw");
    if (locale === "en") expect(items[0].textContent).toContain("needs the principal ID");
  });

  it("is disabled without documents.write", async () => {
    allowWrite = false;
    await mount(baseView, locale);
    expect((q("einvoice-ftz-switch") as HTMLButtonElement).disabled).toBe(true);
    expect((q("einvoice-agent-switch") as HTMLButtonElement).disabled).toBe(true);
    expect((container.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(
      true
    );
    await submit();
    expect(puts()).toHaveLength(0);
  });

  it("is hidden past generated unless a flag is saved, then read-only", async () => {
    await mount({ ...baseView, transactionEditable: false }, locale);
    expect(q("einvoice-transaction-form")).toBeNull();
    await mount(
      { ...baseView, transactionEditable: false, transaction: { freeTradeZone: true } },
      locale
    );
    expect(q("einvoice-transaction-form")).not.toBeNull();
    expect((q("einvoice-ftz-switch") as HTMLButtonElement).disabled).toBe(true);
    expect(container.querySelector('button[type="submit"]')).toBeNull();
  });

  it("shows the customer free_zone only as a hint and leaves the flag off", async () => {
    contacts = [{ id: "k-1", name: "Zone Co", freeZone: true }];
    await mount(baseView, locale);
    expect(q("einvoice-ftz-hint")).not.toBeNull();
    expect(q("einvoice-ftz-switch")!.getAttribute("aria-checked")).toBe("false");
    expect(q("einvoice-beneficiary-input")).toBeNull();
    await submit();
    expect(puts()[0].body).toEqual({});
  });
});
