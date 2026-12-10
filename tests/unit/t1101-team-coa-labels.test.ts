// @vitest-environment jsdom
/**
 * T-1101: Arabic public-page product name swaps, TeamManagement row layout & remove-button
 * accessible name at 360px, ChartOfAccounts edit-icon spacing at 360px, and three Arabic labels.
 */
import fs from "node:fs";
import path from "node:path";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../../client/src/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({
    company: { id: "c-1", name: "Palm Co", baseCurrency: "AED" },
    companyId: "c-1",
    companies: [{ id: "c-1", name: "Palm Co" }],
    hasNoCompanies: false,
    isLoading: false,
    error: null,
  }),
}));

vi.mock("../../client/src/hooks/useCompanyPermission", () => ({
  useCompanyPermission: () => ({ gate: () => ({}) }),
}));

const REPO_ROOT = process.cwd();

function readLocale(locale: "en" | "ar", namespace: string): Record<string, string> {
  const filePath = path.join(REPO_ROOT, "client", "src", "locales", locale, `${namespace}.json`);
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, string>;
}

/**
 * Matches bare product-name uses of "محاسب" (including attached prefixes لـ/ل/و) while ignoring
 * definite "المحاسب", "المحاسبة", possessive "محاسبك"/"محاسبي", or any Arabic suffix.
 */
const BARE_PRODUCT_MUHASIB_RE = /(?<![\u0621-\u064A])[لو]?محاسب(?![\u0621-\u064A])/u;

const PART1_MARKETING_KEYS = [
  "marketing.prPlan_managed",
  "marketing.prPlanPhrase_managed",
] as const;

const PART1_MARKETING_HOME_KEYS = [
  "marketing.hxSavPlan",
  "marketing.hxSavSwOurs",
  "marketing.hxSavSwLess",
  "marketing.hxSavSwMore",
  "marketing.hxSavSheetNote",
  "marketing.hxSavHowIntro",
  "marketing.hxSavHowPlans",
  "marketing.hxCmpTitle",
  "marketing.hxSwitchLead",
  "marketing.hxCmpCaption",
  "marketing.hxCmpCaptionOne",
  "marketing.hxCmpColMuhasib",
  "marketing.hxCmpLinkWafeq",
  "marketing.hxCmpLinkZoho",
  "marketing.hxShowRcptLead",
  "marketing.hxShowVatLead",
  "marketing.hxShowBankLead",
  "marketing.hxFirmMore",
  "marketing.hxFirmSmbLink",
  "marketing.hxTrustTlsDesc",
  "marketing.hxMigLead",
  "marketing.hxMigStep2Desc",
  "marketing.hxFaqEinvA",
] as const;

describe("T-1101 Part 1: Arabic public catalog product name swaps", () => {
  it("matches bare product-name uses without matching accountant/accounting words", () => {
    expect(BARE_PRODUCT_MUHASIB_RE.test("محاسب")).toBe(true);
    expect(BARE_PRODUCT_MUHASIB_RE.test("لمحاسب")).toBe(true);
    expect(BARE_PRODUCT_MUHASIB_RE.test("ومحاسب")).toBe(true);
    expect(BARE_PRODUCT_MUHASIB_RE.test("في محاسب.")).toBe(true);

    expect(BARE_PRODUCT_MUHASIB_RE.test("المحاسب")).toBe(false);
    expect(BARE_PRODUCT_MUHASIB_RE.test("مكاتب المحاسبة")).toBe(false);
    expect(BARE_PRODUCT_MUHASIB_RE.test("محاسبك")).toBe(false);
    expect(BARE_PRODUCT_MUHASIB_RE.test("محاسبي")).toBe(false);
  });

  it("uses [[brand]] in Arabic marketing.json wherever English uses [[brand]] or Ticked", () => {
    const en = readLocale("en", "marketing");
    const ar = readLocale("ar", "marketing");

    for (const key of PART1_MARKETING_KEYS) {
      expect(en[key]).toMatch(/\[\[brand\]\]|Ticked/);
      expect(ar[key]).toContain("[[brand]]");
      expect(BARE_PRODUCT_MUHASIB_RE.test(ar[key])).toBe(false);
    }

    // Accountant-role strings in marketing.json stay untouched.
    expect(ar["marketing.svc7Body"]).toContain("محاسب");
    expect(ar["marketing.svcWhy1Body"]).toContain("محاسب");
  });

  it("uses [[brand]] in Arabic marketingHome.json for every Part 1 key", () => {
    const en = readLocale("en", "marketingHome");
    const ar = readLocale("ar", "marketingHome");

    for (const key of PART1_MARKETING_HOME_KEYS) {
      expect(en[key]).toMatch(/\[\[brand\]\]|Ticked/);
      expect(ar[key]).toContain("[[brand]]");
      expect(BARE_PRODUCT_MUHASIB_RE.test(ar[key])).toBe(false);
    }

    // Two [[brand]] swaps in hxShowVatLead, and {brand} preserved in hxFaqEinvA.
    expect(ar["marketing.hxShowVatLead"].match(/\[\[brand\]\]/g)).toHaveLength(2);
    expect(ar["marketing.hxFaqEinvA"]).toContain("[[brand]]");
    expect(ar["marketing.hxFaqEinvA"]).toContain("{brand}");
    expect(ar["marketing.hxSavSheetNote"]).toContain("لـ[[brand]].");
    expect(ar["marketing.hxFirmSmbLink"]).toContain("لـ[[brand]]");
    expect(ar["marketing.hxTrustTlsDesc"]).toContain("و[[brand]]");
  });
});

