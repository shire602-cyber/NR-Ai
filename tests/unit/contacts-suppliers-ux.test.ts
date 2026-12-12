// @vitest-environment jsdom
import { createElement, act, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { filterVendors } from "../../client/src/lib/vendor-filter";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";
import Vendors from "../../client/src/pages/Vendors";
import CustomerContacts from "../../client/src/pages/CustomerContacts";
import { click, flushUntil, type } from "./helpers/form-harness";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const company = vi.hoisted(() => ({ id: "c-1" as string | undefined, paused: false }));
vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({
    companyId: company.id,
    company: { id: company.id, name: "Co" },
    isLoading: false,
    isPaused: company.paused,
    error: null,
  }),
}));

const load = (l: string) =>
  JSON.parse(readFileSync(`client/src/locales/${l}/pages.json`, "utf8")) as Record<string, string>;

const vendors = [
  {
    name: "Gulf Supplies LLC",
    nameAr: "الخليج للتوريد",
    trn: "100123456700003",
    email: "a@gulf.ae",
  },
  { name: "Noor Traders", nameAr: null, trn: null, email: "sales@noor.ae" },
];

describe("supplier search", () => {
  it("returns everything for an empty term", () => {
    expect(filterVendors(vendors, "  ")).toHaveLength(2);
  });
  it("matches name, Arabic name, TRN and email", () => {
    expect(filterVendors(vendors, "noor")).toHaveLength(1);
    expect(filterVendors(vendors, "الخليج")).toHaveLength(1);
    expect(filterVendors(vendors, "1001234")).toHaveLength(1);
    expect(filterVendors(vendors, "SALES@")).toHaveLength(1);
    expect(filterVendors(vendors, "zzz")).toHaveLength(0);
  });
});

