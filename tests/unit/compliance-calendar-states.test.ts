// @vitest-environment jsdom
/** Compliance calendar: error, empty and Arabic states (behaviour: renders the real page). */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { focusManager, onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient as client } from "../../client/src/lib/queryClient";
import enCopy from "../../client/src/locales/en/complianceCalendar.json";
import { uaeToday } from "../../shared/uae-date";
import { isEnglishLine } from "../e2e/lib/latin-text.mjs";

vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "c1", isLoading: false }),
}));

const appQuery = vi.hoisted(() => ({
  apiRequest: vi.fn(async (..._args: unknown[]): Promise<unknown> => null),
}));
vi.mock("@/lib/queryClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/queryClient")>();
  return {
    ...actual,
    apiRequest: (...args: unknown[]) => appQuery.apiRequest(...args),
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// jsdom has no ResizeObserver; some List view controls may measure themselves.
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

let container: HTMLDivElement;
let root: Root;
const appDefaults = client.getDefaultOptions();
/** Per source: data, an Error to throw, or a function returning a promise. */
const responses: Record<string, unknown> = {};

beforeAll(async () => {
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});
beforeEach(() => {
  window.history.replaceState(null, "", "/compliance-calendar");
  responses["compliance-tasks"] = [];
  responses["compliance-calendar"] = [];
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  vi.useRealTimers();
  act(() => root.unmount());
  client.clear();
  client.setDefaultOptions(appDefaults);
  onlineManager.setOnline(true);
  focusManager.setFocused(undefined);
  appQuery.apiRequest.mockClear();
  container.remove();
});

/** Polls (inside act) until the assertions pass. */
async function until(check: () => void) {
  for (let i = 0; ; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    try {
      check();
      return;
    } catch (error) {
      if (i >= 250) throw error;
    }
  }
}

async function mount(
  locale: "en" | "ar",
  options: { networkMode?: "always" | "online"; retry?: number } = {}
) {
  const { networkMode = "always", retry = 0 } = options;
  const { useI18n } = await import("../../client/src/lib/i18n");
  act(() => useI18n.getState().setLocale(locale));
  const { default: ComplianceCalendar } = await import("../../client/src/pages/ComplianceCalendar");
  client.setDefaultOptions({
    queries: {
      retry,
      retryDelay: 0,
      networkMode,
      queryFn: async ({ queryKey, signal }) => {
        const response = responses[String(queryKey[queryKey.length - 1])];
        if (response instanceof Error) throw response;
        if (typeof response === "function") return response(signal);
        return response;
      },
    },
  });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(ComplianceCalendar)));
  });
  await until(() => expect(container.textContent).toBeTruthy());
}

const serverError = () => Object.assign(new Error("500: boom"), { status: 500 });
const q = (testId: string) => container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const text = (testId: string) => q(testId)?.textContent ?? "";

/** The page opens on the Dubai month, so build day keys from the Dubai day, not the host's. */
function dayInMonth(day: number) {
  return `${uaeToday().slice(0, 7)}-${String(day).padStart(2, "0")}`;
}

/**
 * Freeze only `Date` (timers stay real). The calendar shows the Dubai month, so the cases cover
 * a month start (2026-12-01 00:30 Dubai = 2026-11-30T20:30Z, where the UTC month is still
 * November), mid-month and a quarter start.
 */
const CLOCKS = [
  ["2026-12-01 00:30 Dubai (month start, UTC still November)", "2026-11-30T20:30:00Z"],
  ["2026-12-15 mid-month", "2026-12-15T08:00:00Z"],
  ["2027-01-01 quarter start", "2027-01-01T08:00:00Z"],
] as const;
function freezeClock(iso: string) {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(iso) });
}

const task = (id: string, title: string, status: string | null = "pending") => ({
  id,
  title,
  titleAr: null,
  description: null,
  category: "vat_filing",
  priority: "high",
  status,
  dueDate: dayInMonth(15),
});

const obligation = (id: string, title: string) => ({
  id,
  source: "generated",
  obligationType: "vat_return",
  eventType: "vat_filing",
  title,
  titleAr: null,
  dueDate: dayInMonth(15),
  status: "upcoming",
  statusDerived: false,
  legalSource: null,
  description: "",
  completedAt: null,
  daysUntilDue: 0,
});

async function selectDay(day: number) {
  // Blank padding cells are divs, so the nth button is day n.
  const button = container.querySelectorAll("button[aria-pressed]")[day - 1] as HTMLButtonElement;
  await act(async () => button.click());
}

async function clickRetry(testId: string) {
  const button = q(testId)?.querySelector("button");
  expect(button).toBeTruthy();
  await act(async () => button!.click());
}

async function refetchAll() {
  await act(async () => {
    await client.refetchQueries();
  });
}

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

