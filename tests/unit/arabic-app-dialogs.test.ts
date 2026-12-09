// @vitest-environment jsdom
import { act, createElement, type ComponentType, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLocale, useI18n } from "@/lib/i18n";
import { apiRequest } from "@/lib/queryClient";
import CorporateTax from "@/pages/CorporateTax";
import DeveloperSettings from "@/pages/DeveloperSettings";
import FixedAssets from "@/pages/FixedAssets";

vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "company-1", company: {}, isLoading: false }),
}));
vi.mock("@/hooks/useCompanyPermission", () => ({
  useCompanyPermission: () => ({ can: () => true, gate: () => ({}), gateApproval: () => ({}) }),
}));
vi.mock("@/hooks/useSubscription", () => ({
  useSubscription: () => ({ canAccess: () => true, canWrite: () => true }),
}));
vi.mock("@/components/layout/SettingsLayout", () => ({
  SettingsLayout: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/lib/queryClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queryClient")>()),
  apiRequest: vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const companyKey = ["/api/companies", "company-1"];
let root: Root;
let container: HTMLDivElement;
let client: QueryClient;

beforeAll(async () => {
  await Promise.all([loadLocale("ar"), loadLocale("en")]);
});

beforeEach(() => {
  useI18n.getState().setLocale("ar");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, queryFn: async () => [] } },
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  client.clear();
  vi.mocked(apiRequest).mockReset();
});

function render(Page: ComponentType) {
  return act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(Page)));
  });
}

function openDialog() {
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
  if (!dialog) throw new Error("Expected an open dialog");
  return dialog;
}

function button(name: string, within: ParentNode = document) {
  const match = Array.from(within.querySelectorAll("button")).find(
    (el) => (el.getAttribute("aria-label") ?? el.textContent?.trim()) === name
  );
  if (!match) throw new Error(`Expected button: ${name}`);
  return match;
}