describe("contacts and suppliers copy", () => {
  const keys = Object.keys(load("en")).filter(
    (k) =>
      k.startsWith("pages.vendors") ||
      k.startsWith("pages.contactsDelete") ||
      k.startsWith("pages.list") ||
      k === "pages.contactsTab"
  );
  it("has Arabic for every new key, with matching placeholders", () => {
    expect(keys.length).toBeGreaterThanOrEqual(10);
    const en = load("en");
    const ar = load("ar");
    for (const k of keys) {
      expect(ar[k], k).toBeTruthy();
      expect(ar[k], k).not.toBe(en[k]);
      const ph = (s: string) => (s.match(/\{(\w+)/g) ?? []).sort().join();
      expect(ph(ar[k]), k).toBe(ph(en[k]));
    }
  });
  it("pages no longer hardcode the English strings", () => {
    // Source inspection: the delete dialogs sit behind menus and mutations this file does not drive.
    const c = readFileSync("client/src/pages/CustomerContacts.tsx", "utf8");
    expect(c).not.toContain("This action cannot be undone");
    expect(c).not.toContain('"Delete all contacts"');
    const v = readFileSync("client/src/pages/Vendors.tsx", "utf8");
    expect(v).not.toContain('eyebrow="Purchases"');
  });
});

// ── Rendered query states ───────────────────────────────────────────────────

const SUPPLIER = {
  id: "v-1",
  name: "Gulf Supplies LLC",
  nameAr: null,
  trn: null,
  email: "a@gulf.ae",
  phone: null,
  paymentTermsDays: 30,
  currency: "AED",
  iban: null,
};
const CONTACT = { id: "k-1", name: "Noor Traders", email: "sales@noor.ae", isCustomer: true };
const AGING = {
  vendors: [] as unknown[],
  unappliedCredits: 0,
  reconciliation: { glBalance: 0, agingTotal: 0, difference: 0, isReconciled: true },
};
const STATEMENT_TYPES = [
  "bill",
  "payment",
  "debit_note",
  "credit_applied",
  "payment_reversal",
  "prepayment_applied",
] as const;
const line = (kind: string, i: number) => ({
  date: "2026-11-01",
  type: kind,
  reference: `REF-${i}`,
  documentId: `d-${i}`,
  charge: 1,
  credit: 0,
  balance: i + 1,
});

type Reply = unknown | "fail" | "hang";
let replies: {
  vendors: Reply;
  aging: Reply;
  statement: Reply;
  contacts: Reply;
  clearPreview: Reply;
  remove: Reply;
};
// Both counts differ from the one cached contact, so a `contacts.length` fallback cannot pass.
const PREVIEW = { contactCount: 7, linkedInvoiceCount: 3 };
let container: HTMLDivElement;
let root: Root;
/** Every request the pages made, with the signal each one carried. */
let calls: Array<{ url: string; method: string; signal: AbortSignal | null | undefined }>;

beforeAll(async () => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  })) as unknown as typeof window.matchMedia;
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(() => {
  replies = {
    vendors: [SUPPLIER],
    aging: AGING,
    statement: { lines: [], closingBalance: 0 },
    contacts: [CONTACT],
    clearPreview: PREVIEW,
    remove: {},
  };
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ url, method, signal: init?.signal });
      if (method === "POST" && url.endsWith("/vendors")) {
        return new Response(JSON.stringify({ id: "v-new" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      let reply: Reply = url.endsWith("/vendors")
        ? replies.vendors
        : url.endsWith("/vendors/aging")
          ? replies.aging
          : url.endsWith("/statement")
            ? replies.statement
            : url.endsWith("/customer-contacts")
              ? replies.contacts
              : url.endsWith("/customer-contacts/clear-preview")
                ? replies.clearPreview
                : url.endsWith("/portal-summary")
                  ? {}
                  : method === "DELETE"
                    ? replies.remove
                    : [];
      // A deferred reply answers when the test resolves it, even if the request was aborted.
      if (reply instanceof Promise) reply = await reply;
      if (reply === "hang") {
        // A real fetch rejects with an AbortError when its signal aborts.
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError"))
          );
        });
      }
      return new Response(JSON.stringify(reply === "fail" ? { message: "boom" } : reply), {
        status: reply === "fail" ? 500 : 200,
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
  act(() => root.unmount());
  document.body.innerHTML = "";
  onlineManager.setOnline(true);
  company.id = "c-1";
  company.paused = false;
  vi.unstubAllGlobals();
  await act(async () => useI18n.getState().setLocale("en"));
});

const settle = async () => {
  for (let i = 0; i < 8; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
};

// Waits, bounded and inside act, until `check` stops throwing. Use it for every positive expectation
// that depends on a fetch. Negative expectations (not.toContain, toBeNull) run only after a positive anchor.
const waitUntil = async (check: () => void) => {
  await act(async () => {
    await vi.waitFor(check, { timeout: 2000, interval: 10 });
  });
};

async function mount(Page: ComponentType, locale: "en" | "ar" = "en") {
  await act(async () => useI18n.getState().setLocale(locale));
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(Page)));
  });
  await settle();
}

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const text = () => document.body.textContent ?? "";
const refresh = async () => {
  await act(async () => {
    void queryClient.invalidateQueries();
  });
  await settle();
};
const goOffline = () => act(async () => onlineManager.setOnline(false));
const dialog = () => $('[role="dialog"]')!;
const openStatement = async (label = "Statement") => {
  await waitUntil(() => expect($(`button[aria-label="${label}"]`)).toBeTruthy());
  await click($(`button[aria-label="${label}"]`));
  await settle();
};
const openAging = async () => {
  const tab = [...document.querySelectorAll('[role="tab"]')].find(
    (el) => el.textContent === "Payables aging"
  )!;
  await act(async () => {
    tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  });
  await settle();
};

const PAGES = [
  {
    name: "supplier list",
    Page: Vendors,
    key: "vendors",
    row: "Gulf Supplies LLC",
    empty: "No suppliers yet",
    search: "input-search-vendors",
    noMatch: "No matching suppliers",
  },
  {
    name: "contact list",
    Page: CustomerContacts,
    key: "contacts",
    row: "Noor Traders",
    empty: "No contacts yet",
    search: "input-search-contacts",
    noMatch: "No matching contacts",
  },
] as const;

