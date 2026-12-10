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

const makePack = (trn: string) => ({
  trn: { value: trn, formatValid: true, lookupUrl: "https://tax.gov.ae" },
  submission: { note: { en: "Manual FTA filing required.", ar: "تقديم يدوي." } },
  checklist: [{ key: "vat", label: "VAT 201 reviewed", done: true }],
  exports: [{ key: "pdf", label: "VAT 201 PDF", href: null, available: false }],
  filed: null,
});

const firmClients = [
  { id: "client-a", name: "Alpha Trading LLC" },
  { id: "client-b", name: "Beta Services LLC" },
];

async function openPracticeTab(label: RegExp) {
  const mod = await import("../../client/src/pages/firm/PracticeWorkspace");
  await renderPage(mod.default);
  await flushUntil(() => document.body.textContent?.includes("NR Accounting") ?? false);
  const tab = [...document.querySelectorAll('[role="tab"]')].find((el) =>
    label.test(el.textContent ?? "")
  ) as HTMLElement;
  await act(async () => {
    tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  });
  await flush();
}

const practiceFixtures = {
  "/api/firm/context": {
    membership: {
      firm: { name: "NR Accounting" },
      role: "firm_owner",
      permissions: ["firm.clients.write", "firm.filings.write"],
    },
  },
  "/api/firm/clients?view=names": firmClients,
  "/api/firm/clients": firmClients,
  "/api/firm/tasks": { tasks: [] },
  "/api/firm/wip": { clients: [] },
};

