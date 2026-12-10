// @vitest-environment jsdom
/**
 * T-324b: Import wizard (preview / validate / commit), Auto-reconcile (apply) and Anomaly
 * detection (scan / dismiss) offered enabled write controls to a read-only viewer; the server
 * answered 403 after the click. Each control now goes through useCompanyPermission().gate with
 * the permission the server rule requires:
 *   - /imports/** preview, validate, commit: ledger.post (import.routes.ts guard)
 *   - /auto-reconcile/apply: ledger.post; /auto-reconcile scan (no policy rule): documents.write
 *   - /anomalies/scan and /anomalies/:id/dismiss (no policy rule): documents.write
 * Behaviour test: render as a viewer (en and ar) and an owner, check the controls.
 */
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPANY,
  COMPANY_ID,
  apiCalls,
  flush,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  setResponse,
  unmountPage,
} from "./helpers/form-harness";
import commonEn from "../../client/src/locales/en/common.json";
import commonAr from "../../client/src/locales/ar/common.json";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { permissionsForRole, type CompanyRole } from "../../shared/permissions";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const common = { en: commonEn, ar: commonAr };
const C = `/api/companies/${COMPANY_ID}`;

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
  (globalThis as any).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (Element.prototype as any).scrollIntoView ??= () => {};
  (Element.prototype as any).hasPointerCapture ??= () => false;
  (Element.prototype as any).releasePointerCapture ??= () => {};
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as any;
});
beforeEach(() => resetHarness());
afterEach(async () => {
  await unmountPage();
  await act(async () => useI18n.getState().setLocale("en"));
});

const access = (role: CompanyRole) => ({
  [`${C}/team/me`]: {
    role,
    permissions: permissionsForRole(role),
    grantableRoles: [],
    viaFirmAccess: false,
  },
});

const JOB = {
  id: "j0000000-0000-4000-8000-000000000324",
  kind: "customers",
  sourceSystem: "generic",
  status: "validated",
  fileName: "customers.csv",
  cutOverDate: null,
  rowCount: 1,
  rows: [{ name: "Acme" }],
  issues: [],
  summary: {},
  result: null,
  createdAt: "2026-11-01T00:00:00.000Z",
};

const MATCH = {
  bankTransactionId: "bt000000-0000-4000-8000-000000000324",
  matchedType: "invoice",
  matchedId: "i0000000-0000-4000-8000-000000000324",
  confidence: 90,
  matchReason: "Exact amount",
  bankDescription: "Transfer",
  bankAmount: 100,
  bankDate: "2026-11-01",
  matchedDescription: "INV-1",
  matchedAmount: 100,
  matchedDate: "2026-11-01",
};

const ANOMALY = {
  id: "a0000000-0000-4000-8000-000000000324",
  type: "duplicate",
  severity: "warning",
  description: "Possible duplicate",
  rule: "duplicate_invoice",
};

const fixtures = (role: CompanyRole) => ({
  [C]: COMPANY,
  [`${C}/imports`]: [],
  [`${C}/anomalies`]: {
    anomalies: [ANOMALY],
    summary: { total: 1, critical: 0, warning: 1, info: 0 },
    scannedAt: null,
  },
  ...access(role),
});

async function renderImportWizard(role: CompanyRole) {
  setFixtures(fixtures(role));
  const mod = await import("../../client/src/pages/ImportWizard.tsx");
  await renderPage(mod.default);
  await flush(5);
}
async function renderImportReview(role: CompanyRole) {
  setFixtures(fixtures(role));
  const mod = await import("../../client/src/pages/import-wizard/ImportReview.tsx");
  await renderPage(mod.default, {
    job: JOB,
    locale: useI18n.getState().locale,
    onValidate: () => {},
    onCommit: () => {},
    isValidating: false,
    isCommitting: false,
  });
  await flush(5);
}
async function renderSuggestions(role: CompanyRole, scan: boolean) {
  setFixtures(fixtures(role));
  setResponse(`${C}/auto-reconcile`, {
    matches: [MATCH],
    autoMatchedCount: 1,
    manualReviewCount: 0,
    totalUnreconciled: 1,
  });
  const mod = await import("../../client/src/pages/AutoReconcile.tsx");
  await renderPage(mod.MatchSuggestions, { companyId: COMPANY_ID, scanRequest: scan ? 1 : 0 });
  await flush(5);
}
async function renderAnomalies(role: CompanyRole) {
  setFixtures(fixtures(role));
  // /anomaly-detection now redirects to Assistant → Review, which mounts the checks embedded.
  const mod = await import("../../client/src/pages/AnomalyDetection.tsx");
  await renderPage(mod.AnomalyChecks, { embedded: true });
  await flush(5);
}

async function renderBankReconciliation(role: CompanyRole) {
  setFixtures({ ...fixtures(role), [`${C}/bank-accounts`]: [] });
  const mod = await import("../../client/src/pages/BankReconciliation.tsx");
  await renderPage(mod.default);
  await flush(5);
}

const el = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
/** The per-finding Dismiss button has no test id; it is the only `shrink-0` button on a finding. */
const dismissButton = () =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
    b.className.includes("shrink-0")
  ) ?? null;

const CASES: Array<{
  name: string;
  run: (role: CompanyRole) => Promise<Array<() => HTMLElement | null>>;
}> = [
  {
    name: "ImportWizard preview",
    run: async (role) => {
      await renderImportWizard(role);
      return [() => el("button-import-preview")];
    },
  },
  {
    name: "ImportReview validate and commit",
    run: async (role) => {
      await renderImportReview(role);
      return [() => el("button-import-validate"), () => el("button-import-commit")];
    },
  },
  {
    name: "AutoReconcile accept",
    run: async (role) => {
      await renderSuggestions(role, true);
      return [
        () => el("button-accept-confident"),
        () => el(`button-accept-${MATCH.bankTransactionId}`),
      ];
    },
  },
  {
    name: "BankReconciliation Match to invoices and bills (header trigger)",
    run: async (role) => {
      await renderBankReconciliation(role);
      return [() => el("button-auto-reconcile")];
    },
  },
  {
    name: "AnomalyDetection scan and dismiss",
    run: async (role) => {
      await renderAnomalies(role);
      return [() => el("button-run-scan"), dismissButton];
    },
  },
];

describe("[T-324b] write controls on Import wizard, Auto-reconcile and Anomaly detection", () => {
  for (const locale of ["en", "ar"] as const) {
    for (const c of CASES) {
      it(`${c.name} (${locale}): a viewer sees them denied with the role reason`, async () => {
        await act(async () => useI18n.getState().setLocale(locale));
        const controls = await c.run("viewer");
        const reason = (common[locale] as Record<string, string>)["common.noPermission"];
        for (const get of controls) {
          const node = get();
          expect(node, c.name).not.toBeNull();
          expect(node!.getAttribute("data-permission-denied")).toBe("true");
          expect(node!.disabled).toBe(true);
          expect(node!.title).toBe(reason);
        }
      }, 60_000);
    }
  }

  for (const c of CASES) {
    it(`${c.name}: an accountant keeps the permitted controls enabled`, async () => {
      const controls = await c.run("accountant");
      for (const get of controls) {
        const node = get();
        expect(node, c.name).not.toBeNull();
        expect(node!.getAttribute("data-permission-denied")).toBeNull();
      }
    }, 60_000);
  }

  it("a viewer's click on an Anomaly scan never posts", async () => {
    await renderAnomalies("viewer");
    el("button-run-scan")!.click();
    await flush(5);
    expect(apiCalls("POST")).toEqual([]);
  });
});
