// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";
import {
  PortalAccessSheet,
  type PortalSheetContact,
} from "../../client/src/components/portal/PortalAccessSheet";
import CustomerContacts from "../../client/src/pages/CustomerContacts";
import { click } from "./helpers/form-harness";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({
    companyId: "c-1",
    company: { id: "c-1", name: "Gulf Horizon Logistics LLC" },
    isLoading: false,
    isPaused: false,
    error: null,
  }),
}));

const CONTACT = {
  id: "k-1",
  name: "Noor Traders",
  email: "sales@noor.ae",
  isCustomer: true,
};

const SHEET_CONTACT: PortalSheetContact = {
  id: "k-1",
  name: "Noor Traders",
  email: "sales@noor.ae",
};

let container: HTMLDivElement;
let root: Root;
let calls: Array<{ url: string; method: string; body: string | null }>;

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);

const settle = async () => {
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
};

async function mount(node: ReactElement, locale: "en" | "ar" = "en") {
  await act(async () => {
    useI18n.getState().setLocale(locale);
  });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: queryClient }, node));
  });
  await settle();
}

beforeAll(async () => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  (Element.prototype as unknown as { scrollIntoView?: () => void }).scrollIntoView ??= () => {};
  (Element.prototype as unknown as { hasPointerCapture?: () => boolean }).hasPointerCapture ??=
    () => false;
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(() => {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ url, method, body: typeof init?.body === "string" ? init.body : null });
      const payload = url.endsWith("/api/csrf-token")
        ? { csrfToken: "test-csrf" }
        : method === "POST" && url.endsWith("/api/portal/generate-access")
          ? { portalUrl: "/portal/tok-1", expiresAt: "2027-01-01T00:00:00Z" }
          : url.endsWith("/customer-contacts")
            ? [CONTACT]
            : url.endsWith("/portal-access/summary")
              ? {}
              : url.endsWith("/portal-access")
                ? {
                    contact: { id: CONTACT.id, email: CONTACT.email },
                    people: [],
                    invitations: [],
                  }
                : url.endsWith("/email-outbox/status")
                  ? { configured: true }
                  : url.endsWith("/access")
                    ? { links: [] }
                    : [];
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    })
  );
  queryClient.clear();
  queryClient.setDefaultOptions({
    queries: { ...queryClient.getDefaultOptions().queries, retry: false },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  await act(async () => {
    useI18n.getState().setLocale("en");
  });
});

for (const locale of ["en", "ar"] as const) {
  describe(`T-894 PortalAccessSheet share link action (${locale})`, () => {
    it("shows the Portal access title and invokes onCreateLink when pa-create-link is clicked", async () => {
      const onCreateLink = vi.fn();
      await mount(
        createElement(PortalAccessSheet, {
          open: true,
          onOpenChange: () => {},
          companyId: "c-1",
          supplierName: "Gulf Horizon Logistics LLC",
          contact: SHEET_CONTACT,
          onManageLinks: () => {},
          onCreateLink,
        }),
        locale
      );

      const sheet = $('[data-testid="portal-access-sheet"]');
      expect(sheet).toBeTruthy();
      expect(sheet!.querySelector("h2")?.textContent?.trim()).toBe(
        locale === "ar" ? "الوصول إلى البوابة" : "Portal access"
      );

      const createBtn = $('[data-testid="pa-create-link"]');
      expect(createBtn).toBeTruthy();
      expect(createBtn!.textContent).toContain(
        locale === "ar" ? "إنشاء رابط مشاركة" : "Create share link"
      );
      expect($('[data-testid="pa-manage-links"]')).toBeTruthy();

      await click(createBtn);
      expect(onCreateLink).toHaveBeenCalledTimes(1);
      expect(onCreateLink).toHaveBeenCalledWith(SHEET_CONTACT);
    });

    it("omits pa-create-link when onCreateLink is not provided", async () => {
      await mount(
        createElement(PortalAccessSheet, {
          open: true,
          onOpenChange: () => {},
          companyId: "c-1",
          supplierName: "Gulf Horizon Logistics LLC",
          contact: SHEET_CONTACT,
          onManageLinks: () => {},
        }),
        locale
      );

      expect($('[data-testid="pa-create-link"]')).toBeNull();
      expect($('[data-testid="pa-manage-links"]')).toBeTruthy();
    });
  });
}