function fill(id: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(`#${id}`);
  if (!input) throw new Error(`Expected input: ${id}`);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Arabic app dialogs", () => {
  it("shows corporate tax return labels, dates, and book workpaper rows in Arabic", async () => {
    client.setQueryData(
      [...companyKey, "corporate-tax", "returns"],
      [
        {
          id: "return-1",
          status: "filed",
          taxPeriodStart: "2025-01-01",
          taxPeriodEnd: "2025-12-31",
          filedAt: "2026-03-15T12:30:00Z",
          notes: "تمت المراجعة",
          totalRevenue: 500000,
          totalExpenses: 100000,
          totalDeductions: 0,
          taxableIncome: 400000,
          exemptionThreshold: 375000,
          taxRate: 0.09,
          taxPayable: 2250,
          workpaper: {
            source: "journal_calculation",
            rows: [
              {
                id: "books-revenue",
                label: "Service Revenue",
                nameAr: "إيرادات الخدمات",
                type: "revenue",
                amount: 500000,
              },
              {
                id: "books-expense",
                label: "Bank Fees",
                nameAr: null,
                type: "expense",
                amount: 100000,
              },
            ],
          },
        },
      ]
    );
    await render(CorporateTax);
    // T-904: row actions live in a menu; Radix menu items mount only once it is opened.
    const more = document.querySelector<HTMLElement>('[data-testid^="button-ct-more-"]');
    if (!more) throw new Error("Expected the row actions menu trigger");
    await act(async () => {
      more.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const details = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (el) => el.textContent?.trim() === "عرض التفاصيل"
    );
    if (!details) throw new Error("Expected menu item: عرض التفاصيل");
    await act(async () => details.click());

    const text = openDialog().textContent;
    for (const expected of [
      "الفترة:",
      "الحالة:",
      "تاريخ التقديم:",
      "ملاحظات:",
      "يناير",
      "ديسمبر",
      "مارس",
      "إيرادات الخدمات",
      "Bank Fees",
    ]) {
      expect(text).toContain(expected);
    }
    expect(text).not.toMatch(
      /\b(?:Period|Status|Filed on|Date filed|Notes|Jan|Dec|Mar|Service Revenue)\b/
    );
  });

  it("shows the Arabic asset name in the depreciation dialog", async () => {
    client.setQueryData(
      ["/api/companies/company-1/fixed-assets"],
      [
        {
          id: "asset-1",
          asset_name: "Delivery Van",
          asset_name_ar: "مركبة التوصيل",
          asset_number: "FA-1",
          category: "Vehicles",
          purchase_date: "2025-01-01",
          purchase_cost: "96000",
          accumulated_depreciation: "0",
          net_book_value: "96000",
          status: "active",
        },
      ]
    );
    await render(FixedAssets);
    const action = container.querySelector<HTMLButtonElement>(
      '[data-testid="button-record-depreciation-asset-1"]'
    );
    expect(action).toBeTruthy();
    act(() => action!.click());
    expect(openDialog().textContent).toContain("مركبة التوصيل");
    expect(openDialog().textContent).not.toContain("Delivery Van");
  });

  it.each([
    ["en", "11 May 2026"],
    ["ar", "11 مايو 2026"],
  ] as const)("shows the viewer's local activity date in %s", async (locale, date) => {
    const originalTz = process.env.TZ;
    process.env.TZ = "Asia/Dubai";
    try {
      useI18n.getState().setLocale(locale);
      const timestamp = "2026-05-10T23:59:59.500Z";
      expect(new Date(timestamp).getTimezoneOffset()).toBe(-240);
      client.setQueryData(
        [...companyKey, "api-keys"],
        [{ id: "key-1", name: "QA", keyPrefix: "muh_test", scopes: [], lastUsedAt: timestamp }]
      );
      client.setQueryData(
        [...companyKey, "webhooks"],
        [
          {
            id: "webhook-1",
            url: "https://example.com/webhook",
            events: "invoice.created",
            lastTriggeredAt: timestamp,
            failureCount: 0,
            isActive: true,
          },
        ]
      );
      await render(DeveloperSettings);
      expect(container.querySelector("tbody")?.textContent).toContain(date);

      const webhooks = container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1];
      act(() => webhooks.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })));
      expect(container.querySelector("tbody")?.textContent).toContain(date);
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  });

  it.each([
    {
      resource: "api-keys",
      create: "إنشاء مفتاح",
      inputId: "key-name",
      inputValue: "مفتاح الاختبار",
      result: { key: "muh_test" },
      copy: "نسخ مفتاح واجهة برمجة التطبيقات",
    },
    {
      resource: "webhooks",
      create: "إضافة نقطة اتصال",
      inputId: "webhook-url",
      inputValue: "https://example.com/webhook",
      result: { secret: "secret_test" },
      copy: "نسخ مفتاح التوقيع السري",
    },
  ])("localizes creation and the copy control for $resource", async (flow) => {
    client.setQueryData([...companyKey, "api-keys"], []);
    client.setQueryData(
      [...companyKey, "webhooks"],
      [null, "2026-05-10T12:00:00Z"].map((lastTriggeredAt, index) => ({
        id: `webhook-${index}`,
        url: "https://example.com/webhook",
        events: "invoice.created",
        lastTriggeredAt,
        failureCount: 0,
        isActive: true,
      }))
    );
    let resolveCreation!: (result: typeof flow.result) => void;
    const creation = new Promise<typeof flow.result>((resolve) => {
      resolveCreation = resolve;
    });
    vi.mocked(apiRequest).mockReturnValueOnce(creation);
    await render(DeveloperSettings);

    if (flow.resource === "webhooks") {
      const tab = button("الويب هوك (Webhooks)");
      act(() => tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })));
      expect(container.textContent).toContain("أبدًا");
      expect(container.textContent).toContain("مايو");
      expect(container.textContent).not.toMatch(/\b(?:Never|May)\b/);
    }

    act(() => button(flow.create).click());
    act(() => fill(flow.inputId, flow.inputValue));
    if (flow.resource === "webhooks") {
      const event = openDialog().querySelector<HTMLButtonElement>('[role="checkbox"]');
      expect(event).toBeTruthy();
      act(() => event!.click());
    }
    const submit = button(flow.create, openDialog());
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    await vi.waitFor(() => expect(button("جارٍ الإنشاء...", openDialog()).disabled).toBe(true));
    expect(openDialog().textContent).not.toMatch(/\bCreating\b/);

    await act(async () => resolveCreation(flow.result));
    await vi.waitFor(() => expect(button(flow.copy, openDialog())).toBeTruthy());
    expect(button("تم", openDialog())).toBeTruthy();
    expect(openDialog().textContent).not.toMatch(/\bDone\b/);
  });
});
