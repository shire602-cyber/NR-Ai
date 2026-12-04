// @vitest-environment jsdom
/**
 * T-446: icon-only buttons had no accessible name (a screen reader announced just "button").
 * The credit-note line remove button, the task row "..." menu and the invitation row "..." menu
 * now carry an aria-label from the catalog, in English and Arabic. Rendered in jsdom and queried
 * by role and accessible name, so the label is what assistive technology would read.
 */
import { createElement } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import {
  COMPANY_ID,
  buttonByText,
  click,
  flush,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { permissionsForRole } from "../../shared/permissions";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());
vi.mock("../../client/src/hooks/useSubscription", () => ({
  useSubscription: () => ({
    subscription: null,
    usage: null,
    limits: null,
    tierName: "enterprise",
    isFreeTier: false,
    canAccess: () => true,
    getRequiredTier: () => "starter",
    isLoading: false,
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const C = `/api/companies/${COMPANY_ID}`;

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
  (globalThis as any).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (Element.prototype as any).scrollIntoView ??= () => {};
  (Element.prototype as any).hasPointerCapture ??= () => false;
  (Element.prototype as any).releasePointerCapture ??= () => {};
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as any;
});
beforeEach(() => {
  resetHarness();
  useI18n.setState({ locale: "en" });
});
afterEach(async () => {
  await unmountPage();
  useI18n.setState({ locale: "en" });
});

const ACCESS = {
  [`${C}/team/me`]: {
    role: "owner",
    permissions: permissionsForRole("owner"),
    grantableRoles: [],
    viaFirmAccess: false,
  },
};

/** Buttons by accessible name (aria-label, else text), like getByRole("button", { name }). */
const buttons = (name: string | RegExp) =>
  [...document.querySelectorAll("button, [role=button]")].filter((b) => {
    const n = (b.getAttribute("aria-label") ?? b.textContent ?? "").trim();
    return typeof name === "string" ? n === name : name.test(n);
  });

const MORE = { en: "More actions", ar: "المزيد من الإجراءات" } as const;

const TASK = {
  id: "t0000000-0000-4000-8000-000000000001",
  companyId: COMPANY_ID,
  title: "Collect receipts",
  titleAr: null,
  description: null,
  category: "other",
  priority: "medium",
  status: "pending",
  dueDate: "2099-01-01T00:00:00.000Z",
  reminderDate: null,
  isRecurring: false,
  recurrencePattern: null,
  completedAt: null,
  notes: null,
  createdAt: "2026-11-01T00:00:00.000Z",
};

describe("[T-446] icon-only buttons have accessible names", { timeout: 60_000 }, () => {
  for (const locale of ["en", "ar"] as const) {
    it(`credit note: each line remove button is named by its line number (${locale})`, async () => {
      useI18n.setState({ locale });
      setFixtures({ ...ACCESS, [`${C}/invoices?all=true`]: [] });
      const { default: CreditNotes } = await import("../../client/src/pages/CreditNotes");
      const mem = memoryLocation({ path: "/credit-notes/new", record: true });
      await renderPage(() => createElement(Router, { hook: mem.hook }, createElement(CreditNotes)));
      await flush(5);
      // One line cannot be removed; a second line shows a remove button on each.
      expect(buttons(/^(Remove line|إزالة السطر)/)).toHaveLength(0);
      const addLine = buttonByText(/Add line|إضافة سطر|إضافة بند/);
      expect(addLine).not.toBeNull();
      await click(addLine);
      const names =
        locale === "en"
          ? ["Remove line 1", "Remove line 2"]
          : [`إزالة السطر ${1}`, `إزالة السطر ${2}`];
      for (const name of names) {
        expect(buttons(name), name).toHaveLength(1);
      }
    });

    it(`task list: the row menu trigger is named (${locale})`, async () => {
      useI18n.setState({ locale });
      setFixtures({ ...ACCESS });
      const { TaskListPanel } = await import("../../client/src/pages/TaskCenter");
      await renderPage(TaskListPanel, {
        manualTasks: [TASK],
        obligations: [],
        companyId: COMPANY_ID,
        ready: true,
      });
      await flush(5);
      expect(buttons(MORE[locale])).toHaveLength(1);
    });

    it(`invitations: the row menu trigger is named (${locale})`, async () => {
      useI18n.setState({ locale });
      setFixtures({
        ...ACCESS,
        "/api/admin/invitations": [
          {
            id: "inv-1",
            email: "live@example.com",
            status: "pending",
            role: "client",
            token: "tok-1",
            companyId: null,
            expiresAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
            createdAt: new Date().toISOString(),
          },
        ],
      });
      const { default: UserInvitations } = await import("../../client/src/pages/UserInvitations");
      await renderPage(UserInvitations);
      await flush(10);
      const found = buttons(MORE[locale]);
      expect(found).toHaveLength(1);
      expect(found[0].getAttribute("data-testid")).toBe("button-actions-invite-inv-1");
    });
  }
});
