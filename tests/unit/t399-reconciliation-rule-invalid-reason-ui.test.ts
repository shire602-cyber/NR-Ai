// @vitest-environment jsdom
/**
 * T-399: a saved regex rule that the safe matcher refuses is skipped by auto-match; the rules
 * screen shows why (invalidReason from the list response) instead of failing silently.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { permissionsForRole } from "../../shared/permissions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY = "11111111-1111-4111-8111-111111111111";

vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: COMPANY, company: { id: COMPANY, name: "Co" } }),
}));
vi.mock("@/hooks/useSubscription", () => ({
  useSubscription: () => ({ canAccess: () => true, getRequiredTier: () => "pro" }),
}));

import { loadLocale } from "../../client/src/lib/i18n";
import { companyAccessQueryKey } from "../../client/src/lib/auth";
import { ReconciliationRulesPanel } from "../../client/src/pages/ReconciliationRules";

let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
});

const baseRule = {
  companyId: COMPANY,
  priority: 0,
  matchField: "description",
  matchType: "regex",
  accountId: null,
  vatTreatment: "none",
  requireReview: false,
  direction: "any",
  category: null,
  memo: null,
  isActive: true,
  timesApplied: 0,
  createdAt: "2026-01-01",
};

async function render(rules: unknown[]) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  qc.setQueryData(companyAccessQueryKey(COMPANY), {
    role: "owner",
    permissions: permissionsForRole("owner"),
    grantableRoles: [],
    viaFirmAccess: false,
  });
  const rulesKey = ["/api/companies", COMPANY, "reconciliation-rules"];
  qc.setQueryData(rulesKey, rules);
  qc.setQueryData([...rulesKey, "suggestions"], []);
  qc.setQueryData(["/api/companies", COMPANY, "accounts"], []);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client: qc }, createElement(ReconciliationRulesPanel))
    );
  });
}

describe("T-399: invalid saved regex rule is explained on the rules screen", () => {
  it("shows the reason on the invalid rule only", async () => {
    await render([
      {
        ...baseRule,
        id: "bad",
        name: "Legacy lookahead",
        matchValue: "(?=a)b",
        invalidReason: "Lookarounds and named groups are not allowed",
      },
      { ...baseRule, id: "good", name: "Uber", matchValue: "^uber", invalidReason: null },
    ]);
    const bad = container.querySelector("[data-testid='rule-invalid-bad']");
    expect(bad).not.toBeNull();
    expect(bad?.textContent).toContain("Pattern not supported, rule is skipped");
    expect(bad?.textContent).toContain("Lookarounds and named groups are not allowed");
    expect(container.querySelector("[data-testid='rule-invalid-good']")).toBeNull();
  });
});
