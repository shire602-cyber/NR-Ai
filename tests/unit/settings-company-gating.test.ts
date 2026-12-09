// @vitest-environment jsdom
/**
 * T-322: Bank accounts, Invoice templates and Payment reminders showed their write controls to
 * roles the server refuses (companyRolePolicy: MUT companies/* /bank-accounts/**, PUT|PATCH
 * companies/*, MUT reminder-settings/**, MUT invoice-templates/** all need settings.company).
 * Each mutating control now spreads useCompanyPermission().gate("settings.company"): disabled,
 * with `common.noPermission` as its title and data-permission-denied. Reads still render.
 *
 * Behavioural: render each page as an accountant (no settings.company) and as an owner, in en and ar.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  byTestId,
  COMPANY,
  COMPANY_ID,
  flush,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { act } from "react";
import { permissionsForRole, type CompanyRole } from "../../shared/permissions";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());
vi.mock("../../client/src/hooks/useSubscription", () => ({
  useSubscription: () => ({
    subscription: null,
    usage: null,
    limits: null,
    tierName: "enterprise",
    isFreeTier: false,
    canAccess: () => true,
    canWrite: () => true,
    getRequiredTier: () => "starter",
    isLoading: false,
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The first render of each page imports its whole component tree (slow on a loaded machine).
vi.setConfig({ testTimeout: 120_000 });

const C = `/api/companies/${COMPANY_ID}`;

beforeAll(async () => {
  await loadLocale("en");
  await loadLocale("ar");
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
  await act(async () => useI18n.getState().setLocale("en"));
  await unmountPage();
});

const access = (role: CompanyRole) => ({
  [`${C}/team/me`]: {
    role,
    permissions: permissionsForRole(role),
    grantableRoles: [],
    viaFirmAccess: false,
  },
});

const BANK = {
  id: "ba000000-0000-4000-8000-000000000001",
  nameEn: "Operating account",
  bankName: "Emirates NBD",
  accountNumber: "123456",
  iban: "AE070331234567890123456",
  currency: "AED",
  glAccountId: "gl000000-0000-4000-8000-000000000001",
  isActive: true,
  openingBalance: 0,
  openingBalanceDate: null,
};
const GL = {
  id: BANK.glAccountId,
  code: "1010",
  nameEn: "Bank",
  type: "asset",
  subType: "bank",
  isActive: true,
};
const TEMPLATE = {
  id: "t0000000-0000-4000-8000-000000000001",
  companyId: COMPANY_ID,
  name: "Standard",
  layout: "standard",
  primaryColor: "#0f766e",
  isDefault: true,
  headerText: "",
  footerText: "",
  termsText: "",
  bankDetails: "",
};
const RULE = {
  id: "r0000000-0000-4000-8000-000000000001",
  companyId: COMPANY_ID,
  reminderType: "payment_followup",
  isEnabled: true,
  language: "contact",
  daysBeforeDue: 0,
  daysAfterDue: 3,
  repeatIntervalDays: 7,
  maxReminders: 3,
};

const FIXTURES: Record<string, unknown> = {
  [C]: COMPANY,
  [`${C}/bank-accounts`]: [BANK],
  [`${C}/accounts`]: [GL],
  [`${C}/bank-statements/imports`]: [],
  [`${C}/invoice-templates`]: [TEMPLATE],
  [`${C}/reminder-settings`]: [RULE],
  [`${C}/email-outbox/status`]: { configured: true },
};

const PAGES: Array<{ name: string; file: string; exportName?: string; props?: object }> = [
  { name: "BankAccounts", file: "BankAccounts" },
  { name: "InvoiceTemplates", file: "InvoiceTemplates" },
  {
    name: "Reminders",
    file: "Reminders",
    exportName: "AutomaticEmailRules",
    props: { companyId: COMPANY_ID },
  },
];

/** Controls that write, by test id: each must carry the gate on a role without settings.company. */
const MUTATING: Record<string, string[]> = {
  BankAccounts: ["button-add-bank-account"],
  InvoiceTemplates: ["button-save-branding", "input-invoice-title"],
  Reminders: ["button-create-reminder", `switch-enable-${RULE.id}`],
};
/** Controls that read or run server-gated-otherwise actions and stay enabled for everyone. */
const READ_ONLY: Record<string, string[]> = {
  Reminders: ["button-run-reminders"],
};

async function renderAs(role: CompanyRole, page: (typeof PAGES)[number], locale: "en" | "ar") {
  setFixtures({ ...FIXTURES, ...access(role) });
  await act(async () => useI18n.getState().setLocale(locale));
  const mod = await import(`../../client/src/pages/${page.file}.tsx`);
  await renderPage(page.exportName ? mod[page.exportName] : mod.default, page.props);
  await flush(5);
}

const denied = (el: HTMLElement | null) => el?.hasAttribute("data-permission-denied") ?? false;

describe("settings.company gating on Bank accounts, Invoice templates and Reminders", () => {
  for (const locale of ["en", "ar"] as const) {
    for (const page of PAGES) {
      it(`${page.name} (${locale}): accountant sees denied write controls`, async () => {
        await renderAs("accountant", page, locale);
        for (const id of MUTATING[page.name]) {
          const el = byTestId(id);
          expect(el, `${id} renders`).not.toBeNull();
          // Form fields are only disabled; buttons and switches carry the full gate.
          if (id.startsWith("button-") || id.startsWith("switch-")) {
            expect(denied(el), `${id} data-permission-denied`).toBe(true);
          }
          expect((el as HTMLButtonElement).disabled || el!.hasAttribute("data-disabled")).toBe(
            true
          );
          if (id.startsWith("button-")) {
            expect(el!.getAttribute("title")).toBeTruthy();
          }
        }
        for (const id of READ_ONLY[page.name] ?? []) {
          expect(denied(byTestId(id))).toBe(false);
        }
      });

      it(`${page.name} (${locale}): owner has no denied control`, async () => {
        await renderAs("owner", page, locale);
        for (const id of MUTATING[page.name]) {
          expect(byTestId(id), `${id} renders`).not.toBeNull();
        }
        expect(document.querySelectorAll("[data-permission-denied]").length).toBe(0);
      });
    }
  }
});
