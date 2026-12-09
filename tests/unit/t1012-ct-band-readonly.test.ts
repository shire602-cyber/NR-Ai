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

const text = (id: string) => container.querySelector(`[data-testid='${id}']`)?.textContent;

describe("T-1012 CT profile band is read-only", () => {
  it.each([
    ["stored", "large", "AED 50 million or more", "Change in e-invoicing settings"],
    [
      "ct_profile",
      "large",
      "AED 50 million or more (Suggested, not confirmed)",
      "Confirm in e-invoicing settings",
    ],
    [
      "ct_revenue",
      "standard",
      "Below AED 50 million (Suggested, not confirmed)",
      "Confirm in e-invoicing settings",
    ],
    ["unset", null, "Not set", "Change in e-invoicing settings"],
  ])("source %s shows value and link, no select", async (source, band, value, linkText) => {
    settings = { effectiveBand: band, effectiveBandSource: source };
    await render();
    expect(container.querySelector("#ct-band")).toBeNull();
    expect(container.querySelector("button[role='combobox'][id='ct-band']")).toBeNull();
    expect(text("ct-einvoicing-band-value")?.replace(/\s+/g, " ").trim()).toBe(value);
    const link = container.querySelector("[data-testid='ct-einvoicing-band-link']");
    expect(link?.getAttribute("href")).toBe("/settings/einvoicing");
    expect(link?.textContent).toBe(linkText);
    // The panel itself never writes the profile on load (no band is sent from this screen).
    expect(requests.filter((r) => r.method === "PUT")).toEqual([]);
  });

  it("shows a dash while loading and when the request fails", async () => {
    settings = {};
    let release: (r: Response) => void = () => {};
    vi.mocked(fetch).mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ method: (init?.method ?? "GET").toUpperCase(), url });
      if (url.includes("/einvoicing/settings"))
        return new Promise<Response>((r) => {
          release = r;
        });
      return Promise.resolve(json([]));
    });
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(CtCompliancePanel, { companyId: "c1" })
        )
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(text("ct-einvoicing-band-value")?.trim()).toBe("\u2014");
    await act(async () => release(new Response("{}", { status: 500 })));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(text("ct-einvoicing-band-value")?.trim()).toBe("\u2014");
  });
});