describe("T-1101 Part 4: three Arabic labels", () => {
  it("uses the updated Arabic debit-note title, hint, and create-bill label", () => {
    const purchasesAr = readLocale("ar", "purchases");
    const screensAr = readLocale("ar", "screens");

    expect(purchasesAr["purchases.debitNote.listTitle"]).toBe("إشعارات مدينة من الموردين");
    expect(purchasesAr["purchases.debitNote.savedNotApplied"]).toContain(
      "«إشعارات مدينة من الموردين»"
    );
    expect(purchasesAr["purchases.debitNote.savedNotApplied"]).not.toContain(
      "«إشعارات دائنة من الموردين»"
    );
    // Inbound credit notes from suppliers stays unchanged.
    expect(purchasesAr["purchases.inboundCreditNotes"]).toBe(
      "إشعارات دائنة من الموردين بانتظار المراجعة"
    );
    expect(screensAr["screens.createBill"]).toBe("إنشاء فاتورة مورّد");
  });
});

describe(
  "T-1101 Parts 2 & 3: TeamManagement and ChartOfAccounts phone layout",
  { timeout: 30_000 },
  () => {
    let container: HTMLDivElement;
    let root: Root;
    let routes: Array<[string, () => { status?: number; body: unknown }]> = [];

    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });

    beforeAll(async () => {
      Element.prototype.hasPointerCapture ??= () => false;
      Element.prototype.releasePointerCapture ??= () => {};
      Element.prototype.setPointerCapture ??= () => {};
      Element.prototype.scrollIntoView ??= () => {};
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
      const { loadLocale } = await import("../../client/src/lib/i18n");
      await Promise.all([loadLocale("en"), loadLocale("ar")]);
    });

    beforeEach(() => {
      routes = [];
      localStorage.setItem("muhasib_auth_hint", "1");
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : String(input);
          const method = (init?.method ?? "GET").toUpperCase();
          if (url.includes("/api/csrf-token")) return json({ csrfToken: "x" });
          for (const [key, fn] of routes) {
            const [m, pattern] = key.split(" ");
            if (m === method && new RegExp(pattern).test(url)) {
              const r = fn();
              return json(r.body, r.status ?? 200);
            }
          }
          return json([]);
        })
      );
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
    });

    afterEach(async () => {
      act(() => root.unmount());
      container.remove();
      document.body.innerHTML = "";
      vi.unstubAllGlobals();
      const { useI18n } = await import("../../client/src/lib/i18n");
      useI18n.getState().setLocale("en");
    });

    async function flush() {
      for (let i = 0; i < 10; i++) {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 0));
        });
      }
    }

    async function mountWithAppClient(el: ReturnType<typeof createElement>) {
      const { queryClient } = await import("../../client/src/lib/queryClient");
      queryClient.clear();
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: queryClient }, el));
      });
      await flush();
    }

    it("stacks TeamManagement rows on phones, wraps text, and names remove buttons", async () => {
      // jsdom does not compute 360px CSS media-query layout boxes, so we mount the real page
      // and verify the rendered DOM attributes, accessible names, and responsive classes.
      const adminAccess = {
        role: "admin",
        permissions: ["team.manage", "reports.read"],
        grantableRoles: ["accountant", "viewer"],
        viaFirmAccess: false,
      };
      const members = [
        {
          id: "m-owner",
          userId: "u-owner",
          companyId: "c-1",
          role: "owner",
          createdAt: new Date().toISOString(),
          user: {
            id: "u-owner",
            email: "company.owner.with.long.address@example-domain.ae",
            name: "Fatima Al Mansoori",
          },
        },
        {
          id: "m-acct",
          userId: "u-acct",
          companyId: "c-1",
          role: "accountant",
          createdAt: new Date().toISOString(),
          user: {
            id: "u-acct",
            email: "accountant.member.long.email@example-domain.ae",
            name: "Tariq Al Suwaidi",
          },
        },
      ];
      routes.push(["GET .*/team$", () => ({ body: members })]);
      routes.push(["GET .*/team/me", () => ({ body: adminAccess })]);
      routes.push(["GET .*/team/invitations", () => ({ body: [] })]);

      const { default: TeamManagement } = await import("../../client/src/pages/TeamManagement");
      await mountWithAppClient(createElement(TeamManagement));

      const acctRow = container.querySelector<HTMLElement>('[data-testid="member-m-acct"]');
      expect(acctRow).not.toBeNull();
      expect(acctRow!.className).toContain("flex-col");
      expect(acctRow!.className).toContain("gap-3");
      expect(acctRow!.className).toContain("sm:flex-row");
      expect(acctRow!.className).toContain("sm:items-center");
      expect(acctRow!.className).toContain("sm:justify-between");

      const nameEl = acctRow!.querySelector<HTMLElement>('p[title="Tariq Al Suwaidi"]');
      expect(nameEl).not.toBeNull();
      expect(nameEl!.className).toContain("break-words");
      expect(nameEl!.parentElement?.className).toContain("min-w-0");

      const emailEl = acctRow!.querySelector<HTMLElement>(
        'p[title="accountant.member.long.email@example-domain.ae"]'
      );
      expect(emailEl).not.toBeNull();
      expect(emailEl!.getAttribute("dir")).toBe("ltr");
      expect(emailEl!.className).toContain("break-all");

      const roleSelect = acctRow!.querySelector<HTMLElement>('[data-testid="select-role-m-acct"]');
      expect(roleSelect).not.toBeNull();
      expect(roleSelect!.getAttribute("aria-label")).toContain("Tariq Al Suwaidi");

      const removeAcct = acctRow!.querySelector<HTMLButtonElement>(
        '[data-testid="button-remove-m-acct"]'
      );
      expect(removeAcct).not.toBeNull();
      expect(removeAcct!.disabled).toBe(false);
      expect(removeAcct!.getAttribute("aria-label")).toContain("Tariq Al Suwaidi");
      expect(removeAcct!.getAttribute("title")).toContain("Tariq Al Suwaidi");

      // Owner row stays disabled for non-owner managers and still carries the member's name.
      const removeOwner = container.querySelector<HTMLButtonElement>(
        '[data-testid="button-remove-m-owner"]'
      );
      expect(removeOwner).not.toBeNull();
      expect(removeOwner!.disabled).toBe(true);
      expect(removeOwner!.getAttribute("aria-label")).toContain("Fatima Al Mansoori");
    });

    it("adds phone-scoped logical spacing to ChartOfAccounts balance and edit cells", async () => {
      // jsdom does not evaluate CSS media-query layout overlap against mobile.css at 360px, so we
      // mount the real page and verify the rendered amount and actions cells carry phone-scoped
      // logical spacing and no bare w-px collapse below md.
      const accounts = [
        {
          account: {
            id: "cash-1",
            code: "1010",
            name: "Cash on hand",
            nameEn: "Cash on hand",
            nameAr: "النقدية",
            type: "asset",
            parentId: null,
            isActive: true,
          },
          balance: 12500.5,
          debitTotal: 12500.5,
          creditTotal: 0,
        },
        {
          account: {
            id: "ar-1",
            code: "1040",
            name: "Accounts Receivable",
            nameEn: "Accounts Receivable",
            nameAr: "الذمم المدينة",
            type: "asset",
            parentId: null,
            isActive: true,
          },
          balance: 8450,
          debitTotal: 8450,
          creditTotal: 0,
        },
      ];

      const { default: ChartOfAccounts } = await import("../../client/src/pages/ChartOfAccounts");
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, queryFn: () => Promise.resolve(accounts) } },
      });
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client }, createElement(ChartOfAccounts)));
      });
      await flush();

      for (const id of ["cash-1", "ar-1"]) {
        const row = container.querySelector<HTMLTableRowElement>(
          `[data-testid="row-account-${id}"]`
        );
        expect(row).not.toBeNull();

        const amountCell = row!.querySelector<HTMLTableCellElement>('td[data-cell="amount"]');
        const actionsCell = row!.querySelector<HTMLTableCellElement>('td[data-cell="actions"]');
        const editBtn = actionsCell?.querySelector<HTMLButtonElement>(
          `[data-testid="button-edit-account-${id}"]`
        );

        expect(amountCell).not.toBeNull();
        expect(actionsCell).not.toBeNull();
        expect(editBtn).not.toBeNull();

        // Phone-scoped logical spacing on the amount cell; no physical left/right utilities.
        const amountClasses = amountCell!.className.split(/\s+/);
        expect(amountClasses).toContain("max-md:me-1");
        expect(amountClasses.some((c) => /\b(ml|mr|pl|pr)-/.test(c))).toBe(false);

        // Actions cell keeps desktop w-px at md+, expands on phones, and counters mobile.css -me.
        const actionClasses = actionsCell!.className.split(/\s+/);
        expect(actionClasses).toContain("md:w-px");
        expect(actionClasses).not.toContain("w-px");
        expect(actionClasses).toContain("max-md:w-auto");
        expect(actionClasses).toContain("max-md:!me-0");
      }
    });
  }
);
