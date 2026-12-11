// @vitest-environment jsdom
/**
 * T-909: Upcoming client deadlines live in the Command Centre's Client health tab
 * (FirmDeadlinesCard), /firm/health redirects to /firm/command-center, and PracticeNav no longer
 * lists /firm/health.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { ApiError } from "../../client/src/lib/queryClient";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

let root: Root | null = null;
let node: HTMLDivElement | null = null;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  node?.remove();
  root = null;
  node = null;
  useI18n.setState({ locale: "en" });
});

const ok = (data: unknown) => ({ ok: data });
const settle = async (n = 20) => {
  for (let i = 0; i < n; i++)
    await act(async () => void (await new Promise((r) => setTimeout(r, 10))));
};

async function mount(
  Component: ComponentType<Record<string, unknown>>,
  props: Record<string, unknown>,
  locale: "en" | "ar",
  responder: (path: string) => unknown,
  location = "/"
) {
  useI18n.setState({ locale });
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        queryFn: async ({ queryKey }) => {
          const r = responder(queryKey.filter(Boolean).join("/"));
          if (r === "fail") throw new ApiError("Server exploded", 500, {});
          if (r === "hang") return new Promise(() => {});
          if (r instanceof Promise) return r;
          return (r as { ok: unknown }).ok;
        },
      },
    },
  });
  node = document.createElement("div");
  document.body.appendChild(node);
  root = createRoot(node);
  const { hook, searchHook } = memoryLocation({ path: location, record: true });
  await act(async () => {
    root!.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(Router, { hook, searchHook }, createElement(Component, props))
      )
    );
  });
  await settle();
  return client;
}

const tid = (id: string) => node!.querySelector(`[data-testid="${id}"]`);
const retryButton = (scope: ParentNode = node!) =>
  [...scope.querySelectorAll("button")].find((b) =>
    /Try again|أعد المحاولة/.test(b.textContent ?? "")
  );

describe("T-909: upcoming client deadlines in Command Centre", () => {
  it("FirmDeadlinesCard renders the client company name when /api/firm/health/deadlines returns a deadline", async () => {
    const { FirmDeadlinesCard } = await import("../../client/src/pages/firm/FirmHealth");
    await mount(FirmDeadlinesCard as never, {}, "en", (p) =>
      p === "/api/firm/health/deadlines"
        ? ok({
            deadlines: [
              {
                companyId: "c-1",
                companyName: "Al Noor Trading LLC",
                type: "vat",
                dueDate: "2027-01-28",
                daysTilDue: 5,
                status: "due-soon",
              },
            ],
          })
        : ok({})
    );
    expect(tid("firm-deadlines-load-error")).toBeNull();
    expect(node!.textContent).toContain("Al Noor Trading LLC");
    expect(node!.querySelector('a[href="/firm/clients/c-1"]')).not.toBeNull();
  });

  it("FirmDeadlinesCard shows firm-deadlines-load-error when /api/firm/health/deadlines fails", async () => {
    const { FirmDeadlinesCard } = await import("../../client/src/pages/firm/FirmHealth");
    const client = await mount(FirmDeadlinesCard as never, {}, "en", (p) =>
      p === "/api/firm/health/deadlines" ? "fail" : ok({})
    );
    const panel = tid("firm-deadlines-load-error");
    expect(panel).not.toBeNull();
    expect(node!.querySelector(".text-success.w-8")).toBeNull();
    expect(retryButton(panel!)).toBeDefined();
    expect(client.getQueryState(["/api/firm/health/deadlines"])?.status).toBe("error");
  });

  it("PracticeNav renders no anchor with href /firm/health", async () => {
    await loadLocale("en");
    const { PracticeNav } = await import("../../client/src/components/firm/PracticeNav");
    const div = document.createElement("div");
    const r = createRoot(div);
    await act(async () => r.render(createElement(PracticeNav)));
    const hrefs = [...div.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs).toContain("/firm/command-center");
    expect(hrefs).not.toContain("/firm/health");
    act(() => r.unmount());
  });

  it("redirects /firm/health to /firm/command-center and removes the FirmHealth import", () => {
    // Source-text pin: App.tsx routes are not exported and App pulls in the whole client, so a behaviour test cannot mount them.
    const src = readFileSync(resolve(REPO_ROOT, "client/src/App.tsx"), "utf8");
    expect(src).toMatch(
      /<Route path="\/firm\/health">\s*<RedirectTo to="\/firm\/command-center" \/>\s*<\/Route>/
    );
    expect(src).not.toMatch(/import\(["']@\/pages\/firm\/FirmHealth["']\)/);
    expect(src).not.toContain("const FirmHealth");
  });

  it("renders FirmDeadlinesCard inside the Command Centre Client health tab", () => {
    // Source-text pin: App.tsx routes are not exported and App pulls in the whole client, so a behaviour test cannot mount them.
    const src = readFileSync(resolve(REPO_ROOT, "client/src/pages/FirmCommandCenter.tsx"), "utf8");
    const match = src.match(/<TabsContent\s+value="clients"[^>]*>([\s\S]*?)<\/TabsContent>/);
    expect(match).not.toBeNull();
    expect(match![1]).toContain("<FirmDeadlinesCard />");
  });
});
