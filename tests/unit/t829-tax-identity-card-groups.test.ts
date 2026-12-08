// @vitest-environment jsdom
/**
 * T-829: the Settings e-invoicing identity card hides fields the main company form already edits
 * (legal name, street, city) but still PUTs all 13 keys, taking hidden values from the latest
 * identity data so a main-form save is never reverted by a stale, dirty card.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/hooks/useCompanyPermission", () => ({
  useCompanyPermission: () => ({ can: () => true, gate: () => ({}) }),
}));

const GROUPS = ["arabic", "tin", "sellerId", "addressDistrict", "poBox", "emirate"] as const;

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
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/csrf-token")) return json({ csrfToken: "x" });
      if (url.includes("/einvoicing/identity")) {
        if (method === "PUT") {
          puts.push(JSON.parse(String(init?.body)));
          return json(IDENTITY);
        }
        return json(IDENTITY);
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

async function mountCard(groups?: readonly string[], rawCompany?: unknown) {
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
          rawCompany: rawCompany as never,
        })
      )
    );
  });
  await flush();
  return queryClient;
}

const $ = (id: string) => container.querySelector(`#company-tax-id-${id}`);

describe("T-829 company tax identity card groups", () => {
  it("hides legal name, street and city but keeps emirate, district and PO box", async () => {
    await mountCard(GROUPS);
    expect($("legal-name")).toBeNull();
    expect($("street")).toBeNull();
    expect($("city")).toBeNull();
    expect($("emirate")).not.toBeNull();
    expect($("district")).not.toBeNull();
    expect($("po-box")).not.toBeNull();
    // missing field is hidden here: pointer to the company form is shown
    expect(container.querySelector('[data-testid="tax-id-hidden-missing"]')).not.toBeNull();
  });

  it("shows every field without groups (TaxReadyModal path) and no pointer", async () => {
    await mountCard(undefined);
    expect($("legal-name")).not.toBeNull();
    expect($("street")).not.toBeNull();
    expect($("city")).not.toBeNull();
    expect(container.querySelector('[data-testid="tax-id-hidden-missing"]')).toBeNull();
  });

  it("PUTs all 13 keys, hidden ones from fresh identity data while dirty", async () => {
    const raw = {
      legalName: "Pearl Trading FZE",
      addressStreet: "Tower 9",
      addressCity: "Abu Dhabi",
    };
    const queryClient = await mountCard(GROUPS, raw);
    const tin = $("tin") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(tin, "1009999999");
      tin.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // the main company form saves new legal name / address while this card is dirty
    const { taxIdentityKey } = await import("../../client/src/components/einvoice/tax-identity");
    await act(async () => {
      queryClient.setQueryData(taxIdentityKey("c-1"), {
        ...IDENTITY,
        legalName: "Pearl Trading FZE",
        addressStreet: "Tower 9",
        addressCity: "Abu Dhabi",
      });
    });
    await flush();
    await act(async () => {
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(puts).toHaveLength(1);
    const body = puts[0];
    expect(Object.keys(body)).toHaveLength(13);
    expect(body.einvoiceTin).toBe("1009999999");
    expect(body.legalName).toBe("Pearl Trading FZE");
    expect(body.addressStreet).toBe("Tower 9");
    expect(body.addressCity).toBe("Abu Dhabi");
    expect(body.emirate).toBe("dubai");
  });

  it("sends the raw NULL street, not the business-address fallback of the identity view", async () => {
    await mountCard(GROUPS, {
      legalName: "Pearl Trading LLC",
      addressStreet: null,
      addressCity: "Dubai",
    });
    const tin = $("tin") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(tin, "1009999999");
      tin.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(puts).toHaveLength(1);
    expect(Object.keys(puts[0])).toHaveLength(13);
    expect(puts[0].addressStreet).toBeNull();
  });

  it("keeps an emirate saved elsewhere: untouched keys come from fresh data", async () => {
    const queryClient = await mountCard(GROUPS, {
      legalName: "Pearl Trading LLC",
      addressStreet: "Office 1",
      addressCity: "Dubai",
    });
    const tin = $("tin") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(tin, "1009999999");
      tin.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const { taxIdentityKey } = await import("../../client/src/components/einvoice/tax-identity");
    await act(async () => {
      queryClient.setQueryData(taxIdentityKey("c-1"), { ...IDENTITY, emirate: "sharjah" });
    });
    await flush();
    await act(async () => {
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(puts[0].emirate).toBe("sharjah");
    expect(puts[0].einvoiceTin).toBe("1009999999");
  });
});
