// @vitest-environment jsdom
/**
 * T-1096: Settings > Approvals warns (without blocking saves) when an approval limit is set
 * and fewer than two active company team members can approve that kind of entry.
 */
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  apiCalls,
  byTestId,
  click,
  COMPANY_ID,
  flush,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  setGetHandler,
  type,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { approverRoles, countApprovers } from "../../client/src/lib/approval-approvers";
import { permissionsForRole, type CompanyRole } from "../../shared/permissions";

vi.mock("../../client/src/lib/queryClient", () => {
  const mock = formHarnessQueryClientMock();
  mock.queryClient.setDefaultOptions({
    queries: {
      retry: false,
      staleTime: Infinity,
      queryFn: async ({ queryKey }) => {
        const url = queryKey
          .filter((p) => p !== undefined && p !== null && typeof p !== "object")
          .map(String)
          .join("/")
          .replace(/\/+/g, "/");
        return mock.apiRequest("GET", url);
      },
    },
    mutations: { retry: false },
  });
  return mock;
});
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.setConfig({ testTimeout: 120_000 });

const C = `/api/companies/${COMPANY_ID}`;

interface TeamMemberFixture {
  id: string;
  userId: string;
  companyId: string;
  role: CompanyRole;
  createdAt: string;
  user: { id: string; email: string; name: string };
}

interface RuleFixture {
  id: string;
  name: string;
  document_type: string;
  min_amount: string;
  max_amount: string | null;
  step_order: number;
  required_permission: string;
  required_role: string | null;
  is_active: boolean;
}

function member(userId: string, role: CompanyRole, name: string): TeamMemberFixture {
  return {
    id: `member-${userId}`,
    userId,
    companyId: COMPANY_ID,
    role,
    createdAt: "2026-01-01T00:00:00.000Z",
    user: { id: userId, email: `${userId}@example.test`, name },
  };
}

const billApproverRule: RuleFixture = {
  id: "r-bill-1",
  name: "Supplier bills, step 1",
  document_type: "bill",
  min_amount: "0",
  max_amount: null,
  step_order: 1,
  required_permission: "documents.approve",
  required_role: "approver",
  is_active: true,
};

function baseFixtures(options: {
  role?: CompanyRole;
  members?: TeamMemberFixture[];
  rules?: RuleFixture[];
  manualApprovalThreshold?: string | null;
  extra?: Record<string, unknown>;
}): Record<string, unknown> {
  const role = options.role ?? "owner";
  const fixtures: Record<string, unknown> = {
    [`${C}/team/me`]: {
      role,
      permissions: permissionsForRole(role),
      grantableRoles: [],
      viaFirmAccess: false,
    },
    [`${C}/approval-rules`]: {
      rules: options.rules ?? [],
      allowSingleMemberSelfApproval: true,
    },
    [`${C}/journal/settings`]: {
      manualApprovalThreshold: options.manualApprovalThreshold ?? null,
    },
    ...(options.extra ?? {}),
  };
  if (options.members !== undefined) {
    fixtures[`${C}/team`] = options.members;
  }
  return fixtures;
}

async function mountApprovals() {
  const mod = await import("../../client/src/pages/settings/Approvals.tsx");
  await renderPage(mod.default);
  await flush(5);
}

beforeAll(async () => {
  await loadLocale("en");
  await loadLocale("ar");
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false;
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = () => {};
  }
  if (!window.matchMedia) {
    window.matchMedia = (query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addListener() {},
        removeListener() {},
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent: () => false,
      }) as MediaQueryList;
  }
});

beforeEach(async () => {
  resetHarness();
  await act(async () => {
    useI18n.getState().setLocale("en");
  });
});

afterEach(async () => {
  await unmountPage();
  await act(async () => {
    useI18n.getState().setLocale("en");
  });
});

