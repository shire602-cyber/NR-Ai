// @vitest-environment jsdom
/**
 * T-1010: EInvoiceAttentionChip must show an alert with a Retry action when the readiness request
 * fails instead of disappearing silently, and recover into the setup pill on retry.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EInvoiceReadiness } from "../../client/src/components/einvoice/einvoice-meta";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const READINESS_PATH = `/api/companies/${COMPANY_ID}/einvoicing/readiness`;

const INCOMPLETE_READINESS: EInvoiceReadiness = {
  mandate: {
    scope: "b2b",
    band: "50m_plus",
    goLiveDate: "2027-01-01",
    appointAspBy: "2026-07-31",
    daysToGoLive: 120,
    mandatory: true,
    source: "band",
  },
  transmission: {
    enabled: false,
    provider: null,
    environment: null,
    reason: "no_provider",
  },
  items: [],
  done: 1,
  total: 2,
};

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let en: Record<string, string>;
let ar: Record<string, string>;
let readinessRequests: number;
let nextReadinessResponse: () => Response;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

beforeAll(async () => {
  const i18n = await import("../../client/src/lib/i18n");
  await Promise.all([i18n.loadLocale("en"), i18n.loadLocale("ar")]);
  en = i18n.t.en as Record<string, string>;
  ar = i18n.t.ar as Record<string, string>;
});

beforeEach(() => {
  readinessRequests = 0;
  nextReadinessResponse = () => json({ message: "boom" }, 500);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(READINESS_PATH)) {
        readinessRequests += 1;
        return nextReadinessResponse();
      }
      return json({}, 404);
    })
  );
  client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  act(() => root.unmount());
  client.clear();
  container.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  const { useI18n } = await import("../../client/src/lib/i18n");
  await act(async () => {
    useI18n.getState().setLocale("en");
  });
});

async function eventually(assertion: () => void) {
  await vi.waitFor(
    async () => {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      assertion();
    },
    { timeout: 5000, interval: 10 }
  );
}

async function mountChip() {
  const { EInvoiceAttentionChip } =
    await import("../../client/src/components/einvoice/EInvoiceAttentionChip");
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(EInvoiceAttentionChip, { companyId: COMPANY_ID })
      )
    );
  });
}

describe("EInvoiceAttentionChip", () => {
  it("shows an alert with error and Retry copy when readiness returns 500", async () => {
    await mountChip();
    await eventually(() => {
      const alert = container.querySelector<HTMLElement>('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert?.getAttribute("data-testid")).toBe("needs-you-einvoice-readiness-error");
      expect(en["launchProof.readinessChipError"]).toBeTruthy();
      expect(alert?.textContent).not.toContain("launchProof.readinessChipError");
      expect(alert?.textContent).toContain(en["launchProof.readinessChipError"]);
      const button = alert?.querySelector("button");
      expect(button?.textContent).toBe(en["launchProof.readinessChipRetry"]);
    });
    expect(readinessRequests).toBe(1);
  });

  it("retries readiness on click and shows the setup pill on recovery", async () => {
    await mountChip();
    let retryButton: HTMLButtonElement | null = null;
    await eventually(() => {
      const alert = container.querySelector<HTMLElement>('[role="alert"]');
      retryButton = alert?.querySelector("button") ?? null;
      expect(retryButton).not.toBeNull();
    });

    nextReadinessResponse = () => json(INCOMPLETE_READINESS, 200);
    await act(async () => {
      retryButton!.click();
    });

    const { formatMessage } = await import("../../client/src/lib/i18n");
    const expectedPillText = formatMessage(en["launchProof.readinessNeedsAttentionChip"], {
      done: String(INCOMPLETE_READINESS.done),
      total: String(INCOMPLETE_READINESS.total),
    });
    await eventually(() => {
      expect(readinessRequests).toBe(2);
      expect(container.querySelector('[role="alert"]')).toBeNull();
      const pill = container.querySelector<HTMLElement>(
        '[data-testid="needs-you-einvoice-readiness"]'
      );
      expect(pill).not.toBeNull();
      expect(pill?.textContent).toContain(expectedPillText);
    });
  });

  it("shows the Arabic catalog error and retry copy in Arabic mode", async () => {
    const { useI18n } = await import("../../client/src/lib/i18n");
    await act(async () => {
      useI18n.getState().setLocale("ar");
    });

    await mountChip();
    await eventually(() => {
      const alert = container.querySelector<HTMLElement>('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(ar["launchProof.readinessChipError"]).toBeTruthy();
      expect(alert?.textContent).not.toContain("launchProof.readinessChipError");
      expect(alert?.textContent).toContain(ar["launchProof.readinessChipError"]);
      const button = alert?.querySelector("button");
      expect(button?.textContent).toBe(ar["launchProof.readinessChipRetry"]);
    });
  });
});
