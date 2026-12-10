// @vitest-environment jsdom
/**
 * T-1088: a sandbox connection must not tell the user to appoint A-Cube in the real EmaraTax.
 * The A-Cube connect card and the partner card are rendered for real (API stubbed) the way the
 * settings page renders them (no environment prop: the card reads it from its own query), for the
 * sandbox, production and unknown environments, in English and Arabic.
 */
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const stripIsolates = (s: string) => s.replace(/[\u2066-\u2069]/g, "");

const mocks = vi.hoisted(() => ({
  acube: null as unknown,
  partner: null as unknown,
}));

vi.mock("@/hooks/useCompanyPermission", () => ({
  useCompanyPermission: () => ({
    can: () => true,
    gate: () => ({ disabled: false }),
    known: true,
  }),
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: () => undefined }) }));
vi.mock("@/components/einvoice/tax-identity", () => ({
  useTaxIdentity: () => ({ data: { missing: [] } }),
}));
vi.mock("@/lib/queryClient", async () => {
  const { QueryClient: Client } = await import("@tanstack/react-query");
  const client = new Client({ defaultOptions: { queries: { retry: false } } });
  return {
    queryClient: client,
    apiRequest: async (_method: string, url: string) => {
      if (url.endsWith("/einvoicing/acube")) return mocks.acube;
      if (url.endsWith("/einvoicing/partner")) return mocks.partner;
      return [];
    },
  };
});

const acubeView = (environment: string | undefined) => ({
  configured: true,
  environment,
  accreditationNumber: "188961",
  registerUrl: "https://example.invalid/register",
  emaraTaxListing: "A-Cube",
  tin: "100123456700003",
  legalEntity: {
    status: "reserved",
    legalEntityId: "le-1",
    tin: "100123456700003",
    nameEn: null,
    nameAr: null,
    peppolAddress: null,
    capabilities: [],
    approver: "me",
    approverEmail: null,
    lastAction: null,
    reservationExpiresAt: null,
    lastSyncAt: null,
    activatedAt: null,
  },
  canSend: false,
  steps: [
    { key: "reserve", state: "done" },
    { key: "approve", state: "current" },
    { key: "synced", state: "todo" },
  ],
  goLive: { goLiveDate: null, appointAspBy: null, timeline: {} },
});

const partnerView = (environment: "sandbox" | "production" | null) => ({
  partners: [
    {
      id: "acube",
      displayName: "A-Cube",
      legalName: "Platform ACube Technologies LLC",
      accreditationNumber: "188961",
      website: "https://example.invalid",
      emaraTaxListing: "A-Cube",
      live: true,
    },
  ],
  chosen: "acube",
  environment,
  liveProvider: "acube",
  verifyAvailable: true,
  appointment: { state: "not_started", confirmedAt: null, legalEntityStatus: null },
});

beforeAll(async () => {
  const { loadLocale, useI18n } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
  useI18n.getState().setLocale("en");
});

let container: HTMLDivElement | null = null;
afterEach(() => {
  container?.remove();
  container = null;
});

async function render(element: unknown, locale: "en" | "ar") {
  const { useI18n } = await import("../../client/src/lib/i18n");
  act(() => useI18n.getState().setLocale(locale));
  const { queryClient } = await import("@/lib/queryClient");
  queryClient.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(element as never, { companyId: "c1", companyName: "Al Noor" })
      )
    )
  );
  // Let the queries resolve and re-render.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return { root, text: () => stripIsolates(container?.textContent ?? "") };
}

const EN_TEST_MODE =
  "Test mode: no action is needed in EmaraTax. Please don't appoint A-Cube there yet.";
const EN_UNKNOWN =
  "The EmaraTax steps will appear once this connection's environment is confirmed.";
const AR_TEST_MODE =
  "وضع تجريبي: لا يلزم أي إجراء في إمارات تاكس. يُرجى عدم تعيين A-Cube هناك حاليًا.";
const AR_UNKNOWN = "ستظهر خطوات إمارات تاكس بعد تأكيد بيئة هذا الربط.";