describe("T-894 CustomerContacts decluttered portal actions", () => {
  const openMenu = async (triggerSelector: string) => {
    await act(async () => {
      $(triggerSelector)!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
      );
    });
    await settle();
  };

  for (const locale of ["en", "ar"] as const) {
    it(`shows Portal access (and no standalone Portal link) in desktop row actions (${locale})`, async () => {
      await mount(createElement(CustomerContacts), locale);

      expect(document.querySelector('[data-testid^="button-portal-link-"]')).toBeNull();

      await openMenu('[data-testid="row-contact-k-1"] button[aria-haspopup="menu"]');
      const action = $('[data-testid="button-portal-access-k-1"]');
      expect(action).toBeTruthy();
      expect(action!.textContent?.trim()).toBe(
        locale === "ar" ? "الوصول إلى البوابة" : "Portal access"
      );
      expect(document.querySelector('[data-testid^="button-portal-link-"]')).toBeNull();

      await click(action);
      await settle();
      expect($('[data-testid="portal-access-sheet"]')).toBeTruthy();

      const createBtn = $('[data-testid="pa-create-link"]');
      expect(createBtn).toBeTruthy();
      await click(createBtn);
      await settle();

      expect($('[data-testid="portal-access-sheet"]')).toBeNull();
      const post = calls.find(
        (c) => c.method === "POST" && c.url.endsWith("/api/portal/generate-access")
      );
      expect(post).toBeTruthy();
      expect(JSON.parse(post!.body ?? "{}")).toEqual({ contactId: "k-1" });
    });

    it(`shows Portal access (and no standalone Portal link) in mobile row menu (${locale})`, async () => {
      const originalWidth = window.innerWidth;
      Object.defineProperty(window, "innerWidth", {
        value: 375,
        configurable: true,
        writable: true,
      });
      window.dispatchEvent(new Event("resize"));
      try {
        await mount(createElement(CustomerContacts), locale);

        await openMenu('[data-testid="mobile-contact-list"] button[aria-haspopup="menu"]');
        const action = $('[data-testid="button-portal-access-k-1"]');
        expect(action).toBeTruthy();
        expect(action!.textContent?.trim()).toBe(
          locale === "ar" ? "الوصول إلى البوابة" : "Portal access"
        );
        expect(document.querySelector('[data-testid^="button-portal-link-"]')).toBeNull();
        const menuLabels = [...document.querySelectorAll('[role="menuitem"]')].map((el) =>
          el.textContent?.trim()
        );
        expect(menuLabels).not.toContain("Portal link");
        expect(menuLabels).not.toContain("رابط البوابة");
      } finally {
        Object.defineProperty(window, "innerWidth", {
          value: originalWidth,
          configurable: true,
          writable: true,
        });
        window.dispatchEvent(new Event("resize"));
      }
    });
  }

  it("hides row checkboxes until bulk portal invite is opened, and hides them again on Cancel", async () => {
    await mount(createElement(CustomerContacts), "en");

    expect(document.querySelectorAll('input[type="checkbox"], [role="checkbox"]')).toHaveLength(0);
    expect(document.querySelectorAll('[data-testid^="select-contact-"]')).toHaveLength(0);
    expect($('[data-testid="select-all-contacts"]')).toBeNull();
    expect($('[data-testid="contacts-selection-bar"]')).toBeNull();

    await openMenu('[data-testid="button-contacts-more"]');
    await click($('[data-testid="button-bulk-portal-invite"]'));
    await settle();

    // Close the bulk invite dialog to inspect the bulk selection state on the contacts list.
    const bulkDialog = $('[data-testid="bulk-portal-dialog"]');
    expect(bulkDialog).toBeTruthy();
    const closeBulkDialog = [...bulkDialog!.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Cancel"
    );
    expect(closeBulkDialog).toBeTruthy();
    await click(closeBulkDialog!);
    await settle();

    expect(document.querySelectorAll('[data-testid="select-contact-k-1"]').length).toBeGreaterThan(
      0
    );
    expect($('[data-testid="select-all-contacts"]')).toBeTruthy();
    expect($('[data-testid="contacts-selection-bar"]')).toBeTruthy();

    const inviteSelected = $('[data-testid="button-bulk-invite-selected"]') as HTMLButtonElement;
    expect(inviteSelected.disabled).toBe(true);

    await click($('[data-testid="row-contact-k-1"] [data-testid="select-contact-k-1"]'));
    await settle();
    expect(inviteSelected.disabled).toBe(false);

    await click($('[data-testid="button-cancel-bulk-select"]'));
    await settle();

    expect(document.querySelectorAll('[data-testid^="select-contact-"]')).toHaveLength(0);
    expect($('[data-testid="select-all-contacts"]')).toBeNull();
    expect(document.querySelectorAll('input[type="checkbox"], [role="checkbox"]')).toHaveLength(0);
    expect($('[data-testid="contacts-selection-bar"]')).toBeNull();
  });
});