describe.each(PAGES)("$name query states", ({ Page, key, row, empty, search, noMatch }) => {
  it("shows a loading skeleton, not an empty list, during the first fetch", async () => {
    replies[key] = "hang";
    await mount(Page);
    await waitUntil(() => expect($('[data-testid="table-skeleton"]')).toBeTruthy());
    expect(text()).not.toContain(empty);
  });

  it("waits honestly when the first fetch is paused", async () => {
    await goOffline();
    await mount(Page);
    await waitUntil(() =>
      expect($('[data-testid="query-waiting"]')?.textContent).toContain("Waiting to load")
    );
    const waiting = $('[data-testid="query-waiting"]')!;
    // Neutral: a paused request is not necessarily an offline one.
    expect(waiting.textContent).not.toMatch(/offline|connection/i);
    expect(waiting.querySelector("svg.lucide-wifi-off")).toBeNull();
    expect($('[data-testid="table-skeleton"]')).toBeNull();
    expect(text()).not.toContain(empty);
  });

  it("waits, neither empty nor no-company, while the company lookup itself is paused", async () => {
    company.id = undefined;
    company.paused = true;
    await mount(Page);
    await waitUntil(() => expect($('[data-testid="query-waiting"]')).toBeTruthy());
    expect($('[data-testid="query-no-company"]')).toBeNull();
    expect(text()).not.toContain(empty);
  });

  it("shows an error with a working retry when the first fetch fails", async () => {
    replies[key] = "fail";
    await mount(Page);
    await waitUntil(() => expect($('[role="alert"]')).toBeTruthy());
    expect(text()).not.toContain(empty);
    replies[key] = key === "vendors" ? [SUPPLIER] : [CONTACT];
    await click(
      [...document.querySelectorAll("button")].find((b) => b.textContent === "Try again")!
    );
    await settle();
    await waitUntil(() => expect(text()).toContain(row));
  });

  it("shows the empty state only after a successful empty answer", async () => {
    replies[key] = [];
    await mount(Page);
    await waitUntil(() => expect(text()).toContain(empty));
    expect($('[data-testid^="query-stale"]')).toBeNull();
  });

  it("shows no-match for a search that filters a fresh list to nothing", async () => {
    await mount(Page);
    await waitUntil(() => expect(text()).toContain(row));
    await type($(`[data-testid="${search}"]`), "zzz");
    await waitUntil(() => expect(text()).toContain(noMatch));
  });

  it("keeps saved rows and reports a failed refresh", async () => {
    await mount(Page);
    await waitUntil(() => expect(text()).toContain(row));
    replies[key] = "fail";
    await refresh();
    await waitUntil(() => {
      expect(text()).toContain(row);
      expect($('[data-testid="query-stale-error"]')?.textContent).toContain("Couldn't refresh");
    });
  });

  it("keeps saved rows and reports a paused refresh", async () => {
    await mount(Page);
    await waitUntil(() => expect(text()).toContain(row));
    await goOffline();
    await refresh();
    await waitUntil(() => {
      expect(text()).toContain(row);
      expect($('[data-testid="query-stale-paused"]')?.textContent).toContain("Refresh is paused");
    });
    const notice = $('[data-testid="query-stale-paused"]')!;
    expect(notice.textContent).not.toMatch(/offline|online|connection/i);
  });

  it.each(["fail", "paused"] as const)(
    "does not present a saved empty or filtered-zero result as current after a %s refresh",
    async (how) => {
      const stale = async () => {
        if (how === "fail") replies[key] = "fail";
        else await goOffline();
        await refresh();
      };
      const contactsTab = () => $('[data-testid="tab-contacts-list"]')!.textContent;
      replies[key] = [];
      await mount(Page);
      await waitUntil(() => {
        expect(text()).toContain(empty);
        if (key === "contacts") expect(contactsTab()).toContain("Contacts (0)");
      });
      await stale();
      await waitUntil(() => {
        if (key === "contacts") expect(contactsTab()).toBe("Contacts");
        expect(text()).toContain("Nothing in the last saved copy");
      });
      expect(text()).not.toContain(empty);

      await act(async () => onlineManager.setOnline(true));
      replies[key] = key === "vendors" ? [SUPPLIER] : [CONTACT];
      await refresh();
      await waitUntil(() => expect(text()).toContain(row));
      await type($(`[data-testid="${search}"]`), "zzz");
      await stale();
      await waitUntil(() => expect(text()).toContain("No matches in the last saved copy"));
      expect(text()).not.toContain(noMatch);
    }
  );

  it("speaks Arabic in the waiting state", async () => {
    await goOffline();
    await mount(Page, "ar");
    await waitUntil(() =>
      expect($('[data-testid="query-waiting"]')?.textContent).toContain("بانتظار التحميل")
    );
    const waiting = $('[data-testid="query-waiting"]')!;
    expect(waiting.textContent).not.toContain("الاتصال");
  });

  it("speaks Arabic, neutrally, in the paused-refresh notice", async () => {
    await mount(Page, "ar");
    await waitUntil(() => expect(text()).toContain(row));
    await goOffline();
    await refresh();
    await waitUntil(() =>
      expect($('[data-testid="query-stale-paused"]')?.textContent).toContain("التحديث متوقف مؤقتًا")
    );
    const notice = $('[data-testid="query-stale-paused"]')!;
    expect(notice.textContent).not.toContain("الاتصال");
  });
});