describe("reset form state when the client changes — follow-up", () => {
  it("reset form state when the client changes — TimeTab clears entry text, rate and minutes", async () => {
    // Arrange
    setFixtures(practiceFixtures);
    setGetHandler(() => Promise.resolve([]));
    await openPracticeTab(/Time/i);

    // Act: type before any client (kept on first pick), pick A, enter values, switch to B
    const [minutesInput, rateInput, descInput] = [...document.querySelectorAll("input")];
    await type(descInput, "Before any client");
    await pickOption(document.querySelector('[aria-label="Client"]'), "Alpha Trading LLC");
    await flush();
    expect((descInput as HTMLInputElement).value).toBe("Before any client");

    await type(descInput, "Alpha audit work");
    await type(rateInput, "300");
    await type(minutesInput, "90");
    await pickOption(document.querySelector('[aria-label="Client"]'), "Beta Services LLC");
    await flush();

    // Assert: A's text, rate and minutes are gone for B
    expect((descInput as HTMLInputElement).value).toBe("");
    expect((rateInput as HTMLInputElement).value).toBe("");
    expect((minutesInput as HTMLInputElement).value).toBe("60");
  });

  it("reset form state when the client changes — LettersTab clears title and fee", async () => {
    // Arrange
    setFixtures(practiceFixtures);
    setGetHandler(() => Promise.resolve({ letters: [] }));
    await openPracticeTab(/Engagement letters/i);

    // Act
    await pickOption(document.querySelector('[aria-label="Client"]'), "Alpha Trading LLC");
    await flush();
    const [titleInput, feeInput] = [...document.querySelectorAll("input")];
    await type(titleInput, "Alpha engagement");
    await type(feeInput, "5000");
    await pickOption(document.querySelector('[aria-label="Client"]'), "Beta Services LLC");
    await flush();

    // Assert: the form may remount while B's letters load, so read the inputs again
    const [titleAfter, feeAfter] = [...document.querySelectorAll("input")];
    expect((titleAfter as HTMLInputElement).value).toBe("");
    expect((feeAfter as HTMLInputElement).value).toBe("");
  });

  it("reset form state when the client changes — FilingPack clears the FTA reference when the period changes", async () => {
    // Arrange
    setFixtures(practiceFixtures);
    setGetHandler((url) =>
      Promise.resolve(
        url.includes("/api/firm/clients/client-a/filing-pack") ? makePack("100000000000001") : []
      )
    );
    await openPracticeTab(/Filing packs/i);

    // Act: load A's pack for one period, type a reference, change the period, load again
    await pickOption(document.querySelector('[aria-label="Client"]'), "Alpha Trading LLC");
    const dateButtons = () =>
      [...document.querySelectorAll("button")].filter((b) =>
        b.querySelector("svg.lucide-calendar")
      );
    await pickDate(dateButtons()[0], 1);
    await pickDate(dateButtons()[1], 15);
    await click(buttonByText(/Build filing pack/i));
    await flushUntil(() => document.querySelector("input") !== null);
    await type(document.querySelector("input"), "FTA-ALPHA-999");

    await pickDate(dateButtons()[1], 20);
    await click(buttonByText(/Build filing pack/i));
    await flushUntil(() => document.querySelector("input") !== null);

    // Assert
    expect((document.querySelector("input") as HTMLInputElement).value).toBe("");
  });

  it("reset form state when the client changes — FilingPack keeps B's pack when A's Record succeeds late", async () => {
    // Arrange
    setFixtures(practiceFixtures);
    setGetHandler((url) => {
      if (url.includes("/api/firm/clients/client-a/filing-pack")) {
        return Promise.resolve(makePack("100000000000001"));
      }
      if (url.includes("/api/firm/clients/client-b/filing-pack")) {
        return Promise.resolve(makePack("100000000000002"));
      }
      return Promise.resolve([]);
    });
    await openPracticeTab(/Filing packs/i);

    // Act: A's pack and a Record for A that stays pending
    await pickOption(document.querySelector('[aria-label="Client"]'), "Alpha Trading LLC");
    const dateButtons = () =>
      [...document.querySelectorAll("button")].filter((b) =>
        b.querySelector("svg.lucide-calendar")
      );
    await pickDate(dateButtons()[0], 1);
    await pickDate(dateButtons()[1], 15);
    await click(buttonByText(/Build filing pack/i));
    await flushUntil(() => document.querySelector("input") !== null);
    await type(document.querySelector("input"), "FTA-ALPHA-777");

    const deferredRecord = createDeferred<{ id: string }>();
    deferredMocks.postHandler = () => deferredRecord.promise;
    await click(buttonByText(/Record manual filing/i));
    await flushUntil(() => apiCalls("POST").length === 1);

    // Act: B's pack is loaded, then A's Record succeeds
    await pickOption(document.querySelector('[aria-label="Client"]'), "Beta Services LLC");
    await flush();
    await pickDate(dateButtons()[0], 1);
    await pickDate(dateButtons()[1], 15);
    await click(buttonByText(/Build filing pack/i));
    await flushUntil(() => document.body.textContent?.includes("100000000000002") ?? false);

    await act(async () => {
      deferredRecord.resolve({ id: "filing-a-1" });
    });
    await flush();

    // Assert: B's pack stays on screen and A's reload did not replace it
    expect(apiCalls("POST")[0].url).toBe("/api/firm/clients/client-a/filings");
    expect(document.body.textContent).toContain("100000000000002");
    expect(document.body.textContent).not.toContain("100000000000001");
  });

  it("reset form state when the client changes — FirmComms keeps text typed before the first client pick", async () => {
    // Arrange
    setFixtures({
      "/api/firm/clients": [
        {
          id: "client-a",
          name: "Alpha Trading LLC",
          contactEmail: "alpha@example.test",
          contactPhone: null,
        },
      ],
      "/api/firm/comms/templates": [],
      "/api/firm/comms/log": { data: [], total: 0, page: 1, limit: 50 },
    });
    const { default: FirmComms } = await import("../../client/src/pages/firm/FirmComms");
    await renderPage(FirmComms);
    const composeTab = [...document.querySelectorAll('[role="tab"]')][1] as HTMLElement;
    await act(async () => {
      composeTab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
    await flushUntil(() => document.querySelectorAll('[role="combobox"]').length >= 1);

    // Act
    const bodyTextarea = document.querySelector("textarea") as HTMLTextAreaElement;
    await type(bodyTextarea, "Typed before a client");
    const [clientCombo] = [...document.querySelectorAll('[role="combobox"]')];
    await pickOption(clientCombo, "Alpha Trading LLC");
    await flush();

    // Assert
    expect(bodyTextarea.value).toBe("Typed before a client");
  });

  it("reset form state when the client changes — FirmComms: A's late send does not clear B's draft", async () => {
    // Arrange
    setFixtures({
      "/api/firm/clients": [
        {
          id: "client-a",
          name: "Alpha Trading LLC",
          contactEmail: "alpha@example.test",
          contactPhone: null,
        },
        {
          id: "client-b",
          name: "Beta Services LLC",
          contactEmail: "beta@example.test",
          contactPhone: null,
        },
      ],
      "/api/firm/comms/templates": [],
      "/api/firm/comms/log": { data: [], total: 0, page: 1, limit: 50 },
    });
    const { default: FirmComms } = await import("../../client/src/pages/firm/FirmComms");
    await renderPage(FirmComms);
    const composeTab = [...document.querySelectorAll('[role="tab"]')][1] as HTMLElement;
    await act(async () => {
      composeTab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
    await flushUntil(() => document.querySelectorAll('[role="combobox"]').length >= 1);
    const bodyTextarea = document.querySelector("textarea") as HTMLTextAreaElement;
    const [clientCombo] = [...document.querySelectorAll('[role="combobox"]')];
    await pickOption(clientCombo, "Alpha Trading LLC");
    await flush();
    await type(bodyTextarea, "Alpha note");

    const deferredSend = createDeferred<{ success: boolean }>();
    deferredMocks.postHandler = () => deferredSend.promise;
    setResponse("/api/firm/comms/send-email", { success: true });
    const sendButton = [...document.querySelectorAll("button")].find(
      (b) => b.getAttribute("role") !== "tab" && b.querySelector("svg.lucide-send")
    );
    await click(sendButton ?? null);
    await flushUntil(() => apiCalls("POST").length === 1);

    // Act: switch to B, write B's draft, then A's send finishes
    await pickOption(clientCombo, "Beta Services LLC");
    await flush();
    await type(bodyTextarea, "Beta draft");
    await act(async () => {
      deferredSend.resolve({ success: true });
    });
    await flush();

    // Assert
    expect(bodyTextarea.value).toBe("Beta draft");
  });

  it("reset form state when the client changes — AdminDocuments: A's late upload does not clear B's draft", async () => {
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
    await pickOption(byTestId("select-client-company"), /Alpha Trading LLC/);
    await flush();
    await click(byTestId("button-upload-client-document"));
    await flushUntil(() => byTestId("input-file-upload") !== null);
    const fileA = new File(["alpha-pdf-bytes"], "alpha-license.pdf", { type: "application/pdf" });
    Object.defineProperty(byTestId("input-file-upload"), "files", {
      value: [fileA],
      configurable: true,
    });
    await act(async () => {
      byTestId("input-file-upload")?.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await type(byTestId("input-document-name"), "Alpha Trade License");

    const deferredUpload = createDeferred<unknown>();
    deferredMocks.postHandler = () => deferredUpload.promise;
    await click(byTestId("button-submit-upload"));
    await flushUntil(() => apiCalls("POST").length === 1);

    // Act: close the dialog while A's upload is in flight, start B's draft, then A's upload finishes
    await click(buttonByText(/^Cancel$/i));
    await flush();
    await pickOption(byTestId("select-client-company"), /Beta Services LLC/);
    await flush();
    await click(byTestId("button-upload-client-document"));
    await flushUntil(() => byTestId("input-document-name") !== null);
    await type(byTestId("input-document-name"), "Beta Trade License");
    await act(async () => {
      deferredUpload.resolve({ id: "doc-a" });
    });
    await flush();

    // Assert: B's draft name is still on screen
    expect(byTestId("input-document-name")).not.toBeNull();
    expect((byTestId("input-document-name") as HTMLInputElement).value).toBe("Beta Trade License");
  });
});
