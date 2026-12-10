// @vitest-environment jsdom
/**
 * T-1040: Journal list cursor paging and drafts-view full-page draining.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import {
  COMPANY_ID,
  apiCalls,
  buttonByText,
  byTestId,
  click,
  flush,
  flushUntil,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setGetHandler,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());
vi.mock("../../client/src/hooks/useSubscription", () => ({
  useSubscription: () => ({
    subscription: null,
    usage: null,
    limits: null,
    tierName: "enterprise",
    isFreeTier: false,
    canAccess: () => true,
    getRequiredTier: () => "starter",
    isLoading: false,
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE_PATH = `/api/companies/${COMPANY_ID}/journal`;
const POSTED_1 = {
  id: "j1",
  entryNumber: "JE-0001",
  date: "2026-12-01",
  status: "posted",
  lifecycleStatus: "posted",
  lines: [],
};
const POSTED_2 = {
  id: "j2",
  entryNumber: "JE-0002",
  date: "2026-12-02",
  status: "posted",
  lifecycleStatus: "posted",
  lines: [],
};
const POSTED_3 = {
  id: "j3",
  entryNumber: "JE-0003",
  date: "2026-12-03",
  status: "posted",
  lifecycleStatus: "posted",
  lines: [],
};
const DRAFT_1 = {
  id: "d1",
  entryNumber: "JE-0004",
  date: "2026-12-04",
  status: "draft",
  lifecycleStatus: "draft",
  lines: [],
};
const DRAFT_2 = {
  id: "d2",
  entryNumber: "JE-0005",
  date: "2026-12-05",
  status: "draft",
  lifecycleStatus: "draft",
  lines: [],
};

function journalGets() {
  return apiCalls("GET").filter((c) => c.url.split("?")[0] === BASE_PATH);
}

function queryParamsOf(url: string) {
  return new URL(url, "http://localhost").searchParams;
}

beforeAll(async () => {
  await loadLocale("en");
  await loadLocale("ar");
  (globalThis as any).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as any;
});

beforeEach(() => {
  resetHarness();
  queryClient.clear();
  useI18n.setState({ locale: "en" });
  window.history.replaceState({}, "", "/journal");
});

afterEach(async () => {
  await unmountPage();
  setGetHandler(null);
  window.history.replaceState({}, "", "/");
});

describe("journal cursor paging (T-1040)", { timeout: 60_000 }, () => {
  it("sends limit=50 and no cursor on the first request", async () => {
    setGetHandler((url, opts) => {
      if (url.split("?")[0] !== BASE_PATH) return [];
      opts?.onResponseHeaders?.(new Headers());
      return [POSTED_1];
    });

    const { default: Journal } = await import("../../client/src/pages/Journal");
    await renderPage(Journal);
    await flushUntil(() => !!byTestId("journal-row-j1"));

    const gets = journalGets();
    expect(gets).toHaveLength(1);
    const params = queryParamsOf(gets[0].url);
    expect(params.get("limit")).toBe("50");
    expect(params.has("cursor")).toBe(false);
    expect(byTestId("button-journal-load-more")).toBeFalsy();
    expect(byTestId("journal-loaded-count")).toBeFalsy();
  });

  it("loads the next cursor page on Load more, appends rows, and hides the button when exhausted", async () => {
    let resolvePage2!: (rows: unknown[]) => void;
    const page2Promise = new Promise<unknown[]>((resolve) => {
      resolvePage2 = resolve;
    });

    setGetHandler(async (url, opts) => {
      if (url.split("?")[0] !== BASE_PATH) return [];
      const cursor = queryParamsOf(url).get("cursor");
      if (!cursor) {
        opts?.onResponseHeaders?.(new Headers({ "X-Next-Cursor": "cur-page-2" }));
        return [POSTED_1, POSTED_2];
      }
      const rows = await page2Promise;
      opts?.onResponseHeaders?.(new Headers());
      return rows;
    });

    const { default: Journal } = await import("../../client/src/pages/Journal");
    await renderPage(Journal);
    await flushUntil(() => !!byTestId("journal-row-j2") && !!byTestId("button-journal-load-more"));

    expect(byTestId("journal-row-j1")).toBeTruthy();
    expect(byTestId("journal-row-j2")).toBeTruthy();
    expect(byTestId("journal-row-j3")).toBeFalsy();
    expect(byTestId("journal-loaded-count")?.textContent).toContain("2");

    const loadMoreBtn = byTestId("button-journal-load-more") as HTMLButtonElement;
    expect(loadMoreBtn.disabled).toBe(false);
    expect(loadMoreBtn.textContent).toBe("Load more");

    await click(loadMoreBtn);
    const loadingBtn = byTestId("button-journal-load-more") as HTMLButtonElement;
    expect(loadingBtn.disabled).toBe(true);
    expect(loadingBtn.textContent).toBe("Loading more");

    await act(async () => {
      resolvePage2([POSTED_3]);
    });
    await flushUntil(() => !!byTestId("journal-row-j3"));

    const renderedIds = [...document.querySelectorAll('[data-testid^="journal-row-"]')].map((el) =>
      el.getAttribute("data-testid")
    );
    expect(renderedIds).toEqual(["journal-row-j1", "journal-row-j2", "journal-row-j3"]);
    expect(byTestId("button-journal-load-more")).toBeFalsy();
    expect(byTestId("journal-loaded-count")).toBeFalsy();

    const gets = journalGets();
    expect(gets).toHaveLength(2);
    expect(queryParamsOf(gets[0].url).get("limit")).toBe("50");
    expect(queryParamsOf(gets[0].url).has("cursor")).toBe(false);
    expect(queryParamsOf(gets[1].url).get("limit")).toBe("50");
    expect(queryParamsOf(gets[1].url).get("cursor")).toBe("cur-page-2");
  });

  it("drains remaining pages in drafts view before showing any rows or empty state, then shows drafts from page 2", async () => {
    let resolvePage2!: (rows: unknown[]) => void;
    const page2Promise = new Promise<unknown[]>((resolve) => {
      resolvePage2 = resolve;
    });

    setGetHandler(async (url, opts) => {
      if (url.split("?")[0] !== BASE_PATH) return [];
      const cursor = queryParamsOf(url).get("cursor");
      if (!cursor) {
        opts?.onResponseHeaders?.(new Headers({ "X-Next-Cursor": "cur-drafts-2" }));
        return [POSTED_1, DRAFT_1];
      }
      const rows = await page2Promise;
      opts?.onResponseHeaders?.(new Headers());
      return rows;
    });

    window.history.replaceState({}, "", "/journal?status=draft");
    const { default: Journal } = await import("../../client/src/pages/Journal");
    await renderPage(Journal);
    await flushUntil(() => journalGets().length === 2);

    // While page 2 is still in flight, neither page 1's draft row nor the empty copy may show.
    expect(byTestId("journal-table")).toBeFalsy();
    expect(byTestId("journal-row-d1")).toBeFalsy();
    expect(byTestId("empty-state-journal")).toBeFalsy();
    expect(queryParamsOf(journalGets()[1].url).get("cursor")).toBe("cur-drafts-2");

    await act(async () => {
      resolvePage2([DRAFT_2]);
    });
    await flushUntil(() => !!byTestId("journal-row-d2"));

    expect(byTestId("journal-row-d1")).toBeTruthy();
    expect(byTestId("journal-row-d2")).toBeTruthy();
    expect(byTestId("journal-row-j1")).toBeFalsy();
    expect(byTestId("empty-state-journal")).toBeFalsy();
    expect(byTestId("button-journal-load-more")).toBeFalsy();
  });

  it("shows drafts from page 2 when page 1 has only posted entries (never flashes No draft entries)", async () => {
    let resolvePage2!: (rows: unknown[]) => void;
    const page2Promise = new Promise<unknown[]>((resolve) => {
      resolvePage2 = resolve;
    });

    setGetHandler(async (url, opts) => {
      if (url.split("?")[0] !== BASE_PATH) return [];
      const cursor = queryParamsOf(url).get("cursor");
      if (!cursor) {
        opts?.onResponseHeaders?.(new Headers({ "X-Next-Cursor": "cur-only-posted" }));
        return [POSTED_1];
      }
      const rows = await page2Promise;
      opts?.onResponseHeaders?.(new Headers());
      return rows;
    });

    window.history.replaceState({}, "", "/journal?status=draft");
    const { default: Journal } = await import("../../client/src/pages/Journal");
    await renderPage(Journal);
    await flushUntil(() => journalGets().length === 2);

    expect(byTestId("empty-state-journal")).toBeFalsy();
    expect(document.body.textContent ?? "").not.toContain("No draft entries");

    await act(async () => {
      resolvePage2([DRAFT_2]);
    });
    await flushUntil(() => !!byTestId("journal-row-d2"));

    expect(byTestId("journal-row-d2")).toBeTruthy();
    expect(byTestId("empty-state-journal")).toBeFalsy();
  });

  it("shows a retryable error, not the empty copy, when a next page fails in drafts view and recovers on Retry", async () => {
    let page2Attempts = 0;
    setGetHandler((url, opts) => {
      if (url.split("?")[0] !== BASE_PATH) return [];
      const cursor = queryParamsOf(url).get("cursor");
      if (!cursor) {
        opts?.onResponseHeaders?.(new Headers({ "X-Next-Cursor": "cur-fail-2" }));
        return [POSTED_1];
      }
      page2Attempts += 1;
      if (page2Attempts === 1) {
        throw new Error("Failed to fetch page 2");
      }
      opts?.onResponseHeaders?.(new Headers());
      return [DRAFT_2];
    });

    window.history.replaceState({}, "", "/journal?status=draft");
    const { default: Journal } = await import("../../client/src/pages/Journal");
    await renderPage(Journal);
    await flushUntil(() => !!byTestId("journal-load-error"));

    expect(byTestId("journal-load-error")).toBeTruthy();
    expect(byTestId("empty-state-journal")).toBeFalsy();
    expect(byTestId("journal-table")).toBeFalsy();
    expect(byTestId("journal-refresh-error")).toBeFalsy();

    const retryButton = () => {
      const err = byTestId("journal-load-error");
      return err ? buttonByText(/^Try again$/i, err) : null;
    };
    await flushUntil(() => !!retryButton());
    await click(retryButton());
    await flush();
    await flushUntil(() => !!byTestId("journal-row-d2"));

    expect(page2Attempts).toBe(2);
    expect(byTestId("journal-row-d2")).toBeTruthy();
    expect(byTestId("journal-load-error")).toBeFalsy();
    expect(byTestId("empty-state-journal")).toBeFalsy();
  });

  it("disables Load more during an in-flight post refetch and does not cancel the refetch", async () => {
    let page1Calls = 0;
    let refetchAborted = false;
    let resolveRefetch!: (rows: unknown[]) => void;
    const refetchPromise = new Promise<unknown[]>((resolve) => {
      resolveRefetch = resolve;
    });

    setGetHandler(async (url, opts) => {
      if (url.split("?")[0] !== BASE_PATH) return [];
      const cursor = queryParamsOf(url).get("cursor");
      if (!cursor) {
        page1Calls += 1;
        if (page1Calls === 1) {
          opts?.onResponseHeaders?.(new Headers({ "X-Next-Cursor": "cur-after-post" }));
          return [DRAFT_1];
        }
        opts?.signal?.addEventListener("abort", () => {
          refetchAborted = true;
        });
        const rows = await refetchPromise;
        opts?.onResponseHeaders?.(new Headers({ "X-Next-Cursor": "cur-after-post" }));
        return rows;
      }
      opts?.onResponseHeaders?.(new Headers());
      return [POSTED_2];
    });

    const { default: Journal } = await import("../../client/src/pages/Journal");
    await renderPage(Journal);
    await flushUntil(
      () => !!byTestId("button-post-journal-d1") && !!byTestId("button-journal-load-more")
    );

    expect((byTestId("button-journal-load-more") as HTMLButtonElement).disabled).toBe(false);

    // Posting triggers invalidateQueries on the journal prefix, starting a refetch of page 1.
    await click(byTestId("button-post-journal-d1"));
    await flushUntil(() => page1Calls === 2);

    const loadMoreBtn = byTestId("button-journal-load-more") as HTMLButtonElement;
    expect(loadMoreBtn.disabled).toBe(true);

    // Attempting to load more while the refetch is running must not cancel or start a cursor fetch.
    await click(loadMoreBtn);
    expect(refetchAborted).toBe(false);
    expect(journalGets()).toHaveLength(2);

    await act(async () => {
      resolveRefetch([{ ...DRAFT_1, status: "posted", lifecycleStatus: "posted" }]);
    });
    await flushUntil(() => !byTestId("button-post-journal-d1"));

    expect(refetchAborted).toBe(false);
    expect(byTestId("journal-row-d1")?.textContent).toContain("Posted");
    expect((byTestId("button-journal-load-more") as HTMLButtonElement).disabled).toBe(false);
  });

  it("requests limit=1000 with no cursor in drafts view while keeping limit=50 in the normal view", async () => {
    setGetHandler((url, opts) => {
      if (url.split("?")[0] !== BASE_PATH) return [];
      opts?.onResponseHeaders?.(new Headers());
      return [POSTED_1, DRAFT_1];
    });

    const { default: Journal } = await import("../../client/src/pages/Journal");

    window.history.replaceState({}, "", "/journal?status=draft");
    await renderPage(Journal);
    await flushUntil(() => !!byTestId("journal-row-d1"));

    const draftGets = journalGets();
    expect(draftGets).toHaveLength(1);
    expect(queryParamsOf(draftGets[0].url).get("limit")).toBe("1000");
    expect(queryParamsOf(draftGets[0].url).has("cursor")).toBe(false);

    await unmountPage();
    resetHarness();
    queryClient.clear();
    setGetHandler((url, opts) => {
      if (url.split("?")[0] !== BASE_PATH) return [];
      opts?.onResponseHeaders?.(new Headers());
      return [POSTED_1, DRAFT_1];
    });

    window.history.replaceState({}, "", "/journal");
    await renderPage(Journal);
    await flushUntil(() => !!byTestId("journal-row-j1"));

    const normalGets = journalGets();
    expect(normalGets).toHaveLength(1);
    expect(queryParamsOf(normalGets[0].url).get("limit")).toBe("50");
    expect(queryParamsOf(normalGets[0].url).has("cursor")).toBe(false);
  });

  it("renders an entry id once when the same entry appears on two pages", async () => {
    setGetHandler((url, opts) => {
      if (url.split("?")[0] !== BASE_PATH) return [];
      const cursor = queryParamsOf(url).get("cursor");
      if (!cursor) {
        opts?.onResponseHeaders?.(new Headers({ "X-Next-Cursor": "cur-dup-2" }));
        return [POSTED_1, { ...POSTED_2, memo: "First page copy" }];
      }
      opts?.onResponseHeaders?.(new Headers({ "X-Next-Cursor": "cur-dup-3" }));
      return [{ ...POSTED_2, memo: "Shifted duplicate copy" }, POSTED_3];
    });

    const { default: Journal } = await import("../../client/src/pages/Journal");
    await renderPage(Journal);
    await flushUntil(() => !!byTestId("journal-row-j2") && !!byTestId("button-journal-load-more"));

    await click(byTestId("button-journal-load-more"));
    await flushUntil(() => !!byTestId("journal-row-j3"));

    const renderedIds = [...document.querySelectorAll('[data-testid^="journal-row-"]')].map((el) =>
      el.getAttribute("data-testid")
    );
    expect(renderedIds).toEqual(["journal-row-j1", "journal-row-j2", "journal-row-j3"]);
    expect(document.querySelectorAll('[data-testid="journal-row-j2"]')).toHaveLength(1);
    expect(byTestId("journal-row-j2")?.textContent).toContain("First page copy");
    expect(byTestId("journal-row-j2")?.textContent).not.toContain("Shifted duplicate copy");
    expect(byTestId("journal-loaded-count")?.textContent).toContain("3");
  });

  it("shows the blocking error with Retry (not the refresh banner or empty copy) when a drafts background refetch fails before all pages are in", async () => {
    let page1Calls = 0;
    let page2Calls = 0;

    setGetHandler((url, opts) => {
      if (url.split("?")[0] !== BASE_PATH) return [];
      const cursor = queryParamsOf(url).get("cursor");
      if (!cursor) {
        page1Calls += 1;
        if (page1Calls === 2) {
          throw new Error("Background refetch failed");
        }
        opts?.onResponseHeaders?.(new Headers({ "X-Next-Cursor": "cur-drafts-bg" }));
        return [POSTED_1];
      }
      page2Calls += 1;
      if (page2Calls === 1) {
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => {
            reject(new Error("Aborted"));
          });
        });
      }
      opts?.onResponseHeaders?.(new Headers());
      return [DRAFT_2];
    });

    window.history.replaceState({}, "", "/journal?status=draft");
    const { default: Journal } = await import("../../client/src/pages/Journal");
    await renderPage(Journal);
    await flushUntil(() => page1Calls === 1 && page2Calls === 1);

    // Trigger a background refetch before page 2 completes, and have it fail.
    await act(async () => {
      await queryClient
        .refetchQueries({ queryKey: ["/api/companies", COMPANY_ID, "journal"] })
        .catch(() => undefined);
    });
    await flush();

    expect(page1Calls).toBe(2);
    expect(byTestId("journal-load-error")).toBeTruthy();
    expect(byTestId("journal-refresh-error")).toBeFalsy();
    expect(byTestId("empty-state-journal")).toBeFalsy();
    expect(document.body.textContent ?? "").not.toContain("No draft entries");
    expect(byTestId("journal-table")).toBeFalsy();

    const retryButton = () => {
      const err = byTestId("journal-load-error");
      return err ? buttonByText(/^Try again$/i, err) : null;
    };
    await flushUntil(() => !!retryButton());
    await click(retryButton());
    await flushUntil(() => !!byTestId("journal-row-d2"));

    expect(page1Calls).toBe(3);
    expect(page2Calls).toBe(2);
    expect(byTestId("journal-row-d2")).toBeTruthy();
    expect(byTestId("journal-load-error")).toBeFalsy();
    expect(byTestId("journal-refresh-error")).toBeFalsy();
    expect(byTestId("empty-state-journal")).toBeFalsy();
  });
});