describe("contacts tab count", () => {
  const tab = () => $('[data-testid="tab-contacts-list"]')!.textContent;
  it("shows the count only for a current, successful answer", async () => {
    await mount(CustomerContacts);
    await waitUntil(() => expect(tab()).toContain("Contacts (1)"));
  });
  it("hides the count while there is no data", async () => {
    replies.contacts = "hang";
    await mount(CustomerContacts);
    await waitUntil(() => expect($('[data-testid="table-skeleton"]')).toBeTruthy());
    await waitUntil(() => expect(tab()).toBe("Contacts"));
  });
  it("hides the count after a failed refresh, keeping the saved rows", async () => {
    await mount(CustomerContacts);
    await waitUntil(() => expect(text()).toContain("Noor Traders"));
    replies.contacts = "fail";
    await refresh();
    await waitUntil(() => {
      expect(text()).toContain("Noor Traders");
      expect(tab()).toBe("Contacts");
    });
  });
  it("hides the count while the refresh is paused", async () => {
    await mount(CustomerContacts);
    await waitUntil(() => expect(text()).toContain("Noor Traders"));
    await goOffline();
    await refresh();
    await waitUntil(() => {
      expect(text()).toContain("Noor Traders");
      expect(tab()).toBe("Contacts");
    });
  });
});

describe("list reads carry the query's AbortSignal", () => {
  it.each([
    ["supplier list", Vendors, "/vendors"],
    ["contact list", CustomerContacts, "/customer-contacts"],
  ] as const)("%s", async (_n, Page, suffix) => {
    await mount(Page);
    await waitUntil(() => {
      const get = calls.find((c) => c.method === "GET" && c.url.endsWith(suffix));
      expect(get?.signal).toBeInstanceOf(AbortSignal);
    });
  });

  it("aging and the supplier statement", async () => {
    await mount(Vendors);
    await openStatement();
    await waitUntil(() => {
      for (const suffix of ["/vendors/aging", "/statement"]) {
        const get = calls.find((c) => c.method === "GET" && c.url.endsWith(suffix));
        expect(get?.signal, suffix).toBeInstanceOf(AbortSignal);
      }
    });
  });
});

describe("supplier aging query states", () => {
  it.each([
    ["hang", '[data-testid="table-skeleton"]'],
    ["fail", '[role="alert"]'],
  ] as const)("does not claim nothing is owed when the first fetch is %s", async (reply, sel) => {
    replies.aging = reply;
    await mount(Vendors);
    await openAging();
    await waitUntil(() => expect($(sel)).toBeTruthy());
    expect(text()).not.toContain("Nothing owed to suppliers");
  });

  it("waits when paused", async () => {
    await goOffline();
    await mount(Vendors);
    await openAging();
    await waitUntil(() => expect($('[data-testid="query-waiting"]')).toBeTruthy());
    expect(text()).not.toContain("Nothing owed to suppliers");
  });

  it("shows empty on success, then a saved-copy state after a failed refresh", async () => {
    await mount(Vendors);
    await openAging();
    await waitUntil(() => expect(text()).toContain("Nothing owed to suppliers"));
    replies.aging = "fail";
    await refresh();
    await waitUntil(() => {
      expect($('[data-testid="query-stale-error"]')).toBeTruthy();
      expect(text()).toContain("Nothing in the last saved copy");
    });
    expect(text()).not.toContain("Nothing owed to suppliers");
  });
});

