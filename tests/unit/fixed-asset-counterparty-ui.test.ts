// @vitest-environment jsdom
/**
 * T-2013: supplier and buyer TRN inputs of the fixed-asset flows. Rendered for real (jsdom): the
 * vendor pick, the credit-disposal hide and the request body helpers the page sends.
 */
import { createElement, act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SupplierPicker } from "../../client/src/components/bills/SupplierPicker";
import {
  BuyerTrnField,
  SupplierSection,
} from "../../client/src/components/fixed-assets/CounterpartyFields";
import {
  EMPTY_SUPPLIER,
  buyerTrnPayload,
  counterpartyTrnError,
  supplierIsValid,
  supplierPayload,
  type SupplierState,
} from "../../client/src/lib/fixed-asset-counterparty";
import { suppliersQueryKey } from "../../client/src/lib/purchase-pickers";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const VENDOR = { id: "v-1", name: "Gulf Machinery LLC", trn: "100123456789003", isActive: true };
let latest: SupplierState = EMPTY_SUPPLIER;

function Harness() {
  const [v, setV] = useState<SupplierState>(EMPTY_SUPPLIER);
  latest = v;
  return createElement(SupplierSection, { companyId: "c-1", value: v, onChange: setV });
}

describe("fixed-asset counterparty inputs", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeAll(async () => {
    const { loadLocale } = await import("../../client/src/lib/i18n");
    await loadLocale("en");
  });
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    latest = EMPTY_SUPPLIER;
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const input = (id: string) => document.querySelector<HTMLInputElement>(`[data-testid="${id}"]`)!;
  const type = async (el: HTMLInputElement, value: string) => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      set.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  it("fills name and TRN (read-only) from a picked vendor, and typing a new name unlinks it", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    qc.setQueryData(suppliersQueryKey("c-1"), [VENDOR]);
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness)));
    });
    await act(async () => {
      input("fa-supplier-name").focus();
      input("fa-supplier-name").dispatchEvent(new FocusEvent("focus", { bubbles: true }));
    });
    const option = [...document.querySelectorAll('[role="option"]')].find((o) =>
      o.textContent?.includes("Gulf Machinery")
    )!;
    expect(option).toBeTruthy();
    await act(async () => {
      (option as HTMLElement).click();
    });
    expect(input("fa-supplier-name").value).toBe("Gulf Machinery LLC");
    expect(input("fa-supplier-trn").value).toBe("100123456789003");
    expect(input("fa-supplier-trn").readOnly).toBe(true);
    expect(latest.vendorId).toBe("v-1");
    expect(supplierPayload(latest)).toEqual({ vendorId: "v-1" });

    await type(input("fa-supplier-name"), "Gulf Machinery Trading");
    expect(latest.vendorId).toBeNull();
    expect(input("fa-supplier-trn").value).toBe("");
    expect(input("fa-supplier-trn").readOnly).toBe(false);
    expect(supplierPayload(latest)).toEqual({ supplierName: "Gulf Machinery Trading" });
  });

  it("flags a malformed typed supplier TRN and blocks submit", async () => {
    const qc = new QueryClient();
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness)));
    });
    await type(input("fa-supplier-trn"), "12345");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("15 digits");
    expect(supplierIsValid(latest)).toBe(false);
    await type(input("fa-supplier-trn"), "100 1234 5678 9003");
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(supplierIsValid(latest)).toBe(true);
  });

  it("shows the buyer TRN for a cash disposal and hides it for a credit one", async () => {
    const render = (onCredit: boolean) =>
      act(async () => {
        root.render(createElement(BuyerTrnField, { onCredit, value: "", onChange: () => {} }));
      });
    await render(false);
    expect(input("input-dispose-buyer-trn")).toBeTruthy();
    await render(true);
    expect(document.querySelector('[data-testid="input-dispose-buyer-trn"]')).toBeNull();
  });

  it("does not submit the parent form when the nested New supplier dialog is submitted", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ id: "v-9", name: "New Co" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
      )
    );
    const parentSubmit = vi.fn((e: Event) => e.preventDefault());
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    qc.setQueryData(suppliersQueryKey("c-1"), [VENDOR]);
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(
            "form",
            { onSubmit: parentSubmit as never, "data-testid": "parent-form" },
            createElement(SupplierPicker, {
              companyId: "c-1",
              vendorId: null,
              vendorName: "",
              onPick: () => {},
              onFreeText: () => {},
            })
          )
        )
      );
    });
    await act(async () => {
      input("supplier-picker").focus();
      input("supplier-picker").dispatchEvent(new FocusEvent("focus", { bubbles: true }));
    });
    await act(async () => {
      document.querySelector<HTMLElement>('[data-testid="supplier-picker-new"]')!.click();
    });
    const nested = document.querySelector<HTMLFormElement>("#new-supplier-form")!;
    expect(nested).toBeTruthy();
    await type(document.querySelector<HTMLInputElement>("#new-supplier-name")!, "New Co");
    await act(async () => {
      nested.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(parentSubmit).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("builds the request fields", () => {
    expect(buyerTrnPayload(false, " 100123456789003 ")).toEqual({ buyerTrn: "100123456789003" });
    expect(buyerTrnPayload(true, "100123456789003")).toEqual({});
    expect(buyerTrnPayload(false, "")).toEqual({});
    expect(
      supplierPayload({
        vendorId: null,
        name: " Acme ",
        trn: "100123456789003",
        trnFromVendor: false,
      })
    ).toEqual({ supplierName: "Acme", supplierTrn: "100123456789003" });
    // A vendor without a TRN: the typed TRN rides along with the vendor id.
    expect(
      supplierPayload({
        vendorId: "v-2",
        name: "No TRN Co",
        trn: "100123456789003",
        trnFromVendor: false,
      })
    ).toEqual({ vendorId: "v-2", supplierTrn: "100123456789003" });
    expect(supplierPayload(EMPTY_SUPPLIER)).toEqual({});
    expect(counterpartyTrnError("")).toBeNull();
    expect(counterpartyTrnError("200123456789003")).toBe("forms.errors.uaeTrnPrefix100");
  });
});
