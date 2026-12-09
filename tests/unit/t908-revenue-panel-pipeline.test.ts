// @vitest-environment jsdom
// T-908: RevenueGrowthPanel renders on /firm/pipeline (LeadPipeline) and not in PracticePlanTab.
import {
  flushUntil,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActiveCompanyProvider } from "../../client/src/components/ActiveCompanyProvider";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import LeadPipeline from "../../client/src/pages/firm/LeadPipeline";
import { PracticePlanTab } from "../../client/src/pages/firm/PracticePlanTab";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());

const pipeline = {
  leads: [],
  byStage: { prospect: [], contacted: [], interested: [], converted: [], lost: [] },
  stageCounts: { prospect: 0, contacted: 0, interested: 0, converted: 0, lost: 0 },
  conversionRate: 0,
  avgDaysToConvert: null,
  totalLeads: 0,
};

const growthDashboard = {
  summary: {
    estimated: 0,
    accepted: 0,
    completed: 0,
    missed: 0,
    openCount: 0,
  },
  opportunities: [],
};

const bookkeeperDashboard = {
  generatedAt: "2026-11-01T00:00:00Z",
  summary: {
    totalClients: 0,
    critical: 0,
    attention: 0,
    onTrack: 0,
    vatDue28Days: 0,
    corporateTaxDue90Days: 0,
    bookkeepingBlocked: 0,
  },
  vatCohorts: [],
  clients: [],
};

function PracticePlanTabHarness() {
  return createElement(ActiveCompanyProvider, null, createElement(PracticePlanTab));
}

describe("RevenueGrowthPanel placement (T-908)", () => {
  afterEach(async () => {
    await unmountPage();
    resetHarness();
  });

  it("renders the revenue growth panel on the pipeline page", async () => {
    await loadLocale("en");
    useI18n.getState().setLocale("en");
    setFixtures({
      "/api/firm/pipeline": pipeline,
      "/api/firm/growth-opportunities": growthDashboard,
    });
    await renderPage(LeadPipeline);
    await flushUntil(() => !!document.body.textContent?.includes("Revenue growth"));
    expect(document.body.textContent).toContain("Revenue growth");
  }, 60_000);

  it("does not render the revenue growth panel in the practice plan tab", async () => {
    await loadLocale("en");
    useI18n.getState().setLocale("en");
    setFixtures({
      "/api/companies": [],
      "/api/firm/pipeline": pipeline,
      "/api/firm/growth-opportunities": growthDashboard,
      "/api/firm/clients": [],
      "/api/firm/bookkeeper-dashboard": bookkeeperDashboard,
      "/api/firm/vat-workpapers": { workpapers: [] },
      "/api/firm/context": { membership: null },
    });
    await renderPage(PracticePlanTabHarness);
    await flushUntil(
      () =>
        !!document.querySelector('[data-testid="practice-plan-tab"]') &&
        !!document.body.textContent?.includes("VAT submission workspace")
    );
    expect(document.body.textContent).not.toContain("Revenue growth");
  }, 60_000);
});
