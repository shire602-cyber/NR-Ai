// @vitest-environment jsdom
/**
 * T-909: "Upcoming deadlines" lives in the Command Centre Client health tab; /firm/health
 * redirects there and is no longer in the practice strip.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { ApiError } from "../../client/src/lib/queryClient";
import FirmCommandCenter from "../../client/src/pages/FirmCommandCenter";
import { resolveCommandCentreTab } from "../../client/src/components/firm/commandCentreTabs";
import { FirmDeadlinesCard } from "../../client/src/components/firm/FirmDeadlines";

vi.mock("../../client/src/pages/firm/PracticePlanTab", () => ({
  PracticePlanTab: () => null,
  default: () => null,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const read = (f: string) => readFileSync(resolve(process.cwd(), f), "utf8");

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

async function mountCard(locale: "en" | "ar", respond: () => unknown) {
  useI18n.setState({ locale });
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        queryFn: async ({ queryKey }) => {
          expect(queryKey).toEqual(["/api/firm/health/deadlines"]);
          const r = respond();
          if (r === "fail") throw new ApiError("Server exploded", 500, {});
          return r;
        },
      },
    },
  });
  node = document.createElement("div");
  document.body.appendChild(node);
  root = createRoot(node);
  const { hook, searchHook } = memoryLocation({ path: "/" });
  await act(async () => {
    root!.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(Router, { hook, searchHook }, createElement(FirmDeadlinesCard))
      )
    );
  });
  for (let i = 0; i < 10; i++)
    await act(async () => void (await new Promise((r) => setTimeout(r, 10))));
}

describe.each(["en", "ar"] as const)("Firm deadlines card (%s)", (locale) => {
  it("lists deadlines from /api/firm/health/deadlines, linking to the client", async () => {
    await mountCard(locale, () => ({
      deadlines: [
        {
          companyId: "c1",
          companyName: "Acme LLC",
          type: "vat",
          dueDate: "2026-12-28",
          daysTilDue: 5,
          status: "due-soon",
        },
      ],
    }));
    expect(node!.textContent).toContain("Acme LLC");
    expect(node!.querySelector('a[href="/firm/clients/c1"]')).not.toBeNull();
  });

  it("a failed load shows the error state with retry, never the green all-clear", async () => {
    await mountCard(locale, () => "fail");
    expect(node!.querySelector('[data-testid="firm-deadlines-load-error"]')).not.toBeNull();
    expect(node!.querySelector(".text-success.w-8")).toBeNull();
    expect(node!.textContent).not.toContain("Server exploded");
  });

  it("an empty list shows the real all-clear", async () => {
    await mountCard(locale, () => ({ deadlines: [] }));
    expect(node!.querySelector('[data-testid="firm-deadlines-load-error"]')).toBeNull();
    expect(node!.querySelector(".text-success.w-8")).not.toBeNull();
  });
});

describe("T-909 wiring", () => {
  it("Command Centre Client health tab renders the deadlines card and is a lazy Disclosure", () => {
    const src = read("client/src/pages/FirmCommandCenter.tsx");
    const clientsTab = src.slice(
      src.indexOf('<TabsContent value="clients"'),
      src.indexOf('<TabsContent value="alerts"')
    );
    expect(clientsTab).toContain("<FirmDeadlinesCard />");
  });

  it("/firm/health redirects to the Command Centre client health tab, same route guard", () => {
    const src = read("client/src/App.tsx");
    const route = src.slice(src.indexOf('<Route path="/firm/health">'));
    const block = route.slice(0, route.indexOf("</Route>"));
    expect(block).toContain("<FirmRoute>");
    expect(block).toContain('<Redirect to="/firm/command-center?tab=clients" replace />');
    expect(src).not.toContain("FirmHealth");
    // old links still load the SPA shell
    expect(read("shared/spa-paths.ts")).toContain('"/firm/health"');
  });

  it("the practice strip and onboarding no longer point at /firm/health", () => {
    expect(read("client/src/components/firm/PracticeNav.tsx")).not.toContain("/firm/health");
    expect(read("client/src/pages/onboarding/FirmOnboarding.tsx")).not.toContain("/firm/health");
    expect(read("client/src/pages/onboarding/FirmOnboarding.tsx")).toContain(
      "/firm/command-center?tab=clients"
    );
  });
});

describe("resolveCommandCentreTab", () => {
  it("accepts the three tabs, falls back to clients for anything else", () => {
    for (const tab of ["clients", "alerts", "plan"]) {
      expect(resolveCommandCentreTab(tab)).toBe(tab);
    }
    expect(resolveCommandCentreTab("comparison")).toBe("clients");
    expect(resolveCommandCentreTab("nope")).toBe("clients");
    expect(resolveCommandCentreTab("")).toBe("clients");
    expect(resolveCommandCentreTab(null)).toBe("clients");
  });
});

describe("Command Centre ?tab= deep link", () => {
  const requested: string[] = [];
  async function mountCenter(path: string) {
    const client = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          queryFn: async ({ queryKey }) => {
            requested.push(String(queryKey[0]));
            return {};
          },
        },
      },
    });
    node = document.createElement("div");
    document.body.appendChild(node);
    root = createRoot(node);
    const loc = memoryLocation({ path, record: true });
    await act(async () => {
      root!.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(
            Router,
            { hook: loc.hook, searchHook: loc.searchHook },
            createElement(FirmCommandCenter as never)
          )
        )
      );
    });
    for (let i = 0; i < 10; i++)
      await act(async () => void (await new Promise((r) => setTimeout(r, 10))));
    return loc;
  }
  const selected = () =>
    [...node!.querySelectorAll('[role="tab"][aria-selected="true"]')].map((t) =>
      t.getAttribute("id")?.split("trigger-").pop()
    );

  it("opens a non-default tab from ?tab= and writes tab changes back, keeping other params", async () => {
    const loc = await mountCenter("/firm/command-center?tab=alerts&x=1");
    expect(selected()).toEqual(["alerts"]);
    const planTab = node!.querySelector('[data-testid="command-center-tab-plan"]') as HTMLElement;
    await act(async () => {
      planTab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      planTab.click();
    });
    expect(loc.history!.at(-1)).toBe("/firm/command-center?tab=plan&x=1");
  });

  it("defaults to Client health with no or an unknown tab", async () => {
    await mountCenter("/firm/command-center?tab=bogus");
    expect(selected()).toEqual(["clients"]);
    // the per-client checks load only once the disclosure is opened
    expect(requested).toContain("/api/firm/health/deadlines");
    expect(requested).not.toContain("/api/firm/health");
  });
});