describe("supplier aging footer", () => {
  it.each([
    ["fail", "query-stale-error", "Couldn't refresh"],
    ["paused", "query-stale-paused", "Refresh is paused"],
  ] as const)(
    "shows credits and reconciliation only until a refresh is %s",
    async (how, noticeId, copy) => {
      replies.aging = {
        ...AGING,
        vendors: [{ vendorId: "v-9", name: "Aging Cached Co", total: 50000 }],
      };
      await mount(Vendors);
      await openAging();
      await waitUntil(() => {
        expect(text()).toContain("Unapplied supplier credits");
        expect(text()).toContain("Reconciled to GL 2010");
      });

      if (how === "fail") replies.aging = "fail";
      else await goOffline();
      await refresh();

      await waitUntil(() => {
        expect(text()).toContain("Aging Cached Co");
        expect($(`[data-testid="${noticeId}"]`)?.textContent).toContain(copy);
      });
      expect(text()).not.toContain("Unapplied supplier credits");
      expect(text()).not.toContain("Reconciled to GL 2010");
    }
  );
});

describe("supplier aging after it expires", () => {
  const notice = () => $('[data-testid="aging-expired"]');
  const noticeButton = () => notice()!.querySelector("button")!;
  const agingGets = () => calls.filter((c) => c.url.endsWith("/vendors/aging"));
  const expire = async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });
    await settle();
  };

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(2026, 10, 26, 10, 0, 0));
    replies.aging = {
      ...AGING,
      vendors: [{ vendorId: "v-9", name: "Aging Cached Co", total: 50000 }],
    };
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const expectExpired = async () => {
    // Idle expiry alone: rows stay, the current-only facts go, and the age is shown.
    await waitUntil(() => {
      expect(text()).toContain("Aging Cached Co");
      expect(notice()?.textContent).toContain("Last updated 26 Nov 2026, 10:00");
      expect(agingGets()).toHaveLength(1);
    });
    expect(text()).not.toContain("Unapplied supplier credits");
    expect(text()).not.toContain("Reconciled to GL 2010");
  };

  /** Expires while the aging tab is already open. */
  const mountExpired = async () => {
    await mount(Vendors);
    await openAging();
    await waitUntil(() => expect(text()).toContain("Unapplied supplier credits"));
    expect(notice()).toBeNull();
    await expire();
    await expectExpired();
  };

  it("restores the footer after a refresh, opening the tab only after expiry", async () => {
    await mount(Vendors);
    await expire();
    await openAging();
    await expectExpired();
    await click(noticeButton());
    await settle();
    await waitUntil(() => {
      expect(agingGets()).toHaveLength(2);
      expect(text()).toContain("Unapplied supplier credits");
      expect(text()).toContain("Reconciled to GL 2010");
    });
    expect(notice()).toBeNull();
  });

  it("calls an expired empty result a saved copy", async () => {
    replies.aging = AGING;
    await mount(Vendors);
    await expire();
    await openAging();
    await waitUntil(() => {
      expect(notice()).toBeTruthy();
      expect(text()).toContain("Nothing in the last saved copy");
    });
    expect(text()).not.toContain("Nothing owed to suppliers");
  });

  it.each([
    ["fail", "query-stale-error"],
    ["paused", "query-stale-paused"],
  ] as const)("keeps the rows when that refresh is %s", async (how, noticeId) => {
    await mountExpired();
    if (how === "fail") replies.aging = "fail";
    else await goOffline();
    await click(noticeButton());
    await settle();
    await waitUntil(() => {
      expect(text()).toContain("Aging Cached Co");
      expect($(`[data-testid="${noticeId}"]`)).toBeTruthy();
    });
    expect(notice()).toBeNull();
    expect(text()).not.toContain("Unapplied supplier credits");
  });
});

