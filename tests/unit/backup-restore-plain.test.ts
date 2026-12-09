// @vitest-environment jsdom
/**
 * T-918: plain Backups page behaviour — short intro, collapsed technical details, plain
 * restore-preview table labels (known + unknown fallback) and translated backup type badges.
 */
import { createElement, act } from "react";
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

import { clearCsrfToken } from "../../client/src/lib/csrf";
import { loadLocale, t, useI18n } from "../../client/src/lib/i18n";
import { companyAccessQueryKey } from "../../client/src/lib/auth";
import { queryClient as appQueryClient } from "../../client/src/lib/queryClient";
import BackupRestore from "../../client/src/pages/BackupRestore";

type Reply = { status?: number; body: unknown };

let container: HTMLDivElement;
let root: Root | null = null;
let routes: Record<string, Reply> = {};

function completedBackup(overrides: Record<string, unknown> = {}) {
  return {
    id: "backup-1",
    companyId: COMPANY,
    name: "April backup",
    description: null,
    backupType: "manual",
    status: "completed",
    sizeBytes: 2048,
    accountsCount: 12,
    invoicesCount: 5,
    journalEntriesCount: 20,
    createdAt: "2026-04-01T10:00:00.000Z",
    ...overrides,
  };
}

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function until(condition: () => boolean, what: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
}

async function renderBackups() {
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
    root!.render(createElement(QueryClientProvider, { client: qc }, createElement(BackupRestore)));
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

describe("T-918: plain Backups page", () => {
  it("shows the short intro in the page header and the About card", async () => {
    await renderBackups();
    const headerDescription = container.querySelector("header p")?.textContent?.trim();
    expect(headerDescription).toBe(t.en["backupRestore.introWhat"]);
    const details = container.querySelector("details");
    expect(details).not.toBeNull();
    expect(details!.previousElementSibling?.textContent?.trim()).toBe(
      t.en["backupRestore.introRestore"]
    );
  });

  it("renders technical details inside a collapsed native details disclosure", async () => {
    await renderBackups();
    const details = container.querySelector("details");
    expect(details).not.toBeNull();
    expect(details!.querySelector("summary")?.textContent?.trim()).toBe("Technical details");
    expect(details!.open).toBe(false);
  });

  it("maps known restore-preview table names to plain labels", async () => {
    const backup = completedBackup();
    routes[`/api/companies/${COMPANY}/backups`] = { body: [backup] };
    routes[`/api/backups/${backup.id}/restore-preview`] = {
      body: {
        backup: { id: backup.id, name: backup.name, createdAt: backup.createdAt },
        mode: "merge",
        tables: [
          { table: "invoices", snapshotRows: 1, currentRows: 0, insert: 1, update: 0, delete: 0 },
        ],
        totals: { insert: 1, update: 0, delete: 0 },
      },
    };

    await renderBackups();
    await until(
      () => container.querySelector(`[data-testid="button-restore-${backup.id}"]`) !== null,
      "restore button"
    );
    const restoreBtn = container.querySelector(
      `[data-testid="button-restore-${backup.id}"]`
    ) as HTMLButtonElement;
    await act(async () => {
      restoreBtn.click();
    });
    await until(
      () => document.querySelector('[role="dialog"] tbody tr') !== null,
      "restore preview rows"
    );

    const cells = Array.from(document.querySelectorAll('[role="dialog"] tbody td')).map((td) =>
      td.textContent?.trim()
    );
    expect(cells).toContain("Invoices");
    expect(cells).not.toContain("invoices");
  });

  it("falls back to the raw table name when a restore-preview table is unknown", async () => {
    const backup = completedBackup();
    routes[`/api/companies/${COMPANY}/backups`] = { body: [backup] };
    routes[`/api/backups/${backup.id}/restore-preview`] = {
      body: {
        backup: { id: backup.id, name: backup.name, createdAt: backup.createdAt },
        mode: "merge",
        tables: [
          {
            table: "some_unknown_table",
            snapshotRows: 1,
            currentRows: 0,
            insert: 1,
            update: 0,
            delete: 0,
          },
        ],
        totals: { insert: 1, update: 0, delete: 0 },
      },
    };

    await renderBackups();
    await until(
      () => container.querySelector(`[data-testid="button-restore-${backup.id}"]`) !== null,
      "restore button"
    );
    const restoreBtn = container.querySelector(
      `[data-testid="button-restore-${backup.id}"]`
    ) as HTMLButtonElement;
    await act(async () => {
      restoreBtn.click();
    });
    await until(
      () => document.querySelector('[role="dialog"] tbody tr') !== null,
      "restore preview rows"
    );

    const firstCells = Array.from(
      document.querySelectorAll('[role="dialog"] tbody tr td:first-child')
    ).map((td) => td.textContent?.trim());
    expect(firstCells).toContain("some_unknown_table");
  });

  it("renders the Arabic backup type badge for manual backups", async () => {
    const backup = completedBackup({ backupType: "manual" });
    routes[`/api/companies/${COMPANY}/backups`] = { body: [backup] };
    await act(async () => {
      useI18n.getState().setLocale("ar");
    });

    await renderBackups();
    await until(
      () => container.querySelector(`[data-testid="row-backup-${backup.id}"]`) !== null,
      "backup row"
    );
    const row = container.querySelector(`[data-testid="row-backup-${backup.id}"]`)!;
    const typeCell = row.querySelectorAll("td")[1];
    expect(typeCell?.textContent?.trim()).toBe("يدوية");
  });
});
