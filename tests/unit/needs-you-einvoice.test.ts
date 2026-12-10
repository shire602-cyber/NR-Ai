// @vitest-environment jsdom
/**
 * T-2025: the e-invoicing readiness chip lives inside NeedsYouStrip so the strip never shows
 * "Nothing needs you right now" while e-invoicing setup is incomplete, loading, or failed, and
 * still shows the chip when invoices have not loaded yet.
 */
import { act, createElement, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { ApiError } from "../../client/src/lib/queryClient";
import launchProofEn from "../../client/src/locales/en/launchProof.json";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const net = vi.hoisted(() => ({ respond: (_path: string): unknown => null }));
vi.mock("../../client/src/lib/queryClient", async (orig) => {
  const actual = await orig<typeof import("../../client/src/lib/queryClient")>();
  return {
    ...actual,
    apiRequest: async (_m: string, url: string) => {
      const r = net.respond(url);
      if (r === "fail") throw new actual.ApiError("Server exploded", 500, {});
      if (r === "forbid") throw new actual.ApiError("Forbidden", 403, {});
      if (r === "hang") return new Promise(() => {});
      if (r instanceof Promise) return r;
      return (r as { ok: unknown }).ok;
    },
  };
});

beforeAll(async () => {
  await loadLocale("en");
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
  responder: (path: string) => unknown
) {
  useI18n.setState({ locale: "en" });
  net.respond = responder;
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        queryFn: async ({ queryKey }) => {
          const r = responder(queryKey.filter(Boolean).join("/"));
          if (r === "fail") throw new ApiError("Server exploded", 500, {});
          if (r === "forbid") throw new ApiError("Forbidden", 403, {});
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
  const { hook } = memoryLocation({ path: "/" });
  await act(async () => {
    root!.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(Router, { hook }, createElement(Component, props))
      )
    );
  });
  await settle();
  return client;
}

const tid = (id: string) => node!.querySelector(`[data-testid="${id}"]`);

const incompleteReadiness = {
  mandate: {
    scope: "b2b",
    band: "50m_plus",
    goLiveDate: "2027-01-01",
    appointAspBy: "2026-07-31",
    daysToGoLive: 120,
    mandatory: true,
    source: "band",
  },
  total: 3,
  done: 1,
  transmission: { enabled: false, provider: null, environment: null },
};

const completeReadiness = {
  ...incompleteReadiness,
  done: 3,
};

function otherRead(path: string) {
  if (path.includes("/team/me")) return ok({ permissions: [] });
  if (path.includes("bank-statements") || path.includes("payroll-runs")) return ok([]);
  return ok({ permissions: [] });
}

describe("NeedsYouStrip e-invoicing readiness chip", () => {
  const strip = { companyId: "c1", overdueInvoices: 0, compliance: null };

  it("shows the readiness chip and hides all-clear when readiness is incomplete", async () => {
    const { NeedsYouStrip } = await import("../../client/src/pages/dashboard/NeedsYouStrip");
    await mount(NeedsYouStrip as never, strip, (p) =>
      p.includes("/einvoicing/readiness") ? ok(incompleteReadiness) : otherRead(p)
    );
    expect(tid("needs-you-einvoice-readiness")).not.toBeNull();
    expect(tid("needs-you-clear")).toBeNull();
    expect(tid("needs-you-loading")).toBeNull();
  });

  it("shows all-clear and hides the readiness chip when readiness is complete", async () => {
    const { NeedsYouStrip } = await import("../../client/src/pages/dashboard/NeedsYouStrip");
    await mount(NeedsYouStrip as never, strip, (p) =>
      p.includes("/einvoicing/readiness") ? ok(completeReadiness) : otherRead(p)
    );
    expect(tid("needs-you-clear")).not.toBeNull();
    expect(tid("needs-you-einvoice-readiness")).toBeNull();
  });

  it("shows loading and hides all-clear while readiness is pending", async () => {
    const { NeedsYouStrip } = await import("../../client/src/pages/dashboard/NeedsYouStrip");
    const pending = new Promise(() => {});
    await mount(NeedsYouStrip as never, strip, (p) =>
      p.includes("/einvoicing/readiness") ? pending : otherRead(p)
    );
    expect(tid("needs-you-loading")).not.toBeNull();
    expect(tid("needs-you-clear")).toBeNull();
    expect(tid("needs-you-einvoice-readiness-error")).toBeNull();
  });

  it("shows a single readiness error alert with Retry on 500 and retries on click", async () => {
    const { NeedsYouStrip } = await import("../../client/src/pages/dashboard/NeedsYouStrip");
    let readinessCalls = 0;
    await mount(NeedsYouStrip as never, strip, (p) => {
      if (p.includes("/einvoicing/readiness")) {
        readinessCalls += 1;
        return "fail";
      }
      return otherRead(p);
    });
    const errEl = tid("needs-you-einvoice-readiness-error");
    expect(errEl).not.toBeNull();
    const retryBtn = errEl!.querySelector("button");
    expect(retryBtn).not.toBeNull();
    expect(retryBtn!.textContent).toBe(launchProofEn["launchProof.readinessChipRetry"]);
    expect(tid("needs-you-clear")).toBeNull();
    const stripEl = tid("dashboard-needs-you");
    expect(stripEl).not.toBeNull();
    expect(stripEl!.querySelectorAll('[role="alert"]').length).toBe(1);
    expect(node!.textContent).not.toContain("Server exploded");
    const callsBefore = readinessCalls;
    await act(async () => retryBtn!.click());
    await settle(5);
    expect(readinessCalls).toBeGreaterThan(callsBefore);
  });

  it("treats 403 readiness as hidden and shows all-clear", async () => {
    const { NeedsYouStrip } = await import("../../client/src/pages/dashboard/NeedsYouStrip");
    await mount(NeedsYouStrip as never, strip, (p) =>
      p.includes("/einvoicing/readiness") ? "forbid" : otherRead(p)
    );
    expect(tid("needs-you-einvoice-readiness")).toBeNull();
    expect(tid("needs-you-einvoice-readiness-error")).toBeNull();
    expect(tid("needs-you-clear")).not.toBeNull();
  });

  it("still shows the readiness chip when invoices is undefined", async () => {
    const { NeedsYouStrip } = await import("../../client/src/pages/dashboard/NeedsYouStrip");
    await mount(
      NeedsYouStrip as never,
      { companyId: "c1", overdueInvoices: undefined, compliance: null },
      (p) => (p.includes("/einvoicing/readiness") ? ok(incompleteReadiness) : otherRead(p))
    );
    expect(tid("needs-you-einvoice-readiness")).not.toBeNull();
    expect(tid("needs-you-clear")).toBeNull();
    expect(tid("needs-you-loading")).toBeNull();
  });

  it("shows the partial-failure button when the e-invoicing chip is the only chip and bank fails", async () => {
    const { NeedsYouStrip } = await import("../../client/src/pages/dashboard/NeedsYouStrip");
    await mount(NeedsYouStrip as never, strip, (p) => {
      if (p.includes("/einvoicing/readiness")) return ok(incompleteReadiness);
      if (p.includes("bank-statements")) return "fail";
      return otherRead(p);
    });
    expect(tid("needs-you-einvoice-readiness")).not.toBeNull();
    expect(tid("needs-you-partial")).not.toBeNull();
    expect(tid("needs-you-clear")).toBeNull();
  });

  it("renders nothing when invoices is undefined and readiness has nothing to say", async () => {
    const { NeedsYouStrip } = await import("../../client/src/pages/dashboard/NeedsYouStrip");
    await mount(
      NeedsYouStrip as never,
      { companyId: "c1", overdueInvoices: undefined, compliance: null },
      (p) => (p.includes("/einvoicing/readiness") ? ok(completeReadiness) : otherRead(p))
    );
    expect(tid("dashboard-needs-you")).toBeNull();
  });
});
