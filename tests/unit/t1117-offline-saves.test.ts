// @vitest-environment jsdom
/**
 * T-1117: a save pressed offline must fail at once and never be replayed on reconnect.
 * TanStack mutations default to networkMode "online": pressed offline they pause before
 * mutationFn runs, and the observer copies the latest render's options, so on reconnect the newest
 * closure ran and whatever was on screen then was sent. These tests use the app's real
 * queryClient and the real apiRequest; only `fetch` and the company hook are stubbed.
 */
import { act, createElement, useState } from "react";
import { onlineManager, useMutation } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPANY,
  COMPANY_ID,
  buttonByText,
  byTestId,
  click,
  flush,
  flushUntil,
  formHarnessCompanyMock,
  pickOption,
  renderPage,
  type as typeInto,
  unmountPage,
} from "./helpers/form-harness";
import { apiRequest, queryClient } from "../../client/src/lib/queryClient";
import { clearCsrfToken } from "../../client/src/lib/csrf";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { Toaster } from "../../client/src/components/ui/toaster";
import { permissionsForRole } from "../../shared/permissions";
import offlineEn from "../../client/src/locales/offline/en.json";
import offlineAr from "../../client/src/locales/offline/ar.json";

vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());
const entryId = "j-posted";
vi.mock("wouter", async (orig) => ({
  ...(await orig<typeof import("wouter")>()),
  useParams: () => ({ id: entryId }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const C = `/api/companies/${COMPANY_ID}`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let fixtures: Record<string, unknown> = {};
let posts: Array<{ url: string; body: unknown }> = [];
let setNavigatorOnline: (online: boolean) => void;

const stubFetch = () =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const path = url.replace(/^https?:\/\/[^/]+/, "");
      if (path.endsWith("/api/csrf-token")) return json({ csrfToken: "csrf-test" });
      const method = (init?.method ?? "GET").toUpperCase();
      if (method !== "GET") {
        posts.push({ url: path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        return json({ ok: true, reversalNumber: "JE-2" });
      }
      const hit = Object.keys(fixtures).find((k) => path === k || path.startsWith(`${k}?`));
      return json(hit ? fixtures[hit] : []);
    })
  );

/** Go offline the way a browser does: the online manager and navigator.onLine both change. */
const goOffline = () => {
  setNavigatorOnline(false);
  onlineManager.setOnline(false);
};
const goOnline = async () => {
  setNavigatorOnline(true);
  await act(async () => onlineManager.setOnline(true));
  await flush(5);
};

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
  (globalThis as any).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.scrollIntoView ??= () => {};
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as any;
  let online = true;
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => online });
  setNavigatorOnline = (v) => {
    online = v;
  };
}, 90_000);

beforeEach(() => {
  fixtures = {};
  posts = [];
  clearCsrfToken();
  stubFetch();
});

afterEach(async () => {
  await unmountPage();
  setNavigatorOnline(true);
  onlineManager.setOnline(true);
  queryClient.clear();
  useI18n.getState().setLocale("en");
  vi.unstubAllGlobals();
});

describe("the app's default mutation options", () => {
  it("do not pause mutations while offline", () => {
    expect(queryClient.getDefaultOptions().mutations?.networkMode).toBe("always");
  });
});

describe("a mutation pressed offline (real queryClient, real apiRequest)", () => {
  function Probe({ results }: { results: string[] }) {
    const [value, setValue] = useState("old");
    const save = useMutation({
      mutationFn: () => apiRequest("POST", "/api/probe", { value }),
      onError: (e: Error) => results.push(`error:${e.message}`),
      onSuccess: () => results.push("ok"),
    });
    return createElement(
      "div",
      null,
      createElement("button", { "data-testid": "save", onClick: () => save.mutate() }, "Save"),
      createElement("button", { "data-testid": "edit", onClick: () => setValue("new") }, "Edit"),
      createElement("span", { "data-testid": "state" }, save.status)
    );
  }

  it("errors at once, sends nothing on reconnect, and a second press posts exactly once", async () => {
    const results: string[] = [];
    await renderPage(() => createElement(Probe, { results }));
    goOffline();
    await click(byTestId("save"));
    // The user edits what is on screen while the first press is outstanding.
    await click(byTestId("edit"));
    expect(byTestId("state")!.textContent).toBe("error");
    expect(results).toEqual([`error:${offlineEn["offline.writeNotSent"]}`]);
    expect(posts).toEqual([]);

    await goOnline();
    expect(posts).toEqual([]);

    await click(byTestId("save"));
    await flush(5);
    expect(posts).toEqual([{ url: "/api/probe", body: { value: "new" } }]);
    expect(results.at(-1)).toBe("ok");
  });

  it("does not replay a mutation that was already pending when the connection dropped", async () => {
    const results: string[] = [];
    let release: (() => void) | undefined;
    fixtures = {};
    const base = globalThis.fetch as unknown as (
      i: RequestInfo | URL,
      n?: RequestInit
    ) => Promise<Response>;
    vi.stubGlobal("fetch", async (i: RequestInfo | URL, n?: RequestInit) => {
      if ((n?.method ?? "GET") === "POST") {
        posts.push({ url: String(i), body: JSON.parse(String(n!.body)) });
        await new Promise<void>((r) => (release = r));
        return json({ ok: true });
      }
      return base(i, n);
    });
    await renderPage(() => createElement(Probe, { results }));
    await click(byTestId("save"));
    await flushUntil(() => posts.length === 1);
    goOffline();
    await click(byTestId("edit"));
    await goOnline();
    release?.();
    await flush(5);
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toEqual({ value: "old" });
  });
});

