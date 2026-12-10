// @vitest-environment jsdom
/**
 * SP-FIRM02: Command Centre loads alerts only on the Alerts tab and lazy-loads
 * PracticePlanTab and FirmHealthTable out of the first firm bundle.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { loadFirmNamespaces } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";
import FirmCommandCenter from "../../client/src/pages/FirmCommandCenter";

vi.mock("../../client/src/pages/firm/PracticePlanTab", () => ({
  PracticePlanTab: () => null,
  default: () => null,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const defaults = queryClient.getDefaultOptions();

let host: HTMLDivElement | null = null;
let root: Root | null = null;

beforeAll(async () => {
  HTMLElement.prototype.scrollIntoView = vi.fn();
  await Promise.all([loadFirmNamespaces("en"), loadFirmNamespaces("ar")]);
});

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
  }
  host?.remove();
  host = null;
  root = null;
  queryClient.clear();
  queryClient.setDefaultOptions(defaults);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function flush() {
  for (let i = 0; i < 10; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
}

async function mountWithRouter(element: ReturnType<typeof createElement>, path: string) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const loc = memoryLocation({ path });
  await act(async () => {
    root!.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(Router, { hook: loc.hook, searchHook: loc.searchHook }, element)
      )
    );
  });
  await flush();
}

function recordFetches(): string[] {
  const urls: string[] = [];
  queryClient.setDefaultOptions({
    ...defaults,
    queries: {
      ...defaults.queries,
      retry: false,
    },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      urls.push(url);
      const body = url.includes("/api/firm/command-center/dashboard")
        ? {}
        : url.includes("/api/firm/health/deadlines")
          ? { deadlines: [] }
          : [];
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    })
  );
  return urls;
}

describe("SP-FIRM02: Command Centre lazy loading", () => {
  it("does not request alerts while the Clients tab is open", async () => {
    const urls = recordFetches();
    await mountWithRouter(createElement(FirmCommandCenter), "/firm/command-center");
    expect(urls).toContain("/api/firm/command-center/dashboard");
    expect(urls.some((u) => u.includes("/api/firm/command-center/alerts"))).toBe(false);
  });

  it("requests alerts once the Alerts tab is open", async () => {
    const urls = recordFetches();
    await mountWithRouter(createElement(FirmCommandCenter), "/firm/command-center?tab=alerts");
    expect(urls.some((u) => u.startsWith("/api/firm/command-center/alerts"))).toBe(true);
  });

  // Chunk splitting only shows in build output, which tests/unit/first-load-chunks.test.ts
  // checks in CI, so vitest cannot prove it with a behaviour test.
  it("lazy-loads the plan and health table", () => {
    const source = readFileSync(
      join(process.cwd(), "client/src/pages/FirmCommandCenter.tsx"),
      "utf8"
    );
    const matches = source.match(/lazyWithReload\(/g) ?? [];
    expect(matches).toHaveLength(2);
    expect(source).toContain("firm-practice-plan");
    expect(source).toContain("firm-health-table");
  });
});
