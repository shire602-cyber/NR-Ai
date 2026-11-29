// @vitest-environment jsdom
/**
 * T-094: the journal entry header puts status Badges (<div>) in the PageHeader description; React
 * must not log validateDOMNesting (<div> inside <p>) when it renders.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import {
  COMPANY_ID,
  flushUntil,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale } from "../../client/src/lib/i18n";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());
vi.mock("wouter", async (orig) => ({
  ...(await orig<typeof import("wouter")>()),
  useParams: () => ({ id: "j1" }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENTRY = {
  id: "j1",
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
  reversedByEntryId: null,
  reversalOf: null,
  reversedByEntry: null,
  reversalOfEntry: null,
  createdAt: "2026-03-01T00:00:00Z",
  lines: [],
};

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
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as any;
}, 90_000);
afterEach(async () => {
  await unmountPage();
  resetHarness();
  vi.restoreAllMocks();
});

describe("T-094 journal entry header nesting", () => {
  it("renders the status badge without a validateDOMNesting error", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    setFixtures({ "/api/journal/j1": ENTRY });
    const Page = (await import("../../client/src/pages/JournalEntryDetail")).default;
    await renderPage(Page);
    await flushUntil(() => document.body.textContent?.includes("JE-1") === true);
    const nesting = errors.mock.calls.filter((c) => String(c[0]).includes("validateDOMNesting"));
    expect(nesting).toEqual([]);
    expect(document.querySelector("header p div")).toBeNull();
  });

  it("PageHeader keeps a <p> for string descriptions", async () => {
    const { PageHeader } = await import("../../client/src/components/ui/page-header");
    const html = renderToString(createElement(PageHeader, { title: "T", description: "Plain" }));
    expect(html).toContain("<p");
    const nodeHtml = renderToString(
      createElement(PageHeader, { title: "T", description: createElement("div", null, "x") })
    );
    expect(nodeHtml).not.toMatch(/<p[^>]*>\s*<div/);
  });
});