describe("compliance calendar states", () => {
  it("shows a translated retryable error when deadlines fail to load, and recovers on Retry", async () => {
    responses["compliance-tasks"] = serverError();
    await mount("ar");
    await until(() => expect(q("compliance-calendar-error")).not.toBeNull());
    expect(container.textContent).toContain("تعذّر تحميل مهام الامتثال");
    expect(container.textContent).not.toContain("boom");
    expect(container.textContent).not.toContain("لا توجد مواعيد بعد");

    responses["compliance-tasks"] = [task("t1", "Manual filing task")];
    await clickRetry("compliance-calendar-error");
    await until(() => {
      expect(q("compliance-calendar-error")).toBeNull();
      expect(container.textContent).toContain("Manual filing task");
    });
  });

  it("shows a manual review task with the Review legend colour, not Other", async () => {
    responses["compliance-tasks"] = [{ ...task("t-rev", "Quarterly review"), category: "review" }];
    await mount("en");
    await until(() =>
      expect(container.querySelector('span[title="Quarterly review"]')).toBeTruthy()
    );
    const bg = (label: string) =>
      Array.from(container.querySelectorAll("ul li"))
        .find((li) => li.textContent?.trim() === label)
        ?.querySelector("span")
        ?.className.split(" ")
        .find((c) => c.startsWith("bg-"));
    const chip = container.querySelector('span[title="Quarterly review"]')!;
    expect(chip.className).toContain(bg("Review")!);
    expect(chip.className).not.toContain(bg("Other")!);
    // All six categories have distinct colours.
    const labels = ["VAT filing", "Corporate tax", "Payment", "Document upload", "Review", "Other"];
    expect(new Set(labels.map(bg)).size).toBe(6);
  });

  it("shows an empty-state explanation and no leftover English in Arabic", async () => {
    await mount("ar");
    await until(() => expect(container.textContent).toContain("لا توجد مواعيد بعد"));
    const lines: string[] = [];
    const w = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const v = (n.textContent ?? "").replace(/\s+/g, " ").trim();
      if (v && n.parentElement?.tagName !== "STYLE") lines.push(v);
    }
    expect(lines.filter((l) => isEnglishLine(l))).toEqual([]);
  });

  it("makes no empty claim while obligations are pending, and updates one live region", async () => {
    let resolve: (value: unknown[]) => void = () => {};
    const pending = new Promise<unknown[]>((r) => {
      resolve = r;
    });
    responses["compliance-calendar"] = () => pending;
    await mount("en");
    const loading = enCopy["complianceCalendar.stillLoading"];
    const noEvents = enCopy["complianceCalendar.noEventsOnDay"];
    const noDeadlines = enCopy["complianceCalendar.noDeadlinesYet"];
    await until(() => expect(text("compliance-upcoming-empty")).toContain(loading));
    expect(text("compliance-sources-status")).toContain(loading);
    expect(container.textContent).not.toContain(noDeadlines);

    const region = q("compliance-day-status");
    expect(region?.getAttribute("role")).toBe("status");
    expect(region?.textContent).toBe("");
    await selectDay(10);
    expect(q("compliance-day-status")).toBe(region);
    expect(region?.textContent).toContain(loading);
    expect(region?.textContent).not.toContain(noEvents);

    await act(async () => resolve([]));
    await until(() => expect(region?.textContent).toContain(noEvents));
    // With a day selected the right rail shows that day, not the Upcoming tab; clear it to see the tab.
    await act(async () => q("compliance-clear-day")?.click());
    expect(text("compliance-upcoming-empty")).toContain(noDeadlines);
    await selectDay(10);
    expect(region?.textContent).toContain(noEvents);
    const first = region?.textContent;
    await selectDay(11);
    expect(q("compliance-day-status")).toBe(region);
    expect(region?.textContent).toContain(noEvents);
    expect(region?.textContent).not.toBe(first);
  });

  it("says the refresh is paused (neutral copy) while queries are offline-paused", async () => {
    onlineManager.setOnline(false);
    await mount("en", { networkMode: "online" });
    const paused = enCopy["complianceCalendar.refreshPaused"];
    await until(() => expect(text("compliance-sources-status")).toContain(paused));
    await selectDay(10);
    expect(text("compliance-day-status")).toContain(paused);
    expect(container.textContent).not.toContain(enCopy["complianceCalendar.noDeadlinesYet"]);
  });

  it("withholds empty claims when a refresh of cached empty results is paused", async () => {
    await mount("en", { networkMode: "online" });
    const empty = enCopy["complianceCalendar.noDeadlinesYet"];
    const paused = enCopy["complianceCalendar.refreshPaused"];
    await until(() => expect(text("compliance-upcoming-empty")).toContain(empty));

    await act(async () => {
      onlineManager.setOnline(false);
      void client.invalidateQueries({ queryKey: ["/api/companies", "c1"] });
    });
    await until(() => expect(text("compliance-upcoming-empty")).toContain(paused));
    await selectDay(10);
    expect(text("compliance-day-status")).toContain(paused);
    expect(container.textContent).not.toContain(empty);
  });

  it("uses the same neutral copy when a hidden tab pauses a retry while online", async () => {
    const tasksKey = ["/api/companies", "c1", "compliance-tasks"];
    const paused = enCopy["complianceCalendar.refreshPaused"];
    responses["compliance-tasks"] = serverError();
    onlineManager.setOnline(true);
    focusManager.setFocused(false);
    await mount("en", { networkMode: "online", retry: 1 });

    // The first attempt failed; the retry waits for the tab to be visible again.
    await until(() => {
      const state = client.getQueryCache().find({ queryKey: tasksKey })?.state;
      expect(state?.fetchStatus).toBe("paused");
      expect(state?.status).toBe("pending");
    });
    expect(onlineManager.isOnline()).toBe(true);
    expect(focusManager.isFocused()).toBe(false);
    await until(() => expect(text("compliance-sources-status")).toContain(paused));
    await selectDay(10);
    expect(text("compliance-day-status")).toContain(paused);
    expect(container.textContent).not.toContain(enCopy["complianceCalendar.noDeadlinesYet"]);
    expect(container.textContent).not.toContain(enCopy["complianceCalendar.noEventsOnDay"]);
    expect(q("compliance-calendar-error")).toBeNull();

    // Restoring focus resumes the retry, which now succeeds.
    responses["compliance-tasks"] = [task("t1", "Manual filing task")];
    await act(async () => focusManager.setFocused(undefined));
    await until(() => {
      expect(client.getQueryCache().find({ queryKey: tasksKey })?.state.fetchStatus).toBe("idle");
      expect(text("compliance-sources-status")).not.toContain(paused);
      expect(container.textContent).toContain("Manual filing task");
    });
  });

  it("shows a task created in List view even though the first GET is still pending or lands late", async () => {
    window.history.replaceState(null, "", "/compliance-calendar?view=list");
    let tasksGets = 0;
    let resolveFirst: (rows: unknown[]) => void = () => {};
    let firstSignal: AbortSignal | undefined;
    responses["compliance-tasks"] = (signal: AbortSignal) => {
      tasksGets += 1;
      if (tasksGets === 1) {
        // The initial GET, started before the write: it has not answered yet.
        firstSignal = signal;
        return new Promise<unknown[]>((r) => {
          resolveFirst = r;
        });
      }
      return Promise.resolve([task("t-new", "Created filing")]);
    };
    await mount("en");
    await until(() => expect(q("button-add-task")).not.toBeNull());
    expect(tasksGets).toBe(1);
    expect(q("task-t-new")).toBeNull();

    // Open the dialog, fill title and due date, create.
    await act(async () => q("button-add-task")!.click());
    await until(() =>
      expect(document.querySelector('[data-testid="input-task-title"]')).toBeTruthy()
    );
    const title = document.querySelector<HTMLInputElement>('[data-testid="input-task-title"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(title, "Created filing");
      title.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      document.querySelector<HTMLElement>('[data-testid="input-due-date"]')!.click()
    );
    const day15 = () =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="grid"] button[name="day"]')).find(
        (b) => b.textContent?.trim() === "15"
      );
    await until(() => expect(day15()).toBeTruthy());
    await act(async () => day15()!.click());
    await act(async () =>
      document.querySelector<HTMLElement>('[data-testid="button-confirm-create"]')!.click()
    );

    await until(() => expect(appQuery.apiRequest).toHaveBeenCalled());
    expect(appQuery.apiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/companies/c1/compliance-tasks",
      expect.objectContaining({ title: "Created filing" })
    );

    // The fresh GET returns the created row while the first one is still unanswered.
    await until(() => expect(q("task-t-new")).not.toBeNull());
    expect(tasksGets).toBeGreaterThanOrEqual(2);
    expect(firstSignal?.aborted).toBe(true);

    // The stale first GET answers late, without the new task: it must not win.
    await act(async () => resolveFirst([]));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(q("task-t-new")).not.toBeNull();
    expect(text("task-t-new")).toContain("Created filing");
    expect(q("task-list-empty")).toBeNull();
  });

  it("keeps the available rows when one source fails", async () => {
    responses["compliance-tasks"] = serverError();
    responses["compliance-calendar"] = [obligation("o1", "Generated filing")];
    await mount("en");
    await until(() => expect(q("compliance-calendar-error")).not.toBeNull());
    expect(container.textContent).toContain("Generated filing");
    expect(q("compliance-calendar-obligations-error")).toBeNull();
    await selectDay(10);
    expect(text("compliance-day-status")).toContain(
      enCopy["complianceCalendar.deadlinesIncomplete"]
    );
    expect(text("compliance-day-status")).not.toContain(enCopy["complianceCalendar.noEventsOnDay"]);
  });

  it("keeps cached rows and says so when a refresh fails", async () => {
    responses["compliance-tasks"] = [task("t1", "Manual filing task")];
    responses["compliance-calendar"] = [obligation("o1", "Generated filing")];
    await mount("en");
    await until(() => expect(container.textContent).toContain("Generated filing"));

    responses["compliance-tasks"] = serverError();
    responses["compliance-calendar"] = serverError();
    await refetchAll();
    await until(() => {
      expect(text("compliance-calendar-error")).toContain(
        enCopy["complianceCalendar.tasksRefreshErrorTitle"]
      );
      expect(text("compliance-calendar-obligations-error")).toContain(
        enCopy["complianceCalendar.obligationsRefreshErrorTitle"]
      );
    });
    expect(container.textContent).toContain("Manual filing task");
    expect(container.textContent).toContain("Generated filing");
    await selectDay(10);
    expect(text("compliance-day-status")).not.toContain(enCopy["complianceCalendar.noEventsOnDay"]);
  });

  it("shows errors above the real List view, keeps rows and hides totals until Retry works", async () => {
    window.history.replaceState(null, "", "/compliance-calendar?view=list");
    responses["compliance-tasks"] = serverError();
    responses["compliance-calendar"] = [obligation("o1", "Generated filing")];
    await mount("en");
    await until(() => {
      expect(q("task-o1")).not.toBeNull();
      expect(q("compliance-calendar-error")).not.toBeNull();
    });
    const banner = q("compliance-calendar-error")!;
    expect(
      banner.compareDocumentPosition(q("task-o1")!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    for (const id of ["stat-tasks-open", "stat-tasks-due-week", "stat-tasks-overdue"]) {
      expect(text(id)).toContain("—");
    }

    responses["compliance-tasks"] = [task("t1", "Manual filing task")];
    await clickRetry("compliance-calendar-error");
    await until(() => {
      expect(q("compliance-calendar-error")).toBeNull();
      expect(q("task-t1")).not.toBeNull();
    });
    expect(q("task-o1")).not.toBeNull();
    expect(text("stat-tasks-open")).toContain("2");
    expect(text("stat-tasks-open")).not.toContain("—");
  });

  it("gives no List empty feedback until both sources succeed", async () => {
    window.history.replaceState(null, "", "/compliance-calendar?view=list");
    responses["compliance-tasks"] = serverError();
    responses["compliance-calendar"] = serverError();
    await mount("en");
    await until(() => {
      expect(q("compliance-calendar-error")).not.toBeNull();
      expect(q("compliance-calendar-obligations-error")).not.toBeNull();
      expect(q("task-list-incomplete")).not.toBeNull();
    });
    expect(q("task-list-empty")).toBeNull();

    // Only one source recovers: its banner clears, the other stays, still no empty claim.
    responses["compliance-calendar"] = [];
    await clickRetry("compliance-calendar-obligations-error");
    await until(() => expect(q("compliance-calendar-obligations-error")).toBeNull());
    expect(q("compliance-calendar-error")).not.toBeNull();
    expect(q("task-list-empty")).toBeNull();

    responses["compliance-tasks"] = [];
    await clickRetry("compliance-calendar-error");
    await until(() => expect(q("task-list-empty")).not.toBeNull());
    expect(q("compliance-calendar-error")).toBeNull();
    expect(q("compliance-calendar-obligations-error")).toBeNull();
  });

  it.each(CLOCKS)("translates the status badge for a selected day (%s)", async (_n, iso) => {
    freezeClock(iso);
    responses["compliance-tasks"] = [task("t1", "VAT return")];
    await mount("ar");
    await until(() => expect(container.textContent).toContain("VAT return"));
    await selectDay(15);
    expect(text("compliance-event-status")).toBe("قيد الانتظار");
    expect(container.textContent).not.toContain("pending");
  });

  it.each(CLOCKS)(
    "translates cancelled and omits the badge for a null status (%s)",
    async (_n, iso) => {
      freezeClock(iso);
      responses["compliance-tasks"] = [
        task("t1", "Cancelled task", "cancelled"),
        task("t2", "Statusless task", null),
      ];
      await mount("ar");
      await until(() => expect(container.textContent).toContain("Statusless task"));
      await selectDay(15);
      const badges = container.querySelectorAll('[data-testid="compliance-event-status"]');
      expect(Array.from(badges, (b) => b.textContent)).toEqual(["ملغى"]);
    }
  );
});