describe("delete-all-contacts dialog counts", () => {
  const UNVERIFIED =
    "This will permanently delete all contacts for this company. This action cannot be undone.";
  const alert = () => $('[role="alertdialog"]')!;
  const previewGets = () => calls.filter((c) => c.url.endsWith("/clear-preview"));
  const openClearAll = async () => {
    await waitUntil(() => expect($('[data-testid="button-contacts-more"]')).toBeTruthy());
    await act(async () => {
      $('[data-testid="button-contacts-more"]')!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
      );
    });
    await settle();
    await waitUntil(() => expect($('[data-testid="button-clear-all-contacts"]')).toBeTruthy());
    await click($('[data-testid="button-clear-all-contacts"]'));
    await settle();
  };
  const expectCountFree = async (body = UNVERIFIED) => {
    await waitUntil(() => expect(alert().querySelector("p")!.textContent).toBe(body));
    expect(alert().textContent).not.toMatch(/\d+ (contacts?|invoices?)/);
    expect(alert().textContent).not.toContain("linked to these contacts");
  };

  it("shows the server preview counts, not the cached list length", async () => {
    await mount(CustomerContacts);
    await openClearAll();
    await waitUntil(() => {
      expect(alert().textContent).toContain("permanently delete 7 contacts");
      expect(alert().textContent).toContain("3 invoices are linked to these contacts.");
    });
  });

  it.each(["hang", "fail", "paused"] as const)(
    "warns without a count when the first preview is %s",
    async (how) => {
      await mount(CustomerContacts);
      if (how === "paused") await goOffline();
      else replies.clearPreview = how;
      await openClearAll();
      await expectCountFree();
      await waitUntil(() => expect(previewGets()).toHaveLength(how === "paused" ? 0 : 1));
    }
  );

  it.each(["fail", "paused"] as const)(
    "drops the saved counts after a %s preview refresh",
    async (how) => {
      await mount(CustomerContacts);
      await openClearAll();
      await waitUntil(() => {
        expect(alert().textContent).toContain("permanently delete 7 contacts");
        expect(alert().textContent).toContain("3 invoices are linked");
      });

      if (how === "fail") replies.clearPreview = "fail";
      else await goOffline();
      await refresh();
      await expectCountFree();
    }
  );

  const closeClearAll = async () => {
    await click($('[data-testid="button-cancel-clear-all"]'));
    await settle();
  };
  const NEXT = { contactCount: 9, linkedInvoiceCount: 4 };
  const deferred = () => {
    let resolve!: (value: unknown) => void;
    const promise = new Promise<unknown>((r) => (resolve = r));
    return { promise, resolve };
  };
  const deleteRow = async () => {
    await waitUntil(() =>
      expect($('[data-testid="row-contact-k-1"] button[aria-haspopup="menu"]')).toBeTruthy()
    );
    await act(async () => {
      $('[data-testid="row-contact-k-1"] button[aria-haspopup="menu"]')!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
      );
    });
    await settle();
    await click(
      [...document.querySelectorAll('[role="menuitem"]')].find((i) => i.textContent === "Delete")!
    );
    await settle();
    await click([...alert().querySelectorAll("button")].find((b) => b.textContent === "Delete")!);
    await settle();
  };

  it("asks again on every opening, count-free until that opening succeeds", async () => {
    await mount(CustomerContacts);
    await openClearAll();
    await waitUntil(() => expect(alert().textContent).toContain("permanently delete 7 contacts"));
    await closeClearAll();

    const second = deferred();
    replies.clearPreview = second.promise;
    await openClearAll();
    await waitUntil(() => expect(previewGets()).toHaveLength(2));
    await expectCountFree();
    await act(async () => second.resolve(NEXT));
    await settle();
    await waitUntil(() => expect(alert().textContent).toContain("permanently delete 9 contacts"));
  });

  it("aborts on close and ignores a late answer to an earlier opening", async () => {
    const first = deferred();
    replies.clearPreview = first.promise;
    await mount(CustomerContacts);
    await openClearAll();
    await closeClearAll();
    await waitUntil(() => expect(previewGets()[0].signal!.aborted).toBe(true));

    replies.clearPreview = "hang";
    await openClearAll();
    await act(async () => first.resolve(PREVIEW));
    await settle();
    await waitUntil(() => expect(previewGets()).toHaveLength(2));
    await expectCountFree();
    expect(previewGets()[1].signal!.aborted).toBe(false);
  });

  it.each(["hang", "answered"] as const)(
    "re-reads the preview when a delete lands while its first read is %s",
    async (how) => {
      const removal = deferred();
      replies.remove = removal.promise;
      if (how === "hang") replies.clearPreview = "hang";
      await mount(CustomerContacts);
      await deleteRow();
      await openClearAll();
      await waitUntil(() => expect(previewGets()).toHaveLength(1));

      replies.clearPreview = NEXT;
      await act(async () => removal.resolve({}));
      await settle();
      await waitUntil(() => {
        expect(previewGets()).toHaveLength(2);
        if (how === "hang") expect(previewGets()[0].signal!.aborted).toBe(true);
        expect(alert().textContent).toContain("permanently delete 9 contacts");
      });
    }
  );

  it("gives the count-free warning in Arabic", async () => {
    replies.clearPreview = "hang";
    await mount(CustomerContacts, "ar");
    await openClearAll();
    await waitUntil(() =>
      expect(alert().querySelector("p")!.textContent).toBe(
        "سيؤدي هذا إلى حذف جميع جهات الاتصال لهذه الشركة نهائيًا. لا يمكن التراجع عن هذا الإجراء."
      )
    );
  });
});

