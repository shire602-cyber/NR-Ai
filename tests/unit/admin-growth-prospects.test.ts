// @vitest-environment jsdom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isAdminOnlyRoute } from "../../client/src/lib/route-config";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import {
  byTestId,
  click,
  flushUntil,
  formHarnessQueryClientMock,
  renderPage,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";
import GrowthProspects from "../../client/src/pages/admin/GrowthProspects";
import { enquiryReference } from "../../shared/enquiry-reference";
import arPages from "../../client/src/locales/ar/pages.json";
import en from "../../client/src/locales/en/adminConsole.json";
import ar from "../../client/src/locales/ar/adminConsole.json";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());

// jsdom has no scrollIntoView; Radix Select calls it when the trigger mounts with a value.
(Element.prototype as { scrollIntoView?: unknown }).scrollIntoView ??= () => {};

const TOUCH = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const prospect = {
  id: "p1",
  legalName: "Al Noor Trading",
  originalSource: "inbound_form",
  stage: "new",
  nextActionDue: null,
  suppressed: false,
  contactCount: 1,
  createdAt: "2026-11-20T08:00:00Z",
};
const task = {
  id: "t1",
  kind: "followup_1bd",
  status: "dead",
  prospectName: "Al Noor Trading",
  companyName: null,
  dueAt: "2026-11-21T08:00:00Z",
  lastError: "DAILY_CAP_REACHED",
  nextAttemptAt: null,
};

describe("admin growth prospects and tasks screen", () => {
  const previous = useI18n.getState().locale;
  afterEach(async () => {
    await unmountPage();
    useI18n.getState().setLocale(previous);
  });

  it("has Arabic copy for every English key", () => {
    const keys = Object.keys(en).filter((k) => k.startsWith("growthAdmin."));
    expect(keys.length).toBeGreaterThan(30);
    for (const k of keys) expect((ar as Record<string, string>)[k]).toBeTruthy();
  });

  it("keeps the growth screen NR-admin only", () => {
    expect(isAdminOnlyRoute("/admin/growth")).toBe(true);
  });

  it("derives the same ENQ reference the public form shows", () => {
    expect(enquiryReference(TOUCH)).toBe("ENQ-0A1B2C3D4E");
  });

  for (const locale of ["en", "ar"] as const) {
    const catalog = (locale === "en" ? en : ar) as Record<string, string>;

    it(`renders rows, enquiry reference and blocked reason (${locale})`, async () => {
      await loadLocale(locale);
      useI18n.getState().setLocale(locale);
      setFixtures({
        "/api/internal/growth/prospects": { total: 1, prospects: [prospect] },
        "/api/internal/growth/prospects/p1": {
          contacts: [{ id: "c1", fullName: "Sara", email: "sara@example.test" }],
          touches: [{ id: TOUCH, source: "inbound_form" }],
        },
        "/api/internal/growth/tasks": { total: 1, tasks: [task] },
      });
      await renderPage(GrowthProspects);
      await flushUntil(() => !!byTestId("prospect-row-p1"));
      expect(byTestId("prospect-row-p1")!.textContent).toContain("Al Noor Trading");
      expect(byTestId("prospect-row-p1")!.textContent).toContain(
        catalog["growthAdmin.source.inbound_form"]
      );
      await click(byTestId("prospect-row-p1")!.querySelector('[aria-expanded="false"]'));
      await flushUntil(() => !!byTestId("prospect-detail-p1"));
      expect(byTestId("prospect-detail-p1")!.textContent).toContain("sara@example.test");
      expect(byTestId("prospect-detail-p1")!.textContent).toContain("ENQ-0A1B2C3D4E");

      const tasksTab = [...document.querySelectorAll('[role="tab"]')][1];
      // Radix tabs activate on mousedown, not click.
      await act(async () => {
        tasksTab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      });
      await flushUntil(() => !!byTestId("task-row-t1"));
      expect(byTestId("task-row-t1")!.textContent).toContain(
        catalog["growthAdmin.blocked.DAILY_CAP_REACHED"]
      );
      expect(document.body.textContent).not.toContain("growthAdmin.");
    });

    it(`shows the empty state (${locale})`, async () => {
      await loadLocale(locale);
      useI18n.getState().setLocale(locale);
      setFixtures({ "/api/internal/growth/prospects": { total: 0, prospects: [] } });
      await renderPage(GrowthProspects);
      await flushUntil(() => !!byTestId("prospects-empty"));
      expect(byTestId("prospects-empty")!.textContent).toBe(catalog["growthAdmin.noProspects"]);
    });
  }

  it("shows the Arabic admin eyebrow, not a hard-coded English one", async () => {
    await loadLocale("ar");
    useI18n.getState().setLocale("ar");
    setFixtures({ "/api/internal/growth/prospects": { total: 0, prospects: [] } });
    await renderPage(GrowthProspects);
    await flushUntil(() => !!byTestId("prospects-empty"));
    // The eyebrow now follows the sidebar group name (Platform admin / إدارة المنصة).
    expect(document.body.textContent).toContain("إدارة المنصة");
    expect(arPages["pages.eyebrowAdmin"]).not.toBe("Admin");
    expect(document.body.textContent).not.toContain("Admin");
  });

  it("shows Showing N of total and loads the next page when total exceeds rows", async () => {
    await loadLocale("en");
    useI18n.getState().setLocale("en");
    setFixtures({
      "/api/internal/growth/prospects": { total: 120, prospects: [prospect] },
      "/api/internal/growth/prospects?limit=50&offset=50": {
        total: 120,
        prospects: [{ ...prospect, id: "p2", legalName: "Second Page LLC" }],
      },
      "/api/internal/growth/tasks": { total: 75, tasks: [task] },
    });
    await renderPage(GrowthProspects);
    await flushUntil(() => !!byTestId("prospect-row-p1"));
    expect(byTestId("list-footer")!.textContent).toContain("Showing 1 of 120");
    const more = [...byTestId("list-footer")!.querySelectorAll("button")][0];
    expect(more.textContent).toBe(en["growthAdmin.loadMore"]);
    await click(more);
    await flushUntil(() => !!byTestId("prospect-row-p2"));
    expect(byTestId("list-footer")!.textContent).toContain("Showing 2 of 120");

    const tasksTab = [...document.querySelectorAll('[role="tab"]')][1];
    await act(async () => {
      tasksTab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
    await flushUntil(() => !!byTestId("task-row-t1"));
    expect(byTestId("list-footer")!.textContent).toContain("Showing 1 of 75");
  });

  it("shows a load error instead of rows when the API fails", async () => {
    await loadLocale("en");
    useI18n.getState().setLocale("en");
    setFixtures({ "/api/internal/growth/prospects": new Error("boom") });
    const { queryClient } = (await import("../../client/src/lib/queryClient")) as any;
    queryClient.setDefaultOptions({
      queries: {
        retry: false,
        queryFn: async () => {
          throw new Error("boom");
        },
      },
    });
    await renderPage(GrowthProspects);
    await flushUntil(() => !!document.querySelector('[data-testid^="load-error"]'));
    expect(byTestId("prospects-empty")).toBeNull();
  });
});