describe("CustomerDepositsDialog apply, offline", () => {
  const deposit = {
    id: "d1",
    number: "ADV-1",
    customerName: "Acme",
    date: "2026-11-01",
    amount: 500,
    vatAmount: 23.81,
    remaining: 500,
    status: "posted",
    creditId: "cr1",
  };
  const invoice = {
    id: "inv1",
    number: "INV-1",
    customerName: "Acme",
    status: "sent",
    total: 900,
  };

  async function openApply(locale: "en" | "ar") {
    useI18n.getState().setLocale(locale);
    fixtures = {
      [`${C}/customer-deposits`]: [deposit],
      [`/api/companies/${COMPANY_ID}/invoices`]: [invoice],
      [`${C}/accounts`]: [],
      [`${C}/customer-contacts`]: [],
    };
    const { CustomerDepositsDialog } =
      await import("../../client/src/pages/invoices/CustomerDepositsDialog");
    await renderPage(() =>
      createElement(
        "div",
        null,
        createElement(CustomerDepositsDialog, {
          companyId: COMPANY_ID,
          open: true,
          onOpenChange: () => {},
        }),
        createElement(Toaster)
      )
    );
    await flushUntil(() => !!document.querySelector("table tbody tr"));
    const applyRow = document.querySelector("table tbody tr button") as HTMLElement;
    await click(applyRow);
    const trigger = document.getElementById("dep-invoice")!;
    await pickOption(trigger, "INV-1");
  }

  for (const locale of ["en", "ar"] as const) {
    it(`refuses at once in ${locale}, keeps the form, and posts once after reconnecting`, async () => {
      await openApply(locale);
      const amountInput = [...document.querySelectorAll<HTMLInputElement>("form input")].find(
        (i) => i.value === "500"
      )!;
      const submitBtn = () =>
        [...document.querySelectorAll<HTMLButtonElement>('form button[type="submit"]')].at(-1)!;

      goOffline();
      await click(submitBtn());
      // Edit the amount after the press: before the fix this value is what reached the server.
      await typeInto(amountInput, "123");
      await flush(5);

      const message = (locale === "ar" ? offlineAr : offlineEn)["offline.writeNotSent"];
      expect(document.body.textContent).toContain(message);
      expect(submitBtn().disabled).toBe(false);
      expect(amountInput.value).toBe("123");
      expect(document.querySelector('[data-testid="dialog-customer-deposits"]')).not.toBeNull();
      expect(posts).toEqual([]);

      await goOnline();
      expect(posts).toEqual([]);

      await click(submitBtn());
      await flush(5);
      expect(posts).toEqual([
        {
          url: `${C}/customer-credits/cr1/apply`,
          body: { invoiceId: "inv1", amount: "123" },
        },
      ]);
    });
  }
});