describe("supplier statement dialog query states", () => {
  it.each([
    ["hang", '[data-testid="table-skeleton"]'],
    ["fail", '[role="alert"]'],
  ] as const)("shows its own %s state on the first fetch", async (reply, sel) => {
    replies.statement = reply;
    await mount(Vendors);
    await openStatement();
    await waitUntil(() => expect(dialog().querySelector(sel)).toBeTruthy());
    expect(dialog().textContent).not.toContain("No transactions");
  });

  it("waits when paused", async () => {
    await mount(Vendors);
    await goOffline();
    await openStatement();
    await waitUntil(() =>
      expect(dialog().querySelector('[data-testid="query-waiting"]')).toBeTruthy()
    );
    expect(dialog().querySelector("table")).toBeNull();
  });

  it("shows an empty statement without a header-only table, then marks it saved", async () => {
    await mount(Vendors);
    await openStatement();
    await waitUntil(() =>
      expect(dialog().textContent).toContain("No transactions for this supplier yet")
    );
    expect(dialog().querySelector("table")).toBeNull();
    replies.statement = "fail";
    await refresh();
    await waitUntil(() => {
      expect(dialog().querySelector('[data-testid="query-stale-error"]')).toBeTruthy();
      expect(dialog().textContent).toContain("No transactions in the last saved copy");
    });
    expect(dialog().textContent).not.toContain("No transactions for this supplier yet");
  });

  it("keeps saved lines through a paused refresh", async () => {
    replies.statement = { lines: [line("bill", 0)], closingBalance: 1 };
    await mount(Vendors);
    await openStatement();
    await waitUntil(() => expect(dialog().textContent).toContain("REF-0"));
    await goOffline();
    await refresh();
    await waitUntil(() => {
      expect(dialog().textContent).toContain("REF-0");
      expect(dialog().querySelector('[data-testid="query-stale-paused"]')).toBeTruthy();
    });
  });

  it.each([
    [
      "en",
      "Statement",
      ["Bill", "Payment", "Debit note", "Credit applied", "Payment reversal", "Prepayment applied"],
    ],
    [
      "ar",
      "كشف حساب",
      ["فاتورة مورد", "دفعة", "إشعار مدين", "رصيد مطبق", "عكس دفعة", "دفعة مقدمة مطبقة"],
    ],
  ] as const)("translates all six line types in %s", async (locale, label, expected) => {
    replies.statement = { lines: STATEMENT_TYPES.map(line), closingBalance: 6 };
    await mount(Vendors, locale);
    await openStatement(label);
    await waitUntil(() => {
      const types = [...dialog().querySelectorAll("tbody tr")].map(
        (tr) => tr.querySelectorAll("td")[1].textContent
      );
      expect(types).toEqual(expected);
    });
  });
});

