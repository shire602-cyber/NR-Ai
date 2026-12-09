// @vitest-environment jsdom
/**
 * T-324a: Cost centres, the Task list and the Document vault had no permission checks. Their
 * mutating APIs fall to the server default (`documents.write`, companyRolePolicy), so a viewer saw
 * live Add / Edit / Delete / Upload controls and got a 403 after the click. Each mutating control
 * now spreads `useCompanyPermission().gate("documents.write")`: disabled with the role reason for
 * a viewer, enabled for roles that hold documents.write. Reads and exports stay enabled.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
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
  useI18n.getState().setLocale("en");
});

const access = (role: CompanyRole) => ({
  [`${C}/team/me`]: {
    role,
    permissions: permissionsForRole(role),
    grantableRoles: [],
    viaFirmAccess: false,
  },
});

const CC = {
  id: "cc000000-0000-4000-8000-000000000001",
  companyId: COMPANY_ID,
  code: "CC-1",
  name: "Marketing",
  nameAr: null,
  type: "cost_centre",
  description: null,
  parentId: null,
  isActive: true,
};
const DOC = {
  id: "d0000000-0000-4000-8000-000000000001",
  companyId: COMPANY_ID,
  name: "Trade licence",
  nameAr: null,
  category: "license",
  description: null,
  fileUrl: "/files/x.pdf",
  fileName: "x.pdf",
  fileSize: 100,
  mimeType: "application/pdf",
  expiryDate: null,
  reminderDays: 30,
  reminderSent: false,
  tags: null,
  isArchived: false,
  uploadedBy: null,
  createdAt: "2026-11-01T00:00:00.000Z",
};
const TASK = {
  id: "t0000000-0000-4000-8000-000000000001",
  companyId: COMPANY_ID,
  title: "Collect receipts",
  titleAr: null,
  description: null,
  category: "other",
  priority: "medium",
  status: "pending",
  dueDate: "2099-01-01T00:00:00.000Z",
  reminderDate: null,
  isRecurring: false,
  recurrencePattern: null,
  completedAt: null,
  notes: null,
  createdAt: "2026-11-01T00:00:00.000Z",
};
const OBLIGATION = {
  id: "o0000000-0000-4000-8000-000000000001",
  source: "generated",
  obligationType: "vat_return",
  title: "VAT return",
  titleAr: null,
  dueDate: "2099-01-28T00:00:00.000Z",
  status: "upcoming",
  statusDerived: false,
  legalSource: null,
  description: "",
  completedAt: null,
};

const FIXTURES: Record<string, unknown> = {
  [C]: COMPANY,
  [`${C}/cost-centers`]: [CC],
  [`${C}/documents`]: [DOC],
};

/** Mutating controls each page must gate, and reads that must stay enabled (by data-testid). */
const PAGES: Record<
  string,
  { load: () => Promise<any>; props?: object; write: string[]; read: string[] }
> = {
  CostCenters: {
    load: () => import("../../client/src/pages/CostCenters"),
    write: ["button-add-cost-center", `button-edit-cost-center-${CC.id}`],
    read: [],
  },
  DocumentVault: {
    load: () => import("../../client/src/pages/DocumentVault"),
    write: ["button-upload-document", `button-delete-${DOC.id}`],
    read: [`button-view-${DOC.id}`, `button-download-${DOC.id}`],
  },
  TaskListPanel: {
    load: async () => {
      const m = await import("../../client/src/pages/TaskCenter");
      return { default: m.TaskListPanel };
    },
    props: { manualTasks: [TASK], obligations: [OBLIGATION], companyId: COMPANY_ID, ready: true },
    write: ["button-add-task", `checkbox-task-${TASK.id}`, `button-task-na-${OBLIGATION.id}`],
    read: [],
  },
};

const el = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const isDisabled = (e: HTMLElement) =>
  (e as HTMLButtonElement).disabled || e.getAttribute("aria-disabled") === "true";

async function renderAs(role: CompanyRole, page: string, locale: "en" | "ar") {
  useI18n.getState().setLocale(locale);
  setFixtures({ ...FIXTURES, ...access(role) });
  const def = PAGES[page];
  const mod = await def.load();
  await renderPage(mod.default, def.props ?? {});
  await flush(5);
}

const REASON = {
  en: /role does not allow/i,
  ar: /دورك الحالي/,
};

describe("[T-324a] documents.write gating on Cost centres, Task list and Document vault", () => {
  for (const locale of ["en", "ar"] as const) {
    for (const page of Object.keys(PAGES)) {
      it(`${page} (${locale}): a viewer sees every write control disabled with the reason`, async () => {
        await renderAs("viewer", page, locale);
        const def = PAGES[page];
        for (const id of def.write) {
          const node = el(id);
          expect(node, `${page}: ${id}`).not.toBeNull();
          expect(isDisabled(node!), `${page}: ${id} disabled`).toBe(true);
          expect(node!.getAttribute("data-permission-denied"), id).toBe("true");
          expect(node!.title, id).toMatch(REASON[locale]);
        }
        for (const id of def.read) {
          const node = el(id);
          expect(node, `${page}: ${id}`).not.toBeNull();
          expect(isDisabled(node!), `${page}: ${id}`).toBe(false);
        }
      }, 120_000);
    }
  }

  for (const role of ["owner", "employee"] as const) {
    for (const page of Object.keys(PAGES)) {
      it(`${page}: ${role} (documents.write) keeps the controls enabled`, async () => {
        expect(permissionsForRole(role)).toContain("documents.write");
        await renderAs(role, page, "en");
        for (const id of PAGES[page].write) {
          const node = el(id);
          expect(node, id).not.toBeNull();
          expect(isDisabled(node!), id).toBe(false);
          expect(node!.hasAttribute("data-permission-denied"), id).toBe(false);
        }
        expect(document.querySelectorAll('[data-permission-denied="true"]').length).toBe(0);
      }, 120_000);
    }
  }
});