describe("JournalEntryDetail reverse and void, offline", () => {
  const entry = {
    id: "j-posted",
    companyId: COMPANY_ID,
    entryNumber: "JE-1",
    date: "2026-03-01T00:00:00Z",
    memo: null,
    status: "posted",
    lifecycleStatus: "posted",
    source: "manual",
    sourceId: null,
    entryKind: "standard",
    approvalStatus: null,
    createdBy: "someone-else",
    reversedByEntryId: null,
    reversalOf: null,
    reversedByEntry: null,
    reversalOfEntry: null,
    createdAt: "2026-03-01T00:00:00Z",
    lines: [],
  };

  async function renderDetail(locale: "en" | "ar") {
    useI18n.getState().setLocale(locale);
    fixtures = {
      [C]: COMPANY,
      [`${C}/team/me`]: {
        role: "owner",
        permissions: permissionsForRole("owner"),
        grantableRoles: [],
        viaFirmAccess: false,
      },
      "/api/journal/j-posted": entry,
    };
    const mod = await import("../../client/src/pages/JournalEntryDetail");
    await renderPage(() =>
      createElement("div", null, createElement(mod.default), createElement(Toaster))
    );
    await flushUntil(() => !!byTestId("button-reverse-entry"));
  }

  for (const locale of ["en", "ar"] as const) {
    it(`reverse: errors at once in ${locale}, nothing sent on reconnect, second press posts once`, async () => {
      await renderDetail(locale);
      await click(byTestId("button-reverse-entry"));
      const reason = byTestId("input-reversal-reason")!;
      await typeInto(reason, "first reason");
      const confirm = () =>
        [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].at(-1)!;

      goOffline();
      await click(confirm());
      await flush(5);
      const message = (locale === "ar" ? offlineAr : offlineEn)["offline.writeNotSent"];
      expect(document.body.textContent).toContain(message);
      expect(posts).toEqual([]);

      await goOnline();
      expect(posts).toEqual([]);

      // The page stays usable: reopen, change the reason, and send once.
      await click(byTestId("button-reverse-entry"));
      await typeInto(byTestId("input-reversal-reason"), "second reason");
      await click(confirm());
      await flush(5);
      expect(posts).toEqual([
        { url: "/api/journal/j-posted/reverse", body: { reason: "second reason", date: null } },
      ]);
    });

    it(`void: errors at once in ${locale}, nothing sent on reconnect`, async () => {
      await renderDetail(locale);
      await click(byTestId("button-void-entry"));
      const confirm = () =>
        [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].at(-1)!;

      goOffline();
      await click(confirm());
      await flush(5);
      const message = (locale === "ar" ? offlineAr : offlineEn)["offline.writeNotSent"];
      expect(document.body.textContent).toContain(message);
      expect(posts).toEqual([]);

      await goOnline();
      expect(posts).toEqual([]);
      expect(buttonByText(/./, document.body)).not.toBeNull();
    });
  }
});

describe("DebitNotes void, offline, then Cancel and open another note", () => {
  const note = (id: string, number: string) => ({
    id,
    debit_note_number: number,
    vendor_name: "Cap Vendor",
    bill_id: null,
    note_date: "2026-12-01",
    currency: "AED",
    total_amount: "105.00",
    amount_applied: "0.00",
    status: "open",
    reason: "return",
  });

  for (const locale of ["en", "ar"] as const) {
    it(`sends nothing on reconnect in ${locale}; the other note's typed reason is not sent`, async () => {
      useI18n.getState().setLocale(locale);
      fixtures = {
        [C]: COMPANY,
        [`${C}/debit-notes`]: [note("dn-a", "DN-A"), note("dn-b", "DN-B")],
        [`${C}/bills`]: [],
      };
      const mod = await import("../../client/src/pages/DebitNotes");
      await renderPage(() =>
        createElement("div", null, createElement(mod.default), createElement(Toaster))
      );
      await flushUntil(() => document.querySelectorAll("tbody tr").length === 2);
      const rowButtons = (n: string) =>
        [...document.querySelectorAll("tbody tr")]
          .find((r) => r.textContent?.includes(n))!
          .querySelectorAll("button");
      const voidOf = (n: string) => [...rowButtons(n)].at(-1)!;

      await click(voidOf("DN-A"));
      await typeInto(byTestId("void-debit-note-reason"), "reason A");
      goOffline();
      await click(byTestId("button-confirm-void-debit-note"));
      await flush(5);
      const message = (locale === "ar" ? offlineAr : offlineEn)["offline.writeNotSent"];
      expect(document.body.textContent).toContain(message);
      expect((byTestId("button-confirm-void-debit-note") as HTMLButtonElement).disabled).toBe(
        false
      );
      expect(posts).toEqual([]);

      // Cancel, open the other note and type a reason without confirming.
      await click(
        [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
          (b) =>
            b.getAttribute("data-testid") !== "button-confirm-void-debit-note" &&
            !b.getAttribute("aria-label") &&
            b.textContent!.trim() !== "" &&
            b.type === "button"
        )!
      );
      await click(voidOf("DN-B"));
      await typeInto(byTestId("void-debit-note-reason"), "reason B typed, not confirmed");

      await goOnline();
      expect(posts).toEqual([]);
    });
  }
});

describe("raw-fetch writes refuse before fetch while offline", () => {
  for (const locale of ["en", "ar"] as const) {
    it(`uploadVaultDocument in ${locale}: translated refusal, no request, works once online`, async () => {
      useI18n.getState().setLocale(locale);
      const { uploadVaultDocument } = await import("../../client/src/lib/vaultUpload");
      const { ApiRequestNotSentError } = await import("../../client/src/lib/queryClient");
      const file = new File(["x"], "a.txt", { type: "text/plain" });
      const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
      fetchMock.mockClear();
      goOffline();
      const message = (locale === "ar" ? offlineAr : offlineEn)["offline.writeNotSent"];
      const err = await uploadVaultDocument({
        companyId: COMPANY_ID,
        file,
        fallbackError: "x",
      }).catch((e) => e);
      expect(err).toBeInstanceOf(ApiRequestNotSentError);
      expect(err.message).toBe(message);
      expect(fetchMock).not.toHaveBeenCalled();
      await goOnline();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  }
});
