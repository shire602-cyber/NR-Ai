// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import {
  byTestId,
  flushUntil,
  formHarnessQueryClientMock,
  renderPage,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";
import GrowthDashboard from "../../client/src/pages/admin/GrowthDashboard";
import en from "../../client/src/locales/en/adminConsole.json";
import ar from "../../client/src/locales/ar/adminConsole.json";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());

const drilldown = {
  total: 20,
  byOriginalSource: [
    { source: "inbound_form", prospects: 12, byStage: { new: 9, activated: 2, lost: 1 } },
    { source: "direct", prospects: 8, byStage: { qualified: 6, activated: 2 } },
  ],
  byAssist: [{ source: "direct", prospects: 3 }],
};
const ok = (value: number) => ({ state: "ok", value });
const founderRows = (actual: unknown) => [
  { month: "2026-10", plan: { grossTotal: 4 }, actual: { newActivations: actual, net: ok(2) } },
  { month: "2026-11", plan: { grossTotal: 5 }, actual: { newActivations: ok(3), net: ok(3) } },
];

const text = (id: string) => byTestId(id)?.textContent ?? "";

describe("admin growth founder dashboard", () => {
  const previous = useI18n.getState().locale;
  afterEach(async () => {
    await unmountPage();
    useI18n.getState().setLocale(previous);
  });

  it("has Arabic copy for every English dashboard key", () => {
    const keys = Object.keys(en).filter(
      (k) => k.startsWith("growthDash.") || k === "growthAdmin.tabDashboard"
    );
    expect(keys.length).toBeGreaterThan(15);
    for (const k of keys) expect((ar as Record<string, string>)[k]).toBeTruthy();
  });

  it("shows the API figures in English", async () => {
    await loadLocale("en");
    useI18n.getState().setLocale("en");
    setFixtures({
      "/api/internal/growth/prospects/drilldown": drilldown,
      "/api/internal/growth/tasks?due=overdue&limit=1": { total: 4 },
      "/api/internal/growth/tasks?due=today&limit=1": { total: 7 },
      "/api/internal/growth/founder": { rows: founderRows(ok(1)) },
    });
    await renderPage(GrowthDashboard);
    await flushUntil(() => !!byTestId("stat-total"));
    expect(text("stat-total")).toContain("20");
    expect(text("stat-enquiries")).toContain("12");
    expect(text("stat-conversion")).toContain("20%");
    expect(text("stat-tasks-overdue")).toContain("4");
    expect(text("stat-tasks-today")).toContain("7");
    expect(text("stage-row-new")).toContain("9");
    expect(text("stage-row-activated")).toContain("4");
    expect(text("source-row-direct")).toContain("3");
    expect(text("stat-actual")).toContain("4");
    expect(text("stat-plan")).toContain("9");
    expect(text("stat-net")).toContain("5");
  });

  it("shows - for a value the API cannot give, never 0", async () => {
    await loadLocale("en");
    useI18n.getState().setLocale("en");
    setFixtures({
      "/api/internal/growth/prospects/drilldown": drilldown,
      "/api/internal/growth/tasks?due=overdue&limit=1": { total: 0 },
      // No fixture for tasks due today: the answer carries no total.
      "/api/internal/growth/founder": { rows: founderRows({ state: "unavailable" }) },
    });
    await renderPage(GrowthDashboard);
    await flushUntil(() => !!byTestId("stat-total"));
    expect(text("stat-actual")).toContain("-");
    expect(text("stat-actual")).not.toMatch(/\b0\b/);
    expect(text("stat-tasks-today")).toContain("-");
    expect(text("stat-tasks-overdue")).toContain("0");
    expect(text("stat-plan")).toContain("9");
  });

  it("renders in Arabic", async () => {
    await loadLocale("ar");
    useI18n.getState().setLocale("ar");
    setFixtures({
      "/api/internal/growth/prospects/drilldown": drilldown,
      "/api/internal/growth/tasks?due=overdue&limit=1": { total: 4 },
      "/api/internal/growth/tasks?due=today&limit=1": { total: 7 },
      "/api/internal/growth/founder": { rows: founderRows(ok(1)) },
    });
    await renderPage(GrowthDashboard);
    await flushUntil(() => !!byTestId("stat-total"));
    const catalog = ar as Record<string, string>;
    expect(text("stat-total")).toContain(catalog["growthDash.totalProspects"]);
    expect(text("stat-enquiries")).toContain(catalog["growthDash.enquiries"]);
    expect(text("stage-row-new")).toContain(catalog["growthAdmin.stage.new"]);
    expect(text("source-row-inbound_form")).toContain(catalog["growthAdmin.source.inbound_form"]);
    expect(document.body.textContent).toContain(catalog["growthDash.byStage"]);
  });
});
