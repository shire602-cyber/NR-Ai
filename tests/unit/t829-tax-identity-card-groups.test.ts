// @vitest-environment jsdom
/**
 * T-829: the Settings e-invoicing identity card hides fields the main company form already edits
 * (legal name, street, city). PUT is a partial update, so the card sends only the keys the user
 * touched in it: hidden keys and untouched visible keys are never in the body.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/hooks/useCompanyPermission", () => ({
  useCompanyPermission: () => ({ can: () => true, gate: () => ({}) }),
}));

// Mirrors COMPANY_SETTINGS_TAX_IDENTITY_GROUPS in client/src/pages/CompanySettings.tsx (a
// non-exported constant of a component module): keep in sync. Emirate is edited in the main form.
const GROUPS = ["arabic", "tin", "sellerId", "addressDistrict", "poBox"] as const;

const IDENTITY = {
  legalName: "Pearl Trading LLC",
  legalNameAr: null,
  displayName: "Pearl Trading",
  einvoiceTin: "1001234567",
  effectiveTin: "1001234567",
  tinSuggestion: null,
  tinSource: "stored",
  sellerIdType: null,
  sellerIdNumber: null,
  sellerIdCountry: null,
  tradeLicenceAuthority: null,
  sellerLegalId: null,
  addressStreet: "Office 1",
  addressDistrict: null,
  addressCity: "Dubai",
  addressPoBox: null,
  addressAr: null,
  emirate: "dubai",
  missing: ["legalName"],
};

let container: HTMLDivElement;
let root: Root;
let identityView: Record<string, unknown> = IDENTITY;
let puts: Array<Record<string, unknown>> = [];

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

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
  puts = [];
  identityView = IDENTITY;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/csrf-token")) return json({ csrfToken: "x" });
      if (url.includes("/einvoicing/identity")) {
        if (method === "PUT") {
          puts.push(JSON.parse(String(init?.body)));
          return json(identityView);
        }
        return json(identityView);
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
  container.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

async function flush() {
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mountCard(groups?: readonly string[]) {
  const { queryClient } = await import("../../client/src/lib/queryClient");
  queryClient.clear();
  const { CompanyTaxIdentityCard } =
    await import("../../client/src/components/einvoice/CompanyTaxIdentityCard");
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(CompanyTaxIdentityCard, {
          companyId: "c-1",
          groups: groups as never,
        })
      )
    );
  });
  await flush();
  return queryClient;
}

const $ = (id: string) => container.querySelector(`#company-tax-id-${id}`);

describe("T-829 company tax identity card groups", () => {
  it("hides legal name, street and city but keeps district and PO box", async () => {
    await mountCard(GROUPS);
    expect($("legal-name")).toBeNull();
    expect($("street")).toBeNull();
    expect($("city")).toBeNull();
    expect($("emirate")).toBeNull();
    expect($("district")).not.toBeNull();
    expect($("po-box")).not.toBeNull();
    // missing field is hidden here: pointer to the company form is shown
    expect(container.querySelector('[data-testid="tax-id-hidden-missing"]')).not.toBeNull();
  });

  it("shows every field without groups (no groups) and no pointer", async () => {
    await mountCard(undefined);
    expect($("legal-name")).not.toBeNull();
    expect($("street")).not.toBeNull();
    expect($("city")).not.toBeNull();
    expect(container.querySelector('[data-testid="tax-id-hidden-missing"]')).toBeNull();
  });

  async function type(id: string, value: string) {
    const el = $(id) as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  async function submit() {
    await act(async () => {
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
  }

  it("keeps Save disabled until a field is touched", async () => {
    await mountCard(GROUPS);
    const btn = container.querySelector(
      '[data-testid="button-save-tax-identity"]'
    ) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    await submit();
    expect(puts).toHaveLength(0);
  });

  it("PUTs only the typed TIN: no hidden keys, no untouched visible keys", async () => {
    await mountCard(GROUPS);
    await type("tin", "1009999999");
    await submit();
    expect(puts).toHaveLength(1);
    expect(puts[0]).toEqual({ einvoiceTin: "1009999999" });
    for (const k of ["legalName", "addressStreet", "addressCity", "emirate"])
      expect(puts[0]).not.toHaveProperty(k);
  });

  it("without groups (no groups) sends only the keys touched there", async () => {
    await mountCard(undefined);
    await type("legal-name", "Pearl Trading FZE");
    await submit();
    expect(puts).toHaveLength(1);
    expect(puts[0]).toEqual({ legalName: "Pearl Trading FZE" });
  });

  it("sends all four seller-ID keys when only the prefilled number is edited", async () => {
    identityView = {
      ...IDENTITY,
      sellerIdType: null,
      sellerIdNumber: null,
      sellerLegalId: { type: "TL", number: "OLD" },
    };
    await mountCard(GROUPS);
    await type("seller-id-number", "NEW-123");
    await submit();
    expect(puts).toHaveLength(1);
    expect(puts[0]).toEqual({
      sellerIdType: "TL",
      sellerIdNumber: "NEW-123",
      sellerIdCountry: null,
      tradeLicenceAuthority: null,
    });
  });
});
