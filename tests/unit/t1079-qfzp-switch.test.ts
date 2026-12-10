// @vitest-environment jsdom
// T-1079: hide the QFZP switch when off; while loading render it disabled with no warning; when on
// keep it toggleable with an explicit warning (icon + text) and never leak isQfzp into other PUTs.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

import { CtCompliancePanel, type CtProfile } from "../../client/src/pages/CorporateTax";
import { clearCsrfToken } from "../../client/src/lib/csrf";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";

const EN_WARNING =
  "Muhasib doesn't calculate the 0% free zone rate yet. Unless qualifying income is recorded as qualifying in your ledger, your tax here is worked out at the standard 9% rate. Please check with a tax adviser before filing.";
const AR_WARNING =
  "لا يحتسب النظام نسبة 0٪ للمنطقة الحرة بعد. ما لم يُسجَّل دخل مؤهل في دفاترك، تُحسب الضريبة هنا وفق النسبة القياسية 9٪. يُرجى مراجعة مستشار ضريبي قبل التقديم.";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const baseProfile = (overrides: Partial<CtProfile> = {}): CtProfile => ({
  isQfzp: false,
  freeZone: null,
  mneGroupRevenue: null,
  incorporationDate: null,
  tradeLicenceExpiry: null,
  exciseRegistered: false,
  einvoicingRevenueBand: null,
  adviserConfirmedAt: null,
  adviserName: null,
  adviserReviewPending: true,
  ...overrides,
});

let root: Root;
let container: HTMLElement;
let profileState: CtProfile;
let profileGetDeferred: Promise<Response> | null;
let putHandler: ((body: string | undefined) => Promise<Response>) | null;
let requests: Array<{ method: string; url: string; body?: string }>;

