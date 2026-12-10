// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import {
  apiCalls,
  buttonByText,
  byTestId,
  click,
  flush,
  flushUntil,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  pickDate,
  pickOption,
  renderPage,
  rerenderPage,
  resetHarness,
  setFixtures,
  setGetHandler,
  setResponse,
  type,
  unmountPage,
} from "./helpers/form-harness";
import { loadFirmNamespaces, loadLocale, useI18n } from "../../client/src/lib/i18n";

const deferredMocks = vi.hoisted(() => ({
  postHandler: null as ((url: string, body: unknown) => Promise<unknown>) | null,
}));
const toasts = vi.hoisted(() => [] as Array<{ title?: string; description?: string }>);

vi.mock("../../client/src/lib/queryClient", () => {
  const base = formHarnessQueryClientMock();
  const baseApiRequest = base.apiRequest;
  return {
    ...base,
    apiRequest: vi.fn(
      async (
        method: string,
        url: string,
        body?: unknown,
        extraHeaders?: Record<string, string>,
        options?: {
          queueWhenOffline?: boolean;
          keepalive?: boolean;
          signal?: AbortSignal;
          onResponseHeaders?: (headers: Headers) => void;
        }
      ) => {
        const res = await baseApiRequest(method, url, body, extraHeaders, options);
        if (method === "POST" && deferredMocks.postHandler) {
          return await deferredMocks.postHandler(url, body);
        }
        return res;
      }
    ),
  };
});
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());
vi.mock("../../client/src/hooks/use-toast", () => {
  const toast = (t: { title?: string; description?: string }) => {
    toasts.push(t);
    return { id: "t", dismiss() {}, update() {} };
  };
  return { useToast: () => ({ toast, toasts: [], dismiss() {} }), toast };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeAll(async () => {
  await loadFirmNamespaces("en");
  await loadLocale("en");
  (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const proto = Element.prototype as unknown as {
    scrollIntoView?: () => void;
    hasPointerCapture?: () => boolean;
    releasePointerCapture?: () => void;
  };
  proto.scrollIntoView ??= () => {};
  proto.hasPointerCapture ??= () => false;
  proto.releasePointerCapture ??= () => {};
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
});

beforeEach(() => {
  resetHarness();
  deferredMocks.postHandler = null;
  toasts.length = 0;
});

afterEach(async () => {
  deferredMocks.postHandler = null;
  await unmountPage();
  act(() => useI18n.getState().setLocale("en"));
});

describe("reset form state when the client changes", () => {
  it("reset form state when the client changes — AdminDocuments clears chosen file and draft fields", async () => {
    // Arrange
    setFixtures({
      "/api/admin/documents/companies": [
        { id: "client-a", name: "Alpha Trading LLC", trnNumber: null },
        { id: "client-b", name: "Beta Services LLC", trnNumber: null },
      ],
      "/api/companies/client-a/documents": [],
      "/api/companies/client-b/documents": [],
    });
    const { default: AdminDocuments } = await import("../../client/src/pages/AdminDocuments");
    await renderPage(AdminDocuments);
    await flushUntil(() => byTestId("select-client-company") !== null);

    // Act: pick client A, open upload dialog, choose a file and enter a name, then switch to client B
    await pickOption(byTestId("select-client-company"), /Alpha Trading LLC/);
    await flush();
    await click(byTestId("button-upload-client-document"));
    await flushUntil(() => byTestId("input-file-upload") !== null);

    const fileA = new File(["alpha-pdf-bytes"], "alpha-license.pdf", { type: "application/pdf" });
    const fileInput = byTestId("input-file-upload") as HTMLInputElement;
    Object.defineProperty(fileInput, "files", { value: [fileA], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(document.body.textContent).toContain("alpha-license.pdf");

    await type(byTestId("input-document-name"), "Alpha Trade License");
    await click(buttonByText(/^Cancel$/i));
    await flush();

    await pickOption(byTestId("select-client-company"), /Beta Services LLC/);
    await flush();
    await click(byTestId("button-upload-client-document"));
    await flushUntil(() => byTestId("input-document-name") !== null);

    // Assert: client A's file and name are gone, and entering a name for B cannot upload A's file
    expect(document.body.textContent).not.toContain("alpha-license.pdf");
    expect((byTestId("input-document-name") as HTMLInputElement).value).toBe("");
    expect((byTestId("input-file-upload") as HTMLInputElement).files?.length ?? 0).toBe(0);

    await type(byTestId("input-document-name"), "Beta Trade License");
    const submitBtn = byTestId("button-submit-upload") as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
    await click(submitBtn);
    await flush();
    expect(apiCalls("POST")).toHaveLength(0);
  });

  it("reset form state when the client changes — FirmComms clears body, subject and template", async () => {
    // Arrange
    setFixtures({
      "/api/firm/clients": [
        {
          id: "client-a",
          name: "Alpha Trading LLC",
          contactEmail: "alpha@example.test",
          contactPhone: "+971500000001",
        },
        {
          id: "client-b",
          name: "Beta Services LLC",
          contactEmail: "beta@example.test",
          contactPhone: "+971500000002",
        },
      ],
      "/api/firm/comms/templates": [
        {
          id: "tmpl-vat",
          name: "VAT Reminder",
          channel: "email",
          templateType: "vat_reminder",
          subjectTemplate: "VAT reminder for [company]",
          bodyTemplate: "Dear [company], please submit your VAT records.",
          language: "en",
          isActive: true,
        },
      ],
      "/api/firm/comms/log": { data: [], total: 0, page: 1, limit: 50 },
    });
    const { default: FirmComms } = await import("../../client/src/pages/firm/FirmComms");
    await renderPage(FirmComms);

    const composeTab = [...document.querySelectorAll('[role="tab"]')][1] as HTMLElement;
    await act(async () => {
      composeTab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
    await flush();

    // Act: select client A, apply template and type custom text, then switch to client B
    await flushUntil(() => document.querySelectorAll('[role="combobox"]').length === 2);
    const [clientCombo, templateCombo] = [...document.querySelectorAll('[role="combobox"]')];
    await pickOption(clientCombo, "Alpha Trading LLC");
    await flush();
    await pickOption(templateCombo, "VAT Reminder");
    await flush();

    const subjectInput = [...document.querySelectorAll("input")].find(
      (i) => i.type !== "email"
    ) as HTMLInputElement;
    const bodyTextarea = document.querySelector("textarea") as HTMLTextAreaElement;
    await type(bodyTextarea, "Confidential note for Alpha Trading LLC");
    expect(subjectInput.value).toContain("Alpha Trading LLC");
    expect(bodyTextarea.value).toContain("Alpha Trading LLC");

    await pickOption(clientCombo, "Beta Services LLC");
    await flush();

    // Assert: body, subject and template are cleared; recipient updated to B; sending for B carries no A text
    expect(bodyTextarea.value).toBe("");
    expect(subjectInput.value).toBe("");
    expect(templateCombo.textContent).not.toContain("VAT Reminder");
    const emailInput = document.querySelector('input[type="email"]') as HTMLInputElement;
    expect(emailInput.value).toBe("beta@example.test");

    const sendButton = [...document.querySelectorAll("button")].find(
      (b) => b.getAttribute("role") !== "tab" && b.querySelector("svg.lucide-send")
    );
    await click(sendButton ?? null);
    expect(apiCalls("POST")).toHaveLength(0);

    setResponse("/api/firm/comms/send-email", { success: true });
    await type(bodyTextarea, "Hello Beta");
    await click(sendButton ?? null);
    await flushUntil(() => apiCalls("POST").length === 1);

    const sent = apiCalls("POST")[0];
    expect(sent.url).toBe("/api/firm/comms/send-email");
    const payload = sent.body as Record<string, string>;
    expect(payload.companyId).toBe("client-b");
    expect(payload.recipientEmail).toBe("beta@example.test");
    expect(payload.body).toBe("Hello Beta");
    expect(payload.body).not.toContain("Alpha");
    expect(payload.subject).not.toContain("Alpha");
  });

  it("reset form state when the client changes — EmailIntakeCompletenessTab ignores late response", async () => {
    // Arrange
    const clients = [
      { id: "client-a", name: "Alpha Trading LLC" },
      { id: "client-b", name: "Beta Services LLC" },
    ];
    const alphaResult = {
      summary: {
        totalLines: 4,
        matchedLines: 3,
        unmatchedLines: 1,
        coverageRatio: 0.75,
        unmatchedOutflowValue: 1250,
        unmatchedInflowValue: 0,
        gapCount: 1,
      },
      gaps: [
        {
          bankTransactionId: "tx-alpha-1",
          date: "2026-01-10",
          amount: 1250,
          direction: "outflow" as const,
          kind: "missing_purchase_evidence" as const,
          description: "Alpha Supplier Wire 1250",
        },
      ],
    };
    const betaResult = {
      summary: {
        totalLines: 2,
        matchedLines: 1,
        unmatchedLines: 1,
        coverageRatio: 0.5,
        unmatchedOutflowValue: 500,
        unmatchedInflowValue: 0,
        gapCount: 1,
      },
      gaps: [
        {
          bankTransactionId: "tx-beta-1",
          date: "2026-01-12",
          amount: 500,
          direction: "outflow" as const,
          kind: "missing_purchase_evidence" as const,
          description: "Beta Office Rent 500",
        },
      ],
    };
    const deferredA = createDeferred<typeof alphaResult>();
    setGetHandler((url) => {
      if (url.includes("/completeness/client-a")) return deferredA.promise;
      if (url.includes("/completeness/client-b")) return Promise.resolve(betaResult);
      return Promise.resolve([]);
    });

    const mod = await import("../../client/src/pages/firm/EmailIntakeCompletenessTab");
    await renderPage(mod.default, { clients });

    // Act: start check for client A, switch to client B while pending, then resolve A's response
    await pickOption(byTestId("select-completeness-client"), "Alpha Trading LLC");
    const dateButtons = [...document.querySelectorAll("button")].filter((b) =>
      b.querySelector("svg.lucide-calendar")
    );
    await pickDate(dateButtons[0], 1);
    await pickDate(dateButtons[1], 15);
    await click(buttonByText(/Run check/i));
    await flushUntil(() => apiCalls("GET").some((c) => c.url.includes("/completeness/client-a")));

    await pickOption(byTestId("select-completeness-client"), "Beta Services LLC");
    await flush();

    await act(async () => {
      deferredA.resolve(alphaResult);
    });
    await flush();

    // Assert: no client A rows appear on client B's screen
    expect(document.body.textContent).not.toContain("Alpha Supplier Wire 1250");
    expect(byTestId("button-chase")).toBeNull();

    // Same-client run and refetch keep the displayed result
    await click(buttonByText(/Run check/i));
    await flushUntil(() => document.body.textContent?.includes("Beta Office Rent 500") ?? false);
    await rerenderPage(mod.default, { clients: [...clients] });
    expect(document.body.textContent).toContain("Beta Office Rent 500");
    await click(buttonByText(/Run check/i));
    await flush();
    expect(document.body.textContent).toContain("Beta Office Rent 500");
  });

  it("reset form state when the client changes — PracticeWorkspace FilingPack clears reference", async () => {
    // Arrange
    const makePack = (trn: string) => ({
      trn: { value: trn, formatValid: true, lookupUrl: "https://tax.gov.ae" },
      submission: { note: { en: "Manual FTA filing required.", ar: "تقديم يدوي." } },
      checklist: [{ key: "vat", label: "VAT 201 reviewed", done: true }],
      exports: [{ key: "pdf", label: "VAT 201 PDF", href: null, available: false }],
      filed: null,
    });
    setFixtures({
      "/api/firm/context": {
        membership: {
          firm: { name: "NR Accounting" },
          role: "firm_owner",
          permissions: ["firm.clients.write", "firm.filings.write"],
        },
      },
      "/api/firm/clients?view=names": [
        { id: "client-a", name: "Alpha Trading LLC" },
        { id: "client-b", name: "Beta Services LLC" },
      ],
      "/api/firm/tasks": { tasks: [] },
    });
    setGetHandler((url) => {
      if (url.includes("/api/firm/clients/client-a/filing-pack")) {
        return Promise.resolve(makePack("100000000000001"));
      }
      if (url.includes("/api/firm/clients/client-b/filing-pack")) {
        return Promise.resolve(makePack("100000000000002"));
      }
      return Promise.resolve([]);
    });

    const mod = await import("../../client/src/pages/firm/PracticeWorkspace");
    await renderPage(mod.default);
    await flushUntil(() => document.body.textContent?.includes("NR Accounting") ?? false);

    const filingTab = [...document.querySelectorAll('[role="tab"]')].find((el) =>
      /Filing packs/i.test(el.textContent ?? "")
    ) as HTMLElement;
    await act(async () => {
      filingTab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
    await flush();

    // Act 1: load A's pack, type FTA reference for A, switch to B and load B's pack
    await pickOption(document.querySelector('[aria-label="Client"]'), "Alpha Trading LLC");
    const dateButtons = [...document.querySelectorAll("button")].filter((b) =>
      b.querySelector("svg.lucide-calendar")
    );
    await pickDate(dateButtons[0], 1);
    await pickDate(dateButtons[1], 15);
    await click(buttonByText(/Build filing pack/i));
    await flushUntil(() => document.querySelector("input") !== null);

    await type(document.querySelector("input"), "FTA-ALPHA-999");
    expect((document.querySelector("input") as HTMLInputElement).value).toBe("FTA-ALPHA-999");

    await pickOption(document.querySelector('[aria-label="Client"]'), "Beta Services LLC");
    await flush();
    await click(buttonByText(/Build filing pack/i));
    await flushUntil(() => document.querySelector("input") !== null);

    // Assert 1: FTA reference field is empty for client B
    expect((document.querySelector("input") as HTMLInputElement).value).toBe("");

    // Act 2: switch back to A, start Record while deferred, then switch to B before POST settles
    await pickOption(document.querySelector('[aria-label="Client"]'), "Alpha Trading LLC");
    await flush();
    await click(buttonByText(/Build filing pack/i));
    await flushUntil(() => document.querySelector("input") !== null);
    await type(document.querySelector("input"), "FTA-ALPHA-777");

    const deferredRecord = createDeferred<{ id: string }>();
    deferredMocks.postHandler = () => deferredRecord.promise;

    const getCallsBeforeRecord = apiCalls("GET").length;
    await click(buttonByText(/Record manual filing/i));
    await flushUntil(() => apiCalls("POST").length === 1);

    await pickOption(document.querySelector('[aria-label="Client"]'), "Beta Services LLC");
    await flush();

    await act(async () => {
      deferredRecord.resolve({ id: "filing-a-1" });
    });
    await flushUntil(() => apiCalls("GET").length > getCallsBeforeRecord);

    // Assert 2: POST targeted client A and onSuccess reloaded client A's pack without showing it on B
    const postCalls = apiCalls("POST");
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0].url).toBe("/api/firm/clients/client-a/filings");
    expect((postCalls[0].body as Record<string, string>).referenceNumber).toBe("FTA-ALPHA-777");

    const reloadCalls = apiCalls("GET").slice(getCallsBeforeRecord);
    expect(reloadCalls).toHaveLength(1);
    expect(reloadCalls[0].url).toContain("/api/firm/clients/client-a/filing-pack");
    expect(reloadCalls[0].url).not.toContain("client-b");
    expect(document.querySelector("input")).toBeNull();
  });
});
