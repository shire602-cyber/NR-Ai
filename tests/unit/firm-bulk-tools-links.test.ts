// @vitest-environment jsdom
/** T-914: /firm/bulk is reachable from the Practice nav strip and the Practice work page. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { renderPage, unmountPage } from "./helpers/form-harness";
import { loadLocale, t as catalogs } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";
import { PracticeNav } from "../../client/src/components/firm/PracticeNav";
import PracticeWorkspace from "../../client/src/pages/firm/PracticeWorkspace";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const defaults = queryClient.getDefaultOptions();

beforeAll(async () => {
  HTMLElement.prototype.scrollIntoView = vi.fn();
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(() => {
  queryClient.setDefaultOptions({
    ...defaults,
    queries: {
      ...defaults.queries,
      retry: false,
      queryFn: async ({ queryKey: [path] }) => {
        if (path === "/api/firm/context") {
          return { membership: { firm: { name: "F" }, role: "firm_owner", permissions: [] } };
        }
        return [];
      },
    },
  });
});

afterEach(async () => {
  await unmountPage();
  queryClient.clear();
  queryClient.setDefaultOptions(defaults);
});

function bulkLink(): HTMLAnchorElement | null {
  return document.querySelector<HTMLAnchorElement>('a[href="/firm/bulk"]');
}

describe("T-914 Bulk tools links", () => {
  it("the Practice nav strip links Bulk tools", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(PracticeNav))
      );
    });
    expect(bulkLink()?.textContent).toBe(catalogs.en["shell.nav.bulkTools"]);
    act(() => root.unmount());
    host.remove();
  });

  it("the Practice work page links Bulk tools", async () => {
    await renderPage(PracticeWorkspace);
    expect(bulkLink()?.textContent).toBe(catalogs.en["shell.nav.bulkTools"]);
  });
});