beforeEach(async () => {
  await loadLocale("en");
  useI18n.setState({ locale: "en" });
  queryClient.clear();
  clearCsrfToken();
  requests = [];
  profileState = baseProfile();
  profileGetDeferred = null;
  putHandler = null;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" ? init.body : undefined;
      requests.push({ method, url, body });
      if (url.endsWith("/api/csrf-token")) {
        return Promise.resolve(json({ csrfToken: "test-csrf" }));
      }
      if (url.includes("/einvoicing/settings")) {
        return Promise.resolve(json({ effectiveBand: null, effectiveBandSource: "unset" }));
      }
      if (url.endsWith("/related-parties")) {
        return Promise.resolve(json([]));
      }
      if (url.endsWith("/corporate-tax/profile")) {
        if (method === "PUT") {
          if (putHandler) return putHandler(body);
          const patch = body ? (JSON.parse(body) as Partial<CtProfile>) : {};
          profileState = { ...profileState, ...patch };
          return Promise.resolve(json(profileState));
        }
        if (profileGetDeferred) return profileGetDeferred;
        return Promise.resolve(json(profileState));
      }
      return Promise.resolve(json({}));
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

async function render(waitForProfile = true) {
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
    expect(requests.some((r) => r.url.endsWith("/corporate-tax/profile"))).toBe(true);
    if (waitForProfile) {
      expect(queryClient.getQueryData(["/api/companies/c1/corporate-tax/profile"])).toBeDefined();
    }
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

describe("T-1079 QFZP switch visibility and warning", () => {
  it("on: renders checked enabled switch with warning and no old help text", async () => {
    profileState = baseProfile({ isQfzp: true });
    await render();

    const sw = container.querySelector<HTMLButtonElement>("#ct-qfzp");
    expect(sw).not.toBeNull();
    expect(sw?.getAttribute("data-testid")).toBe("ct-qfzp");
    expect(sw?.getAttribute("aria-checked")).toBe("true");
    expect(sw?.disabled).toBe(false);

    const warning = container.querySelector("[data-testid='ct-qfzp-warning']");
    expect(warning).not.toBeNull();
    expect(warning?.querySelector("svg")).not.toBeNull();
    expect(warning?.textContent).toBe(EN_WARNING);
    expect(container.textContent).not.toContain("0% on qualifying income");
  });

  it("off: renders neither #ct-qfzp nor ct-qfzp-warning", async () => {
    profileState = baseProfile({ isQfzp: false });
    await render();

    expect(container.querySelector("#ct-excise")).not.toBeNull();
    expect(container.querySelector("#ct-qfzp")).toBeNull();
    expect(container.querySelector("[data-testid='ct-qfzp']")).toBeNull();
    expect(container.querySelector("[data-testid='ct-qfzp-warning']")).toBeNull();
  });

  it("loading: renders #ct-qfzp disabled and unchecked with no warning", async () => {
    profileGetDeferred = new Promise<Response>(() => {});
    await render(false);

    const sw = container.querySelector<HTMLButtonElement>("#ct-qfzp");
    expect(sw).not.toBeNull();
    expect(sw?.disabled).toBe(true);
    expect(sw?.getAttribute("aria-checked")).toBe("false");
    expect(container.querySelector("[data-testid='ct-qfzp-warning']")).toBeNull();
  });

  it("turning off: sends isQfzp false, stays while pending, hides after refetch", async () => {
    profileState = baseProfile({ isQfzp: true });
    let releasePut: (res: Response) => void = () => {};
    putHandler = () =>
      new Promise<Response>((resolve) => {
        releasePut = resolve;
      });
    await render();

    const sw = container.querySelector<HTMLButtonElement>("#ct-qfzp");
    expect(sw).not.toBeNull();
    await act(async () => {
      sw!.click();
    });

    await vi.waitFor(() => {
      expect(requests.some((r) => r.method === "PUT")).toBe(true);
    });
    const puts = requests.filter((r) => r.method === "PUT");
    expect(puts).toHaveLength(1);
    expect(puts[0].body).toBe(JSON.stringify({ isQfzp: false }));

    // Let React flush the mutation's pending state before reading the DOM.
    await act(async () => {
      await Promise.resolve();
    });
    const pendingSwitch = container.querySelector<HTMLButtonElement>("#ct-qfzp");
    expect(pendingSwitch).not.toBeNull();
    expect(pendingSwitch?.disabled).toBe(true);
    expect(container.querySelector("[data-testid='ct-qfzp-warning']")).not.toBeNull();

    profileState = { ...profileState, isQfzp: false };
    await act(async () => {
      releasePut(json(profileState));
    });

    await vi.waitFor(() => {
      expect(container.querySelector("#ct-qfzp")).toBeNull();
    });
    expect(container.querySelector("[data-testid='ct-qfzp-warning']")).toBeNull();
  });

  it("turning off failure: keeps the QFZP switch visible and on", async () => {
    profileState = baseProfile({ isQfzp: true });
    putHandler = () => Promise.resolve(json({ message: "Save failed" }, 500));
    await render();

    const sw = container.querySelector<HTMLButtonElement>("#ct-qfzp");
    expect(sw).not.toBeNull();
    await act(async () => {
      sw!.click();
    });

    await vi.waitFor(() => {
      expect(requests.some((r) => r.method === "PUT")).toBe(true);
      const stillOn = container.querySelector<HTMLButtonElement>("#ct-qfzp");
      expect(stillOn).not.toBeNull();
      expect(stillOn?.disabled).toBe(false);
    });

    const stillOn = container.querySelector<HTMLButtonElement>("#ct-qfzp");
    expect(stillOn).not.toBeNull();
    expect(stillOn?.getAttribute("aria-checked")).toBe("true");
    expect(stillOn?.disabled).toBe(false);
    expect(container.querySelector("[data-testid='ct-qfzp-warning']")).not.toBeNull();
  });

  it("saving another field while ON omits isQfzp and keeps QFZP checked", async () => {
    profileState = baseProfile({ isQfzp: true, exciseRegistered: false });
    await render();

    const excise = container.querySelector<HTMLButtonElement>("#ct-excise");
    expect(excise).not.toBeNull();
    await act(async () => {
      excise!.click();
    });

    await vi.waitFor(() => {
      expect(requests.some((r) => r.method === "PUT")).toBe(true);
    });
    const puts = requests.filter((r) => r.method === "PUT");
    expect(puts).toHaveLength(1);
    expect(puts[0].body).toBe(JSON.stringify({ exciseRegistered: true }));
    expect("isQfzp" in JSON.parse(puts[0].body!)).toBe(false);

    await vi.waitFor(() => {
      expect(
        container.querySelector<HTMLButtonElement>("#ct-excise")?.getAttribute("aria-checked")
      ).toBe("true");
    });
    const qfzp = container.querySelector<HTMLButtonElement>("#ct-qfzp");
    expect(qfzp).not.toBeNull();
    expect(qfzp?.getAttribute("aria-checked")).toBe("true");
    expect(container.querySelector("[data-testid='ct-qfzp-warning']")).not.toBeNull();
  });

  it("saving another field while OFF keeps QFZP hidden and omits isQfzp", async () => {
    profileState = baseProfile({ isQfzp: false, exciseRegistered: false });
    await render();

    expect(container.querySelector("#ct-qfzp")).toBeNull();
    const excise = container.querySelector<HTMLButtonElement>("#ct-excise");
    expect(excise).not.toBeNull();
    await act(async () => {
      excise!.click();
    });

    await vi.waitFor(() => {
      expect(requests.some((r) => r.method === "PUT")).toBe(true);
    });
    const puts = requests.filter((r) => r.method === "PUT");
    expect(puts).toHaveLength(1);
    expect(puts[0].body).toBe(JSON.stringify({ exciseRegistered: true }));
    expect("isQfzp" in JSON.parse(puts[0].body!)).toBe(false);

    await vi.waitFor(() => {
      expect(
        container.querySelector<HTMLButtonElement>("#ct-excise")?.getAttribute("aria-checked")
      ).toBe("true");
    });
    expect(container.querySelector("#ct-qfzp")).toBeNull();
    expect(container.querySelector("[data-testid='ct-qfzp-warning']")).toBeNull();
  });

  it("Arabic: renders approved Arabic warning copy when QFZP is on", async () => {
    await loadLocale("ar");
    useI18n.setState({ locale: "ar" });
    profileState = baseProfile({ isQfzp: true });
    await render();

    const warning = container.querySelector("[data-testid='ct-qfzp-warning']");
    expect(warning).not.toBeNull();
    expect(warning?.textContent).toBe(AR_WARNING);
    expect(warning?.textContent).not.toContain("Muhasib");
  });
});