describe("new supplier dialog (loaded on demand)", () => {
  it("keeps typed values through a manual close and resets after a save", async () => {
    const button = (label: string) =>
      [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)!;
    const name = () => document.getElementById("vendor-name") as HTMLInputElement | null;
    const openForm = async () => {
      await click(button("New supplier"));
      await flushUntil(() => name() !== null);
    };
    await mount(Vendors);
    expect($('[data-testid="dialog-vendor-form"]')).toBeNull();

    await openForm();
    await type(name(), "Atlas Office Supplies");
    await click(button("Cancel"));
    await settle();
    expect(name()).toBeNull();

    await openForm();
    expect(name()!.value).toBe("Atlas Office Supplies");

    await click(button("Save"));
    await settle();
    await waitUntil(() => expect(name()).toBeNull());

    await openForm();
    expect(name()!.value).toBe("");
  });

  it("saving while the first list GET is pending aborts it, then refetches and shows the row", async () => {
    const button = (label: string) =>
      [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)!;
    const name = () => document.getElementById("vendor-name") as HTMLInputElement | null;
    const listGets = () =>
      calls.filter((c) => c.method === "GET" && c.url.endsWith("/api/companies/c-1/vendors"));
    replies.vendors = "hang";
    await mount(Vendors);
    await waitUntil(() => expect(listGets()).toHaveLength(1));
    const first = listGets()[0].signal!;
    expect(first.aborted).toBe(false);

    await click(button("New supplier"));
    await flushUntil(() => name() !== null);
    await type(name(), "Atlas Office Supplies");
    // The server now has the supplier: the refetch after the save must see it.
    replies.vendors = [{ ...SUPPLIER, id: "v-new", name: "Atlas Office Supplies" }];
    await click(button("Save"));
    await settle();

    await waitUntil(() => {
      expect(first.aborted).toBe(true);
      expect(listGets().length).toBeGreaterThanOrEqual(2);
      expect(text()).toContain("Atlas Office Supplies");
    });
    expect(listGets().at(-1)!.signal!.aborted).toBe(false);
    expect(name()).toBeNull(); // the dialog closed without waiting for the refetch
    expect($('[data-testid="query-stale-error"]')).toBeNull();
  });
});

describe("no company and saved data after a failed refresh", () => {
  it.each([
    ["supplier list", Vendors, "No suppliers yet"],
    ["contact list", CustomerContacts, "No contacts yet"],
  ] as const)("%s says no company is selected, never an empty list", async (_n, Page, empty) => {
    company.id = undefined;
    await mount(Page);
    await waitUntil(() =>
      expect($('[data-testid="query-no-company"]')?.textContent).toContain("No company selected")
    );
    expect(text()).not.toContain(empty);
    expect($('[data-testid="query-waiting"]')).toBeNull();
  });

  it("keeps cached aging rows through a failed refresh", async () => {
    replies.aging = {
      ...AGING,
      vendors: [{ vendorId: "v-9", name: "Aging Cached Co", total: 50000 }],
    };
    await mount(Vendors);
    await openAging();
    await waitUntil(() => expect(text()).toContain("Aging Cached Co"));
    replies.aging = "fail";
    await refresh();
    await waitUntil(() => {
      expect(text()).toContain("Aging Cached Co");
      expect($('[data-testid="query-stale-error"]')).toBeTruthy();
    });
  });

  it("keeps cached statement lines through a failed refresh", async () => {
    replies.statement = { lines: [line("bill", 0)], closingBalance: 1 };
    await mount(Vendors);
    await openStatement();
    await waitUntil(() => expect(dialog().textContent).toContain("REF-0"));
    replies.statement = "fail";
    await refresh();
    await waitUntil(() => {
      expect(dialog().textContent).toContain("REF-0");
      expect(dialog().querySelector('[data-testid="query-stale-error"]')).toBeTruthy();
    });
  });
});
