// @vitest-environment jsdom
/**
 * T-835: plain import wizard result and review screen.
 * Behaviour test: renders the real component with fixtures.
 */
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPANY,
  COMPANY_ID,
  buttonByText,
  byTestId,
  click,
  flush,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { permissionsForRole } from "../../shared/permissions";
import type { Issue, Job } from "../../client/src/pages/ImportWizard";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const C = `/api/companies/${COMPANY_ID}`;

const fixtures = {
  [C]: COMPANY,
  [`${C}/team/me`]: {
    role: "accountant" as const,
    permissions: permissionsForRole("accountant"),
    grantableRoles: [],
    viaFirmAccess: false,
  },
};

const baseJob: Job = {
  id: "j0000000-0000-4000-8000-000000000835",
  kind: "customers",
  sourceSystem: "generic",
  status: "previewed",
  fileName: "customers.csv",
  cutOverDate: null,
  rowCount: 1,
  rows: [{ name: "Acme" }],
  issues: [],
  summary: { mapping: { name: "Name" } },
  result: null,
  createdAt: "2026-11-01T00:00:00.000Z",
};

beforeAll(async () => {
  await loadLocale("en");
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView ??= () => {};
});

beforeEach(async () => {
  resetHarness();
  await act(async () => useI18n.getState().setLocale("en"));
});

afterEach(async () => {
  await unmountPage();
  await act(async () => useI18n.getState().setLocale("en"));
});

async function renderImportReview(job: Job) {
  setFixtures(fixtures);
  const mod = await import("../../client/src/pages/import-wizard/ImportReview.tsx");
  await renderPage(mod.default, {
    job,
    locale: "en",
    onValidate: () => {},
    onCommit: () => {},
    isValidating: false,
    isCommitting: false,
  });
  await flush(5);
}

describe("[T-835] import review plain result screen", () => {
  it("the summary renders the created and skipped counts", async () => {
    await renderImportReview({
      ...baseJob,
      status: "committed",
      result: { created: 3, skipped: 1 },
    });
    const summary = byTestId("text-import-result-summary");
    expect(summary).not.toBeNull();
    expect(summary!.textContent).toContain("3");
    expect(summary!.textContent).toContain("1");
  });

  it("Technical details is collapsed", async () => {
    await renderImportReview({
      ...baseJob,
      status: "committed",
      result: { created: 3, skipped: 1 },
    });
    const details = [...document.querySelectorAll("details")].find(
      (el) => el.querySelector("summary")?.textContent?.trim() === "Technical details"
    );
    expect(details).toBeDefined();
    expect(details!.open).toBe(false);
  });

  it("errors are capped at 10 with show-all", async () => {
    const issues: Issue[] = Array.from({ length: 15 }, (_, i) => ({
      level: "error",
      row: i + 1,
      code: "INVALID_AMOUNT",
      message: "x",
    }));
    await renderImportReview({
      ...baseJob,
      status: "previewed",
      rowCount: 15,
      issues,
    });
    const errorList = () => document.querySelector("ul");
    expect(errorList()).not.toBeNull();
    expect(errorList()!.querySelectorAll("li").length).toBe(10);
    const showAllButton = buttonByText(/^Show all errors \(15\)$/);
    expect(showAllButton).not.toBeNull();
    await click(showAllButton);
    expect(errorList()!.querySelectorAll("li").length).toBe(15);
  });

  it("omits the summary when no created or skipped count exists and links to accounts", async () => {
    await renderImportReview({
      ...baseJob,
      kind: "trial_balance",
      status: "committed",
      result: { entryId: "je-1", lines: 4 },
    });
    expect(byTestId("text-import-result-summary")).toBeNull();
    const link = document.querySelector<HTMLAnchorElement>('a[href="/chart-of-accounts"]');
    expect(link).not.toBeNull();
    expect(link!.textContent?.trim()).toBe("View chart of accounts");
  });

  it("Show details is collapsed by default", async () => {
    await renderImportReview(baseJob);
    const details = [...document.querySelectorAll("details")].find(
      (el) => el.querySelector("summary")?.textContent?.trim() === "Show details"
    );
    expect(details).toBeDefined();
    expect(details!.open).toBe(false);
  });
});
