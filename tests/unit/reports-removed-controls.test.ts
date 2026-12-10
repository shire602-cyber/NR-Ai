// Source inspection is intentional: HomePanel and SetupPanel require the full ReportsPageContext
// and page providers to render, so this test guards the removed controls and kept seams in source.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const read = (relPath: string) => readFileSync(join(root, relPath), "utf8");

describe("Reports removed Home and Setup controls (T-849)", () => {
  it("removes Search library button and Saved views card from HomePanel", () => {
    const home = read("client/src/pages/reports/panels/HomePanel.tsx");
    expect(home).not.toContain("button-report-home-search-open");
    expect(home).not.toContain("reportCenter.openViews");
    expect(home).not.toContain("reportHomeSavedViews");
    expect(home).not.toContain("reportCenter.savedViews");
    expect(home).toContain("input-report-home-search");
  });

  it("removes Report roadmap section from SetupPanel while keeping pack exports", () => {
    const setup = read("client/src/pages/reports/panels/SetupPanel.tsx");
    expect(setup).not.toContain("report-roadmap-title");
    expect(setup).toContain("persona-workspaces-title");
    expect(setup).toContain("button-export-workspace-pack-");
    expect(setup).toContain("button-export-workspace-pack-sheets-");
  });

  it("removes roadmapImpactMeta from model/reportWorkspace.ts", () => {
    const workspaceModel = read("client/src/pages/reports/model/reportWorkspace.ts");
    expect(workspaceModel).not.toContain("roadmapImpactMeta");
  });

  it("keeps reportRoadmapSheet in useReportsWorkspacePack.ts", () => {
    const workspacePack = read("client/src/pages/reports/hooks/useReportsWorkspacePack.ts");
    expect(workspacePack).toContain("reportRoadmapSheet");
  });

  it("removes unused catalog keys from en and ar reportCenter.json", () => {
    const en: Record<string, string> = JSON.parse(read("client/src/locales/en/reportCenter.json"));
    const ar: Record<string, string> = JSON.parse(read("client/src/locales/ar/reportCenter.json"));
    const removedKeys = [
      "reportCenter.searchLibrary",
      "reportCenter.reusableFiltersAndComparisonPresets",
      "reportCenter.openViews",
      "reportCenter.noSavedViewsMatchTheCurrentFilters",
      "reportCenter.reportRoadmap",
      "reportCenter.liveNow",
      "reportCenter.planned",
      "reportCenter.categories",
      "reportCenter.prereqs",
      "reportCenter.topRoadmapPriority",
      "reportCenter.nextReportUnlocks",
      "reportCenter.openArea",
      "reportCenter.allTargetReportsForThisWorkspaceAre",
      "reportCenter.automationUnlocks",
      "reportCenter.workflowDependencies",
      "reportCenter.openNextWorkflow",
      "reportCenter.impactHigh",
      "reportCenter.impactMedium",
      "reportCenter.impactLow",
      "reportCenter.spRoadmapIntro",
      "reportCenter.labelDataSource",
      "reportCenter.labelWorkflowDependency",
      "reportCenter.labelAutomationRule",
      "reportCenter.noPlannedAutomation",
      "reportCenter.noPlannedDependencies",
      "reportCenter.nPlanned",
    ];

    for (const key of removedKeys) {
      expect(key in en).toBe(false);
      expect(key in ar).toBe(false);
    }
  });
});
