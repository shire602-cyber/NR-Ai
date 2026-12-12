// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import {
  byTestId,
  flush,
  flushUntil,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  pickOption,
  renderPage,
  resetHarness,
  setFixtures,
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

const intakeClients = [
  { id: "client-a", name: "Alpha Trading LLC" },
  { id: "client-b", name: "Beta Services LLC" },
];

describe("reset form state when the client changes — sender mapping", () => {
  it("reset form state when the client changes — EmailIntake keeps the sender address typed before the first client pick", async () => {
    // Arrange
    setFixtures({
      "/api/firm/email-intake/sources": [],
      "/api/firm/clients": intakeClients,
    });
    const { default: EmailIntake } = await import("../../client/src/pages/firm/EmailIntake");
    await renderPage(EmailIntake);
    await flushUntil(() => byTestId("input-sender-email") !== null);

    // Act
    await type(byTestId("input-sender-email"), "ops@alpha.test");
    await pickOption(byTestId("select-client"), "Alpha Trading LLC");
    await flush();

    // Assert
    expect((byTestId("input-sender-email") as HTMLInputElement).value).toBe("ops@alpha.test");
  });

  it("reset form state when the client changes — EmailIntake clears A's sender address and label on a switch to B", async () => {
    // Arrange
    setFixtures({
      "/api/firm/email-intake/sources": [],
      "/api/firm/clients": intakeClients,
    });
    const { default: EmailIntake } = await import("../../client/src/pages/firm/EmailIntake");
    await renderPage(EmailIntake);
    await flushUntil(() => byTestId("input-sender-email") !== null);

    // Act: A's sender and label, then switch to B
    await pickOption(byTestId("select-client"), "Alpha Trading LLC");
    await flush();
    await type(byTestId("input-sender-email"), "ops@alpha.test");
    const labelInput = byTestId("input-sender-email")
      ?.closest("div")
      ?.parentElement?.querySelectorAll("input")[1] as HTMLInputElement;
    await type(labelInput, "Alpha billing");
    await pickOption(byTestId("select-client"), "Beta Services LLC");
    await flush();

    // Assert: nothing of A's remains for B
    expect((byTestId("input-sender-email") as HTMLInputElement).value).toBe("");
    expect(labelInput.value).toBe("");
  });
});
