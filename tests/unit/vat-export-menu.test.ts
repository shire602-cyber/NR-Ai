// @vitest-environment jsdom
/**
 * T-906: draft VAT return rows and mobile cards relabel the edit action to "Notes" (opening the
 * same workbook editor) and collapse PDF, XLSX and EmaraTax portal CSV exports into one "Export"
 * dropdown menu.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ActiveCompanyProvider } from "../../client/src/components/ActiveCompanyProvider";
import { downloadVatReturnCsv } from "../../client/src/components/vat/VatReturnControls";
import { companyAccessQueryKey } from "../../client/src/lib/auth";
import { setAuthHint } from "../../client/src/lib/authHint";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";
import { permissionsForRole } from "../../shared/permissions";
import { COMPANY, COMPANY_ID } from "./helpers/form-harness";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROFILE_PATH = `/api/companies/${COMPANY_ID}`;
const DRAFT_RETURN = {
  id: "vat-ret-00112233-4455-6677-8899-aabbccddeeff",
  companyId: COMPANY_ID,
  periodStart: "2026-07-01",
  periodEnd: "2026-09-30",
  dueDate: "2026-10-28",
  taxYearEnd: null,
  vatStagger: "Quarterly",
  status: "draft",
  reconciliationSnapshot: null,
  amendsReturnId: null,
  box1aAbuDhabiAmount: 0,
  box1aAbuDhabiVat: 0,
  box1aAbuDhabiAdj: 0,
  box1bDubaiAmount: 10000,
  box1bDubaiVat: 500,
  box1bDubaiAdj: 0,
  box1cSharjahAmount: 0,
  box1cSharjahVat: 0,
  box1cSharjahAdj: 0,
  box1dAjmanAmount: 0,
  box1dAjmanVat: 0,
  box1dAjmanAdj: 0,
  box1eUmmAlQuwainAmount: 0,
  box1eUmmAlQuwainVat: 0,
  box1eUmmAlQuwainAdj: 0,
  box1fRasAlKhaimahAmount: 0,
  box1fRasAlKhaimahVat: 0,
  box1fRasAlKhaimahAdj: 0,
  box1gFujairahAmount: 0,
  box1gFujairahVat: 0,
  box1gFujairahAdj: 0,
  box2TouristRefundAmount: 0,
  box2TouristRefundVat: 0,
  box3ReverseChargeAmount: 0,
  box3ReverseChargeVat: 0,
  box4ZeroRatedAmount: 0,
  box5ExemptAmount: 0,
  box6ImportsAmount: 0,
  box6ImportsVat: 0,
  box7ImportsAdjAmount: 0,
  box7ImportsAdjVat: 0,
  box8TotalAmount: 10000,
  box8TotalVat: 500,
  box8TotalAdj: 0,
  box9ExpensesAmount: 2000,
  box9ExpensesVat: 100,
  box9ExpensesAdj: 0,
  box10ReverseChargeAmount: 0,
  box10ReverseChargeVat: 0,
  box11TotalAmount: 2000,
  box11TotalVat: 100,
  box11TotalAdj: 0,
  box12TotalDueTax: 500,
  box13RecoverableTax: 100,
  box14PayableTax: 400,
  adjustmentAmount: null,
  adjustmentReason: null,
  submittedBy: null,
  submittedAt: null,
  ftaReferenceNumber: null,
  paymentStatus: null,
  paymentAmount: null,
  paymentDate: null,
  notes: "Existing draft note",
  declarantName: null,
  declarantPosition: null,
  declarationDate: null,
  createdAt: "2026-10-01T00:00:00.000Z",
};

let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (globalThis as { PointerEvent?: unknown }).PointerEvent ??= MouseEvent;
  (Element.prototype as any).scrollIntoView ??= () => {};
  (Element.prototype as any).hasPointerCapture ??= () => false;
  (Element.prototype as any).setPointerCapture ??= () => {};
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
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
  await import("../../client/src/pages/VATFiling");
}, 120_000);

afterAll(() => queryClient.clear());

beforeEach(() => {
  queryClient.clear();
  useI18n.getState().setLocale("en");
  setAuthHint();
  queryClient.setQueryData(["/api/companies"], [{ ...COMPANY }]);
  queryClient.setQueryData(companyAccessQueryKey(COMPANY_ID), {
    role: "owner",
    permissions: permissionsForRole("owner"),
    grantableRoles: [],
    viaFirmAccess: false,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), "http://localhost").pathname;
      const body =
        path === "/api/companies"
          ? [{ ...COMPANY }]
          : path === PROFILE_PATH
            ? { ...COMPANY }
            : path === `${PROFILE_PATH}/team/me`
              ? {
                  role: "owner",
                  permissions: permissionsForRole("owner"),
                  grantableRoles: [],
                  viaFirmAccess: false,
                }
              : path === `${PROFILE_PATH}/vat-returns`
                ? [DRAFT_RETURN]
                : null;
      return new Response(JSON.stringify(body ?? { message: "not found" }), {
        status: body === null ? 404 : 200,
        headers: { "content-type": "application/json" },
      });
    })
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  queryClient.clear();
  vi.unstubAllGlobals();
});

const settle = async () => {
  for (let i = 0; i < 10; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
};

const byId = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

async function mountPage() {
  const { default: VATFiling } = await import("../../client/src/pages/VATFiling");
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(ActiveCompanyProvider, null, createElement(VATFiling))
      )
    );
  });
  for (let i = 0; i < 100 && !byId(`row-return-${DRAFT_RETURN.id}`); i++) {
    await act(async () => new Promise((r) => setTimeout(r, 50)));
  }
  await settle();
}

async function openDropdownMenu(trigger: HTMLElement) {
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })
    );
  });
  await settle();
}

describe("T-906: VAT filing row actions and Export menu", () => {
  it("labels the draft row and mobile card edit button as 'Notes' and opens the same editor", async () => {
    await mountPage();

    const rowEditBtn = byId(`button-edit-${DRAFT_RETURN.id}`);
    expect(rowEditBtn).toBeTruthy();
    expect(rowEditBtn!.textContent?.trim()).toBe("Notes");
    expect(rowEditBtn!.textContent).not.toMatch(/\bEdit\b/);

    const mobileEditBtn = byId(`mobile-button-edit-vat-${DRAFT_RETURN.id}`);
    expect(mobileEditBtn).toBeTruthy();
    expect(mobileEditBtn!.textContent?.trim()).toBe("Notes");

    // Hero Edit button stays unchanged.
    const heroEditBtn = byId("button-hero-edit-return");
    expect(heroEditBtn?.textContent?.trim()).toBe("Edit");

    await act(async () => {
      rowEditBtn!.click();
    });
    await settle();

    const editor = byId("vat201-workbook-page");
    expect(editor).toBeTruthy();
    const notesArea = document.getElementById("vat-return-notes") as HTMLTextAreaElement | null;
    expect(notesArea?.value).toBe("Existing draft note");
  });

  it("renders one Export trigger per row with no standalone PDF/XLSX buttons outside the menu", async () => {
    await mountPage();

    const desktopRow = byId(`row-return-${DRAFT_RETURN.id}`)!;
    const triggers = desktopRow.querySelectorAll(
      `[data-testid="button-vat-export-${DRAFT_RETURN.id}"]`
    );
    expect(triggers).toHaveLength(1);
    expect(triggers[0].textContent?.trim()).toBe("Export");

    // Standalone PDF/XLSX export buttons are not rendered outside the open menu.
    expect(byId(`button-export-pdf-${DRAFT_RETURN.id}`)).toBeNull();
    expect(byId(`button-export-vat201-excel-${DRAFT_RETURN.id}`)).toBeNull();
    expect(byId(`button-export-emaratax-csv-${DRAFT_RETURN.id}`)).toBeNull();

    // Opening the menu reveals PDF, XLSX and EmaraTax portal CSV in order.
    await openDropdownMenu(triggers[0] as HTMLElement);

    const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
    expect(items.map((el) => el.getAttribute("data-testid"))).toEqual([
      `button-export-pdf-${DRAFT_RETURN.id}`,
      `button-export-vat201-excel-${DRAFT_RETURN.id}`,
      `button-export-emaratax-csv-${DRAFT_RETURN.id}`,
    ]);
    expect(items.map((el) => el.textContent?.trim())).toEqual([
      "PDF",
      "XLSX",
      "EmaraTax portal CSV",
    ]);
  });

  it("renders the mobile card Export menu with mobile-prefixed testids", async () => {
    await mountPage();

    const mobileList = byId("mobile-vat-return-list")!;
    const mobileTriggers = mobileList.querySelectorAll(
      `[data-testid="mobile-button-vat-export-${DRAFT_RETURN.id}"]`
    );
    expect(mobileTriggers).toHaveLength(1);
    expect(mobileTriggers[0].textContent?.trim()).toBe("Export");

    expect(byId(`mobile-button-export-pdf-${DRAFT_RETURN.id}`)).toBeNull();
    expect(byId(`mobile-button-export-vat201-excel-${DRAFT_RETURN.id}`)).toBeNull();
    expect(byId(`mobile-button-export-emaratax-csv-${DRAFT_RETURN.id}`)).toBeNull();

    await openDropdownMenu(mobileTriggers[0] as HTMLElement);

    const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
    expect(items.map((el) => el.getAttribute("data-testid"))).toEqual([
      `mobile-button-export-pdf-${DRAFT_RETURN.id}`,
      `mobile-button-export-vat201-excel-${DRAFT_RETURN.id}`,
      `mobile-button-export-emaratax-csv-${DRAFT_RETURN.id}`,
    ]);
    expect(items.map((el) => el.textContent?.trim())).toEqual([
      "PDF",
      "XLSX",
      "EmaraTax portal CSV",
    ]);
  });

  it("uses the Arabic labels for Notes, Export and EmaraTax portal CSV", async () => {
    useI18n.getState().setLocale("ar");
    await mountPage();

    expect(byId(`button-edit-${DRAFT_RETURN.id}`)!.textContent?.trim()).toBe("ملاحظات");
    expect(byId(`mobile-button-edit-vat-${DRAFT_RETURN.id}`)!.textContent?.trim()).toBe("ملاحظات");

    const trigger = byId(`button-vat-export-${DRAFT_RETURN.id}`)!;
    expect(trigger.textContent?.trim()).toBe("تصدير");

    await openDropdownMenu(trigger);
    const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
    expect(items.map((el) => el.textContent?.trim())).toEqual([
      "PDF",
      "XLSX",
      "ملف CSV لبوابة إمارات تاكس",
    ]);
  });
});

describe("T-906: downloadVatReturnCsv helper", () => {
  it("fetches the CSV endpoint, downloads with the expected filename, and throws on non-ok response", async () => {
    const fetchMock = vi.fn(async () => new Response("box,amount\n1a,100\n", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const createObjectURL = vi.fn(() => "blob:vat-csv");
    const revokeObjectURL = vi.fn();
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;

    const clicked: Array<{ href: string; download: string }> = [];
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      clicked.push({ href: this.href, download: this.download });
    });

    try {
      await downloadVatReturnCsv(DRAFT_RETURN.id);

      expect(fetchMock).toHaveBeenCalledWith(
        `/api/vat-returns/${DRAFT_RETURN.id}/export?format=csv`,
        expect.objectContaining({ credentials: "include" })
      );
      expect(clicked).toEqual([
        { href: "blob:vat-csv", download: `vat201-${DRAFT_RETURN.id.slice(0, 8)}-fta.csv` },
      ]);
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:vat-csv");

      fetchMock.mockResolvedValueOnce(new Response("boom", { status: 500 }));
      await expect(downloadVatReturnCsv(DRAFT_RETURN.id)).rejects.toThrow(/500/);
    } finally {
      clickSpy.mockRestore();
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});
