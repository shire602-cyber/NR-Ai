// @vitest-environment jsdom
/**
 * T-946: saved reconciliation table headers, collapsed import history disclosure,
 * and "Ledger account" column copy on the Bank accounts screen.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPANY_ID,
  byTestId,
  click,
  flushUntil,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const C = `/api/companies/${COMPANY_ID}`;
const IMPORTS_PATH = `${C}/bank-statements/imports`;
const RECONCILIATIONS_PATH = `${C}/bank-accounts/a1/reconciliations`;
const ACCOUNTS = [
  {
    id: "a1",
    nameEn: "Operating",
    bankName: "Emirates NBD",
    accountNumber: "111",
    iban: "AE070331234567890123456",
    currency: "AED",
    glAccountId: null,
    isActive: true,
    openingBalance: 0,
    openingBalanceDate: null,
  },
  {
    id: "a2",
    nameEn: "Savings",
    bankName: "Mashreq",
    accountNumber: "222",
    iban: null,
    currency: "USD",
    glAccountId: null,
    isActive: true,
    openingBalance: 0,
    openingBalanceDate: null,
  },
];

let BankAccountsPage: typeof import("../../client/src/pages/BankAccounts").default;

beforeAll(async () => {
  await loadLocale("en");
  await loadLocale("ar");
  BankAccountsPage = (await import("../../client/src/pages/BankAccounts")).default;
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.matchMedia ??= (query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    }) as MediaQueryList;
}, 90_000);

beforeEach(() => {
  resetHarness();
  useI18n.setState({ locale: "en" });
});

afterEach(async () => {
  await unmountPage();
  const { queryClient } = (await import("../../client/src/lib/queryClient")) as unknown as {
    queryClient: import("@tanstack/react-query").QueryClient;
  };
  await queryClient.cancelQueries();
  queryClient.clear();
  useI18n.setState({ locale: "en" });
});

async function mount() {
  await renderPage(BankAccountsPage);
  await flushUntil(
    () => !!byTestId("input-search-bank-accounts") || !!byTestId("bank-accounts-error")
  );
}

/** Open the first account's statement dialog and wait for its on-demand body. */
async function openStatement() {
  await click(document.querySelector('button[aria-label="Reconciliation statement"]'));
  await flushUntil(() => document.getElementById("st-close") !== null);
  expect(document.getElementById("st-close")).not.toBeNull();
  return document.querySelector('[role="dialog"]')!;
}

describe("T-946 bank accounts and statement dialog tidy", { timeout: 90_000 }, () => {
  it("renders column headers on the saved reconciliations table", async () => {
    const saved = {
      id: "r1",
      periodEnd: "2026-03-31",
      statementClosingBalance: 100,
      difference: 0,
      status: "draft",
      signedOffAt: null,
    };
    setFixtures({
      [`${C}/bank-accounts`]: ACCOUNTS,
      [IMPORTS_PATH]: [],
      [RECONCILIATIONS_PATH]: [saved],
    });
    await mount();
    const dialog = await openStatement();
    await flushUntil(() => dialog.textContent?.includes("2026-03-31") === true);

    const table = dialog.querySelector("table");
    expect(table).not.toBeNull();
    const headers = [...table!.querySelectorAll("thead th")].map((th) => th.textContent?.trim());
    expect(headers).toEqual([
      "Period end",
      "Statement closing balance",
      "Difference",
      "Status",
      "Actions",
    ]);
  });

  it("renders import history collapsed by default while keeping the table mounted", async () => {
    const batch = {
      id: "b1",
      bankAccountId: "a1",
      fileName: "march.csv",
      rowCount: 3,
      importedCount: 3,
      status: "completed",
      continuityWarning: null,
      createdAt: "2026-03-01T00:00:00Z",
      removedCount: null,
    };
    setFixtures({ [`${C}/bank-accounts`]: ACCOUNTS, [IMPORTS_PATH]: [batch] });
    await mount();
    await flushUntil(() => document.body.textContent?.includes("march.csv") === true);

    const section = document.querySelector("section");
    expect(section).not.toBeNull();
    const trigger = section!.querySelector("button[aria-expanded]");
    expect(trigger).not.toBeNull();
    expect(trigger!.textContent?.trim()).toBe("Import history");
    expect(trigger!.getAttribute("aria-expanded")).toBe("false");
    expect(trigger!.getAttribute("data-state")).toBe("closed");

    const contentId = trigger!.getAttribute("aria-controls");
    expect(contentId).toBeTruthy();
    const region = document.getElementById(contentId!);
    expect(region).not.toBeNull();
    expect(region!.hasAttribute("hidden")).toBe(true);
    expect(region!.getAttribute("data-state")).toBe("closed");
    expect(region!.querySelector("table")).not.toBeNull();
    expect(region!.textContent).toContain("march.csv");
  });

  it('labels the account table column "Ledger account" instead of "GL account" in English', async () => {
    setFixtures({ [`${C}/bank-accounts`]: ACCOUNTS, [IMPORTS_PATH]: [] });
    await mount();

    const accountsTable = document.querySelector("table");
    expect(accountsTable).not.toBeNull();
    const headers = [...accountsTable!.querySelectorAll("thead th")].map((th) =>
      th.textContent?.trim()
    );
    expect(headers).toContain("Ledger account");
    expect(headers).not.toContain("GL account");
  });
});
