// @vitest-environment jsdom
/**
 * T-917: Settings > Approvals showed an always-open 5-control rule form on every document-type
 * card. The form now stays collapsed behind "+ Add rule" (Cancel closes it); a type is "on" only
 * when it has persisted rules, and the self-approval setting stays visible.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  byTestId,
  click,
  COMPANY_ID,
  flush,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale } from "../../client/src/lib/i18n";
import { permissionsForRole, type CompanyRole } from "../../shared/permissions";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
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

async function renderApprovals(role: CompanyRole) {
  setFixtures({
    ...access(role),
    [`${C}/approval-rules`]: {
      rules: [
        {
          id: "r1",
          name: "Bill step 1",
          document_type: "bill",
          min_amount: "0",
          max_amount: null,
          step_order: 1,
          required_permission: "documents.approve",
          required_role: "approver",
          is_active: true,
        },
      ],
      allowSingleMemberSelfApproval: true,
    },
    [`${C}/journal/settings`]: { manualApprovalThreshold: null },
  });
  const mod = await import("../../client/src/pages/settings/Approvals.tsx");
  await renderPage(mod.default);
  await flush(5);
}

describe("T-917 Approvals rule form", () => {
  it("keeps every RuleForm hidden until + Add rule, and Cancel closes it", async () => {
    await renderApprovals("owner");
    for (const doc of ["bill", "purchase_order", "expense_claim"]) {
      expect(byTestId(`approval-rule-form-${doc}`), `${doc} form hidden`).toBeNull();
      expect(byTestId(`approval-rule-open-${doc}`), `${doc} open button`).not.toBeNull();
    }
    expect(
      byTestId("approval-rule-r1") ?? document.querySelector("[data-testid='approval-rule-r1']")
    ).not.toBeNull();

    await click(byTestId("approval-rule-open-bill"));
    expect(byTestId("approval-rule-form-bill")).not.toBeNull();
    expect(byTestId("approval-rule-form-purchase_order")).toBeNull();

    await click(byTestId("approval-rule-cancel-bill"));
    expect(byTestId("approval-rule-form-bill")).toBeNull();
    expect(byTestId("approval-rule-open-bill")).not.toBeNull();
  });

  it("shows one single-member notice and keeps the self-approval switch", async () => {
    await renderApprovals("owner");
    expect(document.querySelectorAll("[data-testid='approvals-single-member-notice']").length).toBe(
      1
    );
    expect(byTestId("switch-self-approval")).not.toBeNull();
  });

  it("offers no add control to a role that cannot manage approvals", async () => {
    await renderApprovals("accountant");
    expect(byTestId("approval-rule-open-bill")).toBeNull();
    expect(byTestId("approval-rule-form-bill")).toBeNull();
  });
});
