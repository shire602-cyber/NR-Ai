// @vitest-environment jsdom
// T-1012: e-invoicing settings is the one place to set the band. The corporate tax compliance
// panel shows the effective band (from the settings GET, computed by the resolver) read-only, with
// a link to /settings/einvoicing, and no longer sends einvoicingRevenueBand.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

import { CtCompliancePanel } from "../../client/src/pages/CorporateTax";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

let root: Root;
let container: HTMLElement;
let settings: Record<string, unknown>;
let requests: Array<{ method: string; url: string }>;

beforeEach(async () => {
  await loadLocale("en");
  useI18n.setState({ locale: "en" });
  queryClient.clear();
  requests = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ method: (init?.method ?? "GET").toUpperCase(), url });
      if (url.includes("/einvoicing/settings")) return Promise.resolve(json(settings));
      if (url.endsWith("/related-parties")) return Promise.resolve(json([]));
      return Promise.resolve(json({ einvoicingRevenueBand: "ge_50m" }));
    })
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render() {
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(CtCompliancePanel, { companyId: "c1" })
      )
    );
  });
  await vi.waitFor(() => {
    expect(requests.some((r) => r.url.includes("/einvoicing/settings"))).toBe(true);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

describe("T-1012 CT profile band is read-only", () => {
  it("shows the effective band and a link, with no band select", async () => {
    settings = { effectiveBand: "large", effectiveBandSource: "ct_profile" };
    await render();
    expect(container.querySelector("#ct-band")).toBeNull();
    expect(container.querySelector("[data-testid='ct-einvoicing-band-value']")?.textContent).toBe(
      "AED 50 million or more"
    );
    const link = container.querySelector("[data-testid='ct-einvoicing-band-link']");
    expect(link?.getAttribute("href")).toBe("/settings/einvoicing");
    expect(link?.textContent).toBe("Change in e-invoicing settings");
    expect(requests.some((r) => r.method === "PUT")).toBe(false);
  });

  it("says Not set when the resolver finds no band", async () => {
    settings = { effectiveBand: null, effectiveBandSource: "unset" };
    await render();
    expect(container.querySelector("[data-testid='ct-einvoicing-band-value']")?.textContent).toBe(
      "Not set"
    );
  });
});
