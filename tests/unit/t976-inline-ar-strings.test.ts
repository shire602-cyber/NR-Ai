// @vitest-environment jsdom
/**
 * T-976: verify TaskCenter (TaskListPanel) reads its UI labels from the en/ar pages catalogs
 * instead of inline `locale === "ar"` string ternaries, and BackupRestore renders its catalog
 * heading in both locales.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { permissionsForRole } from "../../shared/permissions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.setConfig({ testTimeout: 30_000 });

const COMPANY = "11111111-1111-4111-8111-111111111111";

vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({
    companyId: COMPANY,
    company: { id: COMPANY, name: "Co" },
    companyListState: "ready",
    retryCompanyList: vi.fn(),
    error: null,
  }),
}));

vi.mock("@/hooks/useSubscription", () => ({
  useSubscription: () => ({
    canAccess: () => true,
    canWrite: () => true,
  }),
}));

import { clearCsrfToken } from "../../client/src/lib/csrf";
import { formatMessage, loadLocale, t, useI18n } from "../../client/src/lib/i18n";
import { companyAccessQueryKey } from "../../client/src/lib/auth";
import { queryClient as appQueryClient } from "../../client/src/lib/queryClient";
import BackupRestore from "../../client/src/pages/BackupRestore";
import { TaskListPanel } from "../../client/src/pages/TaskCenter";

type Reply = { status?: number; body: unknown };

let container: HTMLDivElement;
let root: Root | null = null;
let routes: Record<string, Reply> = {};

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function renderWithQueryClient(element: ReactElement) {
  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        queryFn: appQueryClient.getDefaultOptions().queries?.queryFn,
        retry: false,
        staleTime: Infinity,
      },
      mutations: { retry: false },
    },
  });
  qc.setQueryData(companyAccessQueryKey(COMPANY), {
    role: "owner",
    permissions: permissionsForRole("owner"),
    grantableRoles: [],
    viaFirmAccess: false,
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(QueryClientProvider, { client: qc }, element));
  });
  await flush();
}

beforeAll(async () => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(() => {
  routes = {
    "/api/csrf-token": { body: { csrfToken: "test-csrf" } },
    [`/api/companies/${COMPANY}/backups`]: { body: [] },
    [`/api/companies/${COMPANY}/backups/schedule`]: {
      body: { frequency: "off", retentionDays: 90, isActive: false, lastRunAt: null },
    },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), "http://localhost").pathname;
      const reply = routes[path] ?? { body: [] };
      return new Response(JSON.stringify(reply.body), {
        status: reply.status ?? 200,
        headers: { "content-type": "application/json" },
      });
    })
  );
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  document.body.innerHTML = "";
  clearCsrfToken();
  useI18n.getState().setLocale("en");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("T-976: TaskCenter and BackupRestore catalog localization", () => {
  // TaskCenter's default export redirects to /compliance-calendar?view=list and renders a
  // Skeleton; TaskListPanel renders the task list UI whose strings moved to pages.json.
  it("renders TaskListPanel catalog strings in English", async () => {
    await renderWithQueryClient(
      createElement(TaskListPanel, {
        manualTasks: [],
        obligations: [],
        companyId: COMPANY,
        ready: true,
      })
    );

    const searchInput = container.querySelector(
      '[data-testid="input-search-tasks"]'
    ) as HTMLInputElement | null;
    expect(searchInput?.placeholder).toBe(t.en["pages.taskCenterSearchPlaceholder"]);
    expect(t.en["pages.taskCenterSearchPlaceholder"]).toBe("Search tasks...");

    expect(container.textContent).toContain(t.en["pages.taskCenterStatOpen"]);
    expect(t.en["pages.taskCenterStatOpen"]).toBe("Open");

    const allChip = container.querySelector('[data-testid="chip-task-status-all"]');
    expect(allChip?.textContent?.trim()).toBe(t.en["pages.taskCenterFilterAll"]);
    expect(container.textContent).toContain(t.en["pages.taskCenterFilterAll"]);
  });

  it("renders TaskListPanel catalog strings in Arabic", async () => {
    await act(async () => {
      useI18n.getState().setLocale("ar");
    });

    await renderWithQueryClient(
      createElement(TaskListPanel, {
        manualTasks: [],
        obligations: [],
        companyId: COMPANY,
        ready: true,
      })
    );

    const searchInput = container.querySelector(
      '[data-testid="input-search-tasks"]'
    ) as HTMLInputElement | null;
    expect(t.ar["pages.taskCenterSearchPlaceholder"]).toBeTruthy();
    expect(t.ar["pages.taskCenterSearchPlaceholder"]).not.toBe(
      t.en["pages.taskCenterSearchPlaceholder"]
    );
    expect(searchInput?.placeholder).toBe(t.ar["pages.taskCenterSearchPlaceholder"]);

    expect(t.ar["pages.taskCenterStatOpen"]).toBeTruthy();
    expect(t.ar["pages.taskCenterStatOpen"]).not.toBe(t.en["pages.taskCenterStatOpen"]);
    expect(container.textContent).toContain(t.ar["pages.taskCenterStatOpen"]);

    const allChip = container.querySelector('[data-testid="chip-task-status-all"]');
    expect(t.ar["pages.taskCenterFilterAll"]).toBeTruthy();
    expect(t.ar["pages.taskCenterFilterAll"]).not.toBe(t.en["pages.taskCenterFilterAll"]);
    expect(allChip?.textContent?.trim()).toBe(t.ar["pages.taskCenterFilterAll"]);
    expect(container.textContent).toContain(t.ar["pages.taskCenterFilterAll"]);
  });

  it("formats the days-left badge template in English and Arabic", () => {
    expect(formatMessage(t.en["pages.taskCenterBadgeDaysLeft"], { count: 3 })).toBe("3d left");
    expect(formatMessage(t.ar["pages.taskCenterBadgeDaysLeft"], { count: 3 })).toBe("3 يوم");
  });

  it("renders the BackupRestore catalog heading in English and Arabic", async () => {
    await renderWithQueryClient(createElement(BackupRestore));
    expect(t.en["backupRestore.backupRestore"]).toBeTruthy();
    expect(t.en["backupRestore.backupRestore"]).not.toBe("backupRestore.backupRestore");
    expect(container.textContent).toContain(t.en["backupRestore.backupRestore"]);

    act(() => root!.unmount());
    root = null;
    container.remove();

    await act(async () => {
      useI18n.getState().setLocale("ar");
    });

    await renderWithQueryClient(createElement(BackupRestore));
    expect(t.ar["backupRestore.backupRestore"]).toBeTruthy();
    expect(t.ar["backupRestore.backupRestore"]).not.toBe("backupRestore.backupRestore");
    expect(t.ar["backupRestore.backupRestore"]).not.toBe(t.en["backupRestore.backupRestore"]);
    expect(container.textContent).toContain(t.ar["backupRestore.backupRestore"]);
  });

  // Source-inspection guard: behaviour tests cannot prove no inline `locale === "ar"` string
  // literal ternary was left behind in an unvisited branch (such as error toasts or closed
  // dialogs). Bilingual category/priority labels in the data arrays are intentionally excluded.
  it("contains no inline locale === 'ar' string-literal ternaries in TaskCenter.tsx", () => {
    // process.cwd() is the repo root under vitest; import.meta.url is not a file URL under jsdom.
    const source = readFileSync(join(process.cwd(), "client/src/pages/TaskCenter.tsx"), "utf8");
    expect(source).not.toMatch(/locale\s*===\s*["']ar["']\s*\?\s*["'`]/);
  });
});
