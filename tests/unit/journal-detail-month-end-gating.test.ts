// @vitest-environment jsdom
/**
 * T-315: the journal entry detail page (Void / Reverse / Approve) and Month-end close ("Generate
 * closing entries") showed enabled buttons to roles without ledger.post, which the server's
 * journal/** and month-end rules refuse. Behavioural: render as each role and check the controls.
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
let entryId = "j-posted";
vi.mock("wouter", async (orig) => ({
  ...(await orig<typeof import("wouter")>()),
  useParams: () => ({ id: entryId }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const C = `/api/companies/${COMPANY_ID}`;
const REASON = {
  en: "Your role does not allow this action.",
  ar: "دورك الحالي لا يتيح لك تنفيذ هذا الإجراء.",
};

const entry = (id: string, over: Record<string, unknown>) => ({
  id,
  companyId: COMPANY_ID,
  entryNumber: "JE-1",
  date: "2026-03-01T00:00:00Z",
  memo: null,
  status: "posted",
  lifecycleStatus: "posted",
  source: "manual",
  sourceId: null,
  entryKind: "standard",
  approvalStatus: null,
  createdBy: "someone-else",
  reversedByEntryId: null,
  reversalOf: null,
  reversedByEntry: null,
  reversalOfEntry: null,
  createdAt: "2026-03-01T00:00:00Z",
  lines: [],
  ...over,
});

beforeAll(async () => {
  await Promise.all([
    loadLocale("en"),
    loadLocale("ar"),
    import("../../client/src/pages/month-end/YearEndCloseCard"),
  ]);
  (globalThis as any).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as any;
}, 90_000);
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

async function render(role: CompanyRole, locale: "en" | "ar", page: string, id = "j-posted") {
  entryId = id;
  useI18n.getState().setLocale(locale);
  setFixtures({
    [C]: COMPANY,
    ...access(role),
    [`${C}/month-end/checklist`]: { checklist: [] },
    [`${C}/month-end/settings`]: {
      postYearEndClosingEntry: false,
      requireChecklistToLock: false,
      lockThroughDate: null,
      permissions: { canLock: true, canUnlock: false, canReopenHardClose: false },
    },
    "/api/journal/j-posted": entry("j-posted", {}),
    "/api/journal/j-draft": entry("j-draft", {
      status: "draft",
      lifecycleStatus: "draft",
      approvalStatus: "pending",
    }),
  });
  const mod = await import(`../../client/src/pages/${page}.tsx`);
  await renderPage(mod.default);
  await flush(5);
}

const tid = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
const closeButton = () =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
    /preview close|معاينة الإقفال/i.test(b.textContent ?? "")
  ) ?? null;

const DENIED: CompanyRole[] = ["employee", "viewer"];
const ALLOWED: CompanyRole[] = ["bookkeeper", "owner"];
const APPROVER_REASON = {
  en: "Only an owner, admin, accountant or CFO can approve a journal entry.",
  ar: "يمكن لمالك الشركة أو المسؤول أو المحاسب أو المدير المالي فقط اعتماد قيد اليومية.",
};
const SELF_REASON = {
  en: "You prepared this item, so another member must approve it.",
  ar: "أنت من أعدّ هذا البند، لذلك يجب أن يعتمده عضو آخر.",
};

describe("[T-315] journal detail and month-end gate on ledger.post", () => {
  for (const locale of ["en", "ar"] as const) {
    for (const role of DENIED) {
      it(`${locale} ${role}: Void, Reverse, Approve disabled with the reason`, async () => {
        await render(role, locale, "JournalEntryDetail");
        for (const id of ["button-void-entry", "button-reverse-entry"]) {
          const b = tid(id);
          expect(b, id).not.toBeNull();
          expect(b!.disabled, id).toBe(true);
          expect(b!.title).toBe(REASON[locale]);
        }
        await unmountPage();
        await render(role, locale, "JournalEntryDetail", "j-draft");
        const a = tid("button-approve-entry");
        expect(a).not.toBeNull();
        expect(a!.disabled).toBe(true);
        expect(a!.title).toBe(REASON[locale]);
      }, 30_000);

      it(`${locale} ${role}: Generate closing entries disabled with the reason`, async () => {
        await render(role, locale, "MonthEndClose");
        const b = closeButton();
        expect(b).not.toBeNull();
        expect(b!.disabled).toBe(true);
        expect(b!.title).toBe(REASON[locale]);
      }, 30_000);
    }

    for (const role of ALLOWED) {
      it(`${locale} ${role}: the same controls are enabled`, async () => {
        await render(role, locale, "JournalEntryDetail");
        expect(tid("button-void-entry")!.disabled).toBe(false);
        expect(tid("button-reverse-entry")!.disabled).toBe(false);
        await unmountPage();
        if (role === "owner") {
          await render(role, locale, "JournalEntryDetail", "j-draft");
          expect(tid("button-approve-entry")!.disabled).toBe(false);
          await unmountPage();
        }
        await render(role, locale, "MonthEndClose");
        expect(closeButton()!.disabled).toBe(false);
      }, 30_000);
    }
  }

  for (const locale of ["en", "ar"] as const) {
    it(`${locale} bookkeeper: Approve is disabled with the approver-role reason`, async () => {
      await render("bookkeeper", locale, "JournalEntryDetail", "j-draft");
      const a = tid("button-approve-entry");
      expect(a!.disabled).toBe(true);
      expect(a!.title).toBe(APPROVER_REASON[locale]);
    }, 30_000);

    for (const role of ["accountant", "admin", "owner"] as const) {
      it(`${locale} ${role}: Approve is enabled`, async () => {
        await render(role, locale, "JournalEntryDetail", "j-draft");
        expect(tid("button-approve-entry")!.disabled).toBe(false);
      }, 30_000);
    }

    it(`${locale} creator: sees the self-approval reason`, async () => {
      entryId = "j-draft";
      useI18n.getState().setLocale(locale);
      setFixtures({
        [C]: COMPANY,
        [`${C}/team/me`]: {
          role: "accountant",
          permissions: permissionsForRole("accountant"),
          grantableRoles: [],
          viaFirmAccess: false,
          userId: "me",
          soleMember: false,
        },
        "/api/journal/j-draft": entry("j-draft", {
          status: "draft",
          lifecycleStatus: "draft",
          approvalStatus: "pending",
          createdBy: "me",
        }),
      });
      const mod = await import("../../client/src/pages/JournalEntryDetail.tsx");
      await renderPage(mod.default);
      await flush(5);
      const a = tid("button-approve-entry");
      expect(a!.disabled).toBe(true);
      expect(a!.title).toBe(SELF_REASON[locale]);
    }, 30_000);
  }
});
