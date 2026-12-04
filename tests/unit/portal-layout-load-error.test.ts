// @vitest-environment jsdom
/**
 * T-447: when the portal's bound-company query fails, PortalLayout shows the translated
 * LoadErrorState (never the raw error message) with a Retry that refetches; the revoked branch
 * is unchanged.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class ApiError extends Error {
    constructor(
      message: string,
      public status: number,
      public body?: Record<string, unknown>,
      public rawMessage: string = message
    ) {
      super(message);
    }
  }
  const apiRequest = vi.fn();
  const portalQuery = (path: string, selection: string | null = null) => ({
    queryKey: [path.replace(/^\/api\/client-portal\//, "portal-"), selection] as const,
    queryFn: () => apiRequest("GET", path),
  });
  return { ApiError, apiRequest, portalQuery, signOut: vi.fn(async () => undefined) };
});

vi.mock("../../client/src/lib/queryClient", () => ({
  ApiError: mocks.ApiError,
  apiRequest: mocks.apiRequest,
  portalQuery: mocks.portalQuery,
  queryClient: new (class {})(),
}));
vi.mock("../../client/src/hooks/useSessionActions", () => ({
  useSessionActions: () => ({ signOut: mocks.signOut }),
}));
vi.mock("../../client/src/hooks/useCompanyPermission", () => ({
  useCompanyPermission: () => ({ can: () => true, gate: () => ({}) }),
}));

import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { PortalLayout } from "../../client/src/components/layout/PortalLayout";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(PortalLayout, null, createElement("div", null, "body"))
      )
    );
  });
  await flush();
}

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const companyCalls = () =>
  mocks.apiRequest.mock.calls.filter((c) => String(c[1]).endsWith("/company")).length;

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  (globalThis as any).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (Element.prototype as any).scrollIntoView ??= () => {};
  (Element.prototype as any).hasPointerCapture ??= () => false;
});

beforeEach(() => {
  mocks.apiRequest.mockReset();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/client-portal/dashboard");
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  document.body.innerHTML = "";
});

const RAW_500 = "Internal boom 500 stack";
const RAW_FETCH = "Failed to fetch";

for (const locale of ["en", "ar"] as const) {
  describe(`T-447 portal company load error (${locale})`, () => {
    beforeEach(() => {
      useI18n.setState({ locale });
      document.documentElement.dir = locale === "ar" ? "rtl" : "ltr";
    });

    const retryLabel = locale === "ar" ? "أعد المحاولة" : "Try again";

    const cases: Array<[string, () => Error, string, string]> = [
      ["ApiError(500)", () => new mocks.ApiError(RAW_500, 500), RAW_500, "load-error-server"],
      [
        "TypeError(Failed to fetch)",
        () => new TypeError(RAW_FETCH),
        RAW_FETCH,
        "load-error-offline",
      ],
    ];

    for (const [name, makeError, raw, testId] of cases) {
      it(`${name}: no raw message, a Retry that refetches`, async () => {
        mocks.apiRequest.mockImplementation(async (_m: string, url: string) => {
          if (url.endsWith("/accounts")) return [];
          throw makeError();
        });
        await mount();
        expect(byId(testId)).toBeTruthy();
        expect(container.textContent).not.toContain(raw);
        const retry = [...container.querySelectorAll("button")].find(
          (b) => b.textContent?.trim() === retryLabel
        );
        expect(retry).toBeTruthy();
        const before = companyCalls();
        await act(async () => {
          retry!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        await flush();
        expect(companyCalls()).toBeGreaterThan(before);
      });
    }

    it("the revoked branch still renders the removed page", async () => {
      mocks.apiRequest.mockImplementation(async (_m: string, url: string) => {
        if (url.endsWith("/accounts")) return [];
        throw new mocks.ApiError("removed", 403, { code: "PORTAL_ACCESS_REVOKED" });
      });
      await mount();
      expect(byId("portal-access-removed")).toBeTruthy();
      expect(byId("load-error-forbidden")).toBeNull();
    });
  });
}