describe("A-Cube connect card: EmaraTax steps by environment", () => {
  for (const locale of ["en", "ar"] as const) {
    it(`sandbox (${locale}): keeps the status, check button and expiry; hides the EmaraTax steps`, async () => {
      mocks.acube = acubeView("sandbox");
      const { AcubeConnectCard } =
        await import("../../client/src/components/einvoice/AcubeConnectCard");
      const { root, text } = await render(AcubeConnectCard, locale);
      const html = container?.innerHTML ?? "";
      expect(html).toContain('data-testid="acube-step-approve"');
      expect(html).toContain('data-testid="acube-sync"');
      expect(html).toContain('data-testid="acube-status"');
      expect(text()).toContain(locale === "en" ? "Waiting for A-Cube" : "بانتظار A-Cube");
      expect(text()).not.toContain(
        locale === "en" ? "Sign in to EmaraTax" : "سجّل الدخول إلى إمارات تاكس"
      );
      expect(text()).not.toContain("Approve A-Cube in EmaraTax");
      expect(html).not.toContain('data-testid="acube-approver-question"');
      expect(text()).toContain(locale === "en" ? EN_TEST_MODE : AR_TEST_MODE);
      await act(async () => root.unmount());
    });

    it(`production (${locale}): keeps the approve step with EmaraTax steps and no notice`, async () => {
      mocks.acube = acubeView("production");
      const { AcubeConnectCard } =
        await import("../../client/src/components/einvoice/AcubeConnectCard");
      const { root, text } = await render(AcubeConnectCard, locale);
      const html = container?.innerHTML ?? "";
      expect(html).toContain('data-testid="acube-step-approve"');
      expect(html).toContain('data-testid="acube-sync"');
      expect(text()).toContain(
        locale === "en" ? "Sign in to EmaraTax" : "سجّل الدخول إلى إمارات تاكس"
      );
      expect(text()).not.toContain(locale === "en" ? EN_TEST_MODE : AR_TEST_MODE);
      expect(text()).not.toContain(locale === "en" ? EN_UNKNOWN : AR_UNKNOWN);
      await act(async () => root.unmount());
    });

    it(`unknown (${locale}): no EmaraTax steps, neutral notice only`, async () => {
      mocks.acube = acubeView(undefined);
      const { AcubeConnectCard } =
        await import("../../client/src/components/einvoice/AcubeConnectCard");
      const { root, text } = await render(AcubeConnectCard, locale);
      const html = container?.innerHTML ?? "";
      expect(html).toContain('data-testid="acube-sync"');
      expect(text()).not.toContain(
        locale === "en" ? "Sign in to EmaraTax" : "سجّل الدخول إلى إمارات تاكس"
      );
      expect(text()).toContain(locale === "en" ? EN_UNKNOWN : AR_UNKNOWN);
      expect(text()).not.toContain(locale === "en" ? EN_TEST_MODE : AR_TEST_MODE);
      await act(async () => root.unmount());
    });
  }
});

describe("partner card: appoint step and self-confirmation by environment", () => {
  for (const locale of ["en", "ar"] as const) {
    it(`sandbox (${locale}): no appoint step, no self-confirm, test-mode notice`, async () => {
      mocks.partner = partnerView("sandbox");
      const { EInvoicePartnerCard } =
        await import("../../client/src/components/einvoice/EInvoicePartnerCard");
      const { root, text } = await render(EInvoicePartnerCard, locale);
      const html = container?.innerHTML ?? "";
      expect(html).not.toContain('data-testid="partner-step-appoint"');
      expect(html).not.toContain('data-testid="partner-self-confirm"');
      expect(html).not.toContain('data-testid="appoint-me"');
      expect(text()).toContain(locale === "en" ? EN_TEST_MODE : AR_TEST_MODE);
      expect(html).toContain('data-testid="partner-verify"');
      await act(async () => root.unmount());
    });

    it(`production (${locale}): appoint step and self-confirm stay`, async () => {
      mocks.partner = partnerView("production");
      const { EInvoicePartnerCard } =
        await import("../../client/src/components/einvoice/EInvoicePartnerCard");
      const { root, text } = await render(EInvoicePartnerCard, locale);
      const html = container?.innerHTML ?? "";
      expect(html).toContain('data-testid="partner-step-appoint"');
      expect(html).toContain('data-testid="partner-self-confirm"');
      expect(html).toContain('data-testid="appoint-me"');
      expect(text()).not.toContain(locale === "en" ? EN_TEST_MODE : AR_TEST_MODE);
      await act(async () => root.unmount());
    });

    it(`unknown (${locale}): no appoint step, no self-confirm, neutral notice only`, async () => {
      mocks.partner = partnerView(null);
      const { EInvoicePartnerCard } =
        await import("../../client/src/components/einvoice/EInvoicePartnerCard");
      const { root, text } = await render(EInvoicePartnerCard, locale);
      const html = container?.innerHTML ?? "";
      expect(html).not.toContain('data-testid="partner-step-appoint"');
      expect(html).not.toContain('data-testid="partner-self-confirm"');
      expect(text()).toContain(locale === "en" ? EN_UNKNOWN : AR_UNKNOWN);
      expect(text()).not.toContain(locale === "en" ? EN_TEST_MODE : AR_TEST_MODE);
      await act(async () => root.unmount());
    });
  }
});

describe("A-Cube connect card: removed link copy by environment", () => {
  it("sandbox (en): a removed link names no EmaraTax action", async () => {
    const view = acubeView("sandbox");
    mocks.acube = { ...view, legalEntity: { ...view.legalEntity, status: "inactive" } };
    const { AcubeConnectCard } =
      await import("../../client/src/components/einvoice/AcubeConnectCard");
    const { root, text } = await render(AcubeConnectCard, "en");
    expect(text()).toContain("The link to A-Cube was removed for this company.");
    expect(text()).not.toContain("Sign in to EmaraTax");
    expect(container?.innerHTML).toContain('data-testid="acube-sync"');
    await act(async () => root.unmount());
  });
});