describe("T-1096 Approvals approver count warning", () => {
  it("warns on journal limit when only one member can approve", async () => {
    setFixtures(baseFixtures({ members: [member("u1", "owner", "Owner One")] }));
    await mountApprovals();

    await type(byTestId("input-journal-threshold"), "5000");
    await flush();

    const warning = byTestId("approvers-warning-journal");
    expect(warning).not.toBeNull();
    expect(warning?.textContent).toContain("Nobody can approve their own entries");
    expect(warning?.querySelector('a[href="/team"]')).not.toBeNull();
  });

  it("does not warn on journal limit when two members can approve", async () => {
    setFixtures(
      baseFixtures({
        members: [member("u1", "owner", "Owner One"), member("u2", "accountant", "Accountant Two")],
      })
    );
    await mountApprovals();

    await type(byTestId("input-journal-threshold"), "5000");
    await flush();

    expect(byTestId("approvers-warning-journal")).toBeNull();
  });

  it("does not warn on journal limit when the limit is off", async () => {
    setFixtures(
      baseFixtures({
        members: [member("u1", "owner", "Owner One")],
        manualApprovalThreshold: null,
      })
    );
    await mountApprovals();

    expect(byTestId("approvers-warning-journal")).toBeNull();
  });

  it("shows no warning while the team query is still loading", async () => {
    const fixtures = baseFixtures({ rules: [billApproverRule] });
    setGetHandler((url) => {
      if (url === `${C}/team`) return new Promise(() => {});
      return fixtures[url] ?? [];
    });
    await mountApprovals();

    await type(byTestId("input-journal-threshold"), "5000");
    await flush();

    expect(byTestId("approvers-warning-journal")).toBeNull();
    expect(byTestId("approvers-warning-bill")).toBeNull();
  });

  it("shows no warning when the team query fails", async () => {
    const fixtures = baseFixtures({ rules: [billApproverRule] });
    setGetHandler((url) => {
      if (url === `${C}/team`) return Promise.reject(new Error("Forbidden"));
      return fixtures[url] ?? [];
    });
    await mountApprovals();

    await type(byTestId("input-journal-threshold"), "5000");
    await flush();

    expect(byTestId("approvers-warning-journal")).toBeNull();
    expect(byTestId("approvers-warning-bill")).toBeNull();
  });

  it("does not count pending invitations toward eligible approvers", async () => {
    setFixtures(
      baseFixtures({
        members: [member("u1", "owner", "Owner One")],
        extra: {
          [`${C}/team/invitations`]: [
            {
              id: "i1",
              email: "x@example.test",
              role: "approver",
              status: "pending",
              expired: false,
            },
          ],
        },
      })
    );
    await mountApprovals();

    await type(byTestId("input-journal-threshold"), "5000");
    await flush();

    expect(byTestId("approvers-warning-journal")).not.toBeNull();
  });

  it("renders the warning in Arabic when Arabic locale is active", async () => {
    await act(async () => {
      useI18n.getState().setLocale("ar");
    });
    setFixtures(baseFixtures({ members: [member("u1", "owner", "Owner One")] }));
    await mountApprovals();

    await type(byTestId("input-journal-threshold"), "5000");
    await flush();

    const warning = byTestId("approvers-warning-journal");
    expect(warning).not.toBeNull();
    expect(warning?.textContent).toContain("لا يستطيع أحد");
  });

  it("still saves the journal limit while the warning is shown", async () => {
    setFixtures(baseFixtures({ members: [member("u1", "owner", "Owner One")] }));
    await mountApprovals();

    await type(byTestId("input-journal-threshold"), "5000");
    await flush();
    expect(byTestId("approvers-warning-journal")).not.toBeNull();

    await click(byTestId("button-save-journal-threshold"));

    const puts = apiCalls("PUT");
    const saved = puts.find((call) => call.url === `${C}/journal/settings`);
    expect(saved).toBeDefined();
    expect(saved?.body).toEqual({ manualApprovalThreshold: "5000" });
  });

  it("warns on an active bill rule when only one member can approve it", async () => {
    setFixtures(
      baseFixtures({
        members: [member("u1", "owner", "Owner One")],
        rules: [billApproverRule],
      })
    );
    await mountApprovals();

    expect(byTestId("approvers-warning-bill")).not.toBeNull();
  });

  it("does not warn on an active bill rule when two members can approve it", async () => {
    setFixtures(
      baseFixtures({
        members: [member("u1", "owner", "Owner One"), member("u2", "approver", "Approver Two")],
        rules: [billApproverRule],
      })
    );
    await mountApprovals();

    expect(byTestId("approvers-warning-bill")).toBeNull();
  });

  it("countApprovers counts eligible distinct members per kind and role", () => {
    const team = [
      { userId: "u1", role: "owner" },
      { userId: "u2", role: "approver" },
      { userId: "u3", role: "employee" },
    ];
    expect(countApprovers(team, "bill", "approver")).toBe(2);
    expect(countApprovers(team, "journal")).toBe(1);
    expect(approverRoles("journal")).toEqual(["owner", "admin", "accountant"]);
    expect(approverRoles("bill", "approver")).toEqual(["owner", "approver"]);

    const afterRemovalWithDuplicate = [
      { userId: "u1", role: "owner" },
      { userId: "u1", role: "owner" },
    ];
    expect(countApprovers(afterRemovalWithDuplicate, "bill", "approver")).toBe(1);
    expect(countApprovers(afterRemovalWithDuplicate, "journal")).toBe(1);
  });
});
