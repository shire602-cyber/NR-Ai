// @vitest-environment jsdom
// T-566: Small Business Relief election and the manual adjustments editor on the CT screen.
// The preview passes sbrElected to the server; a saved draft/computed return PATCHes the election
// and the adjustments (ledger rows are never sent) and recomputes through POST /compute; a filed
// return is read-only. Renders the real components against a stubbed API.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toast = vi.fn();
const companyState = vi.hoisted(() => ({ id: "c1" }));
vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({
    company: { fiscalYearStartMonth: 1 },
    companyId: companyState.id,
    isLoading: false,
  }),
}));
vi.mock("@/hooks/useCompanyPermission", () => ({
  useCompanyPermission: () => ({ gate: () => ({}), gateApproval: () => ({}) }),
}));
vi.mock("@/components/firm/AskNajmaButton", () => ({ AskNajmaButton: () => null }));
vi.mock("@/pages/corporateTax/CtYearEndPanel", () => ({ CtYearEndPanel: () => null }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));

import CorporateTax from "../../client/src/pages/CorporateTax";
import { CtAdjustmentsEditor } from "../../client/src/pages/corporateTax/CtAdjustmentsEditor";
import { loadLocale, translateNow, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const CALC = {
  periodStart: "2026-01-01",
  periodEnd: "2026-12-31",
  totalRevenue: 500000,
  totalExpenses: 100000,
  grossProfit: 400000,
  totalDeductions: 0,
  taxableIncome: 400000,
  exemptionThreshold: 375000,
  taxableAmount: 25000,
  taxRate: 0.09,
  taxPayable: 2250,
  journalEntriesProcessed: 12,
  smallBusinessRelief: {
    eligible: true,
    elected: false,
    applied: false,
    ineligibleReason: null,
    taxPayableWithRelief: 0,
    taxPayableWithoutRelief: 2250,
  },
};

const COMPUTATION = {
  totalAddBacks: 1000,
  totalDeductions: 0,
  taxableIncome: 401000,
  taxPayable: 2340,
  smallBusinessRelief: { eligible: true, applied: false },
};

const LEDGER_ROW = {
  id: "ledger-acc-1",
  category: "fines_penalties",
  amount: 300,
  label: "Fines (posted)",
  source: "ledger",
  accountId: "11111111-1111-4111-8111-111111111111",
};
const MANUAL_ROW = { id: "m-1", category: "other_addback", amount: 1000, source: "manual" };

const returnRow = (status: string) => ({
  id: "ret-1",
  companyId: "c1",
  taxPeriodStart: "2026-01-01",
  taxPeriodEnd: "2026-12-31",
  totalRevenue: 500000,
  totalExpenses: 100000,
  totalDeductions: 0,
  taxableIncome: 401000,
  exemptionThreshold: 375000,
  taxRate: 0.09,
  taxPayable: 2340,
  status,
  smallBusinessRelief: false,
  workpaper: {
    adjustments: [MANUAL_ROW],
    ledgerAdjustments: [LEDGER_ROW],
    elections: { smallBusinessReliefElected: false },
    computation: COMPUTATION,
  },
  notes: null,
  createdAt: "2026-11-26T00:00:00.000Z",
});

let root: Root;
let container: HTMLElement;
let calls: { method: string; url: string; body: any }[];
let reliefOverride: Record<string, unknown> | null = null;
let listFetches = 0;
let listRows: unknown[] = [];

const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
const setValue = async (el: HTMLInputElement | HTMLSelectElement, value: string) => {
  await act(async () => {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(proto.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(
      new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true })
    );
  });
};
const byTestId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement;
const patches = () => calls.filter((c) => c.method === "PATCH");

function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (url.includes("/api/csrf-token")) return Promise.resolve(json({ csrfToken: "t" }));
      calls.push({ method, url, body });
      if (url.includes("/corporate-tax/calculate")) {
        const elected = url.includes("sbrElected=true");
        return Promise.resolve(
          json({
            ...CALC,
            // The server reports rate 0 once the relief is applied.
            ...(elected ? { taxRate: 0, taxPayable: 0, taxableAmount: 0 } : {}),
            smallBusinessRelief: reliefOverride ?? {
              ...CALC.smallBusinessRelief,
              elected,
              applied: elected,
            },
          })
        );
      }
      if (method === "POST" && url.endsWith("/corporate-tax/returns")) {
        return Promise.resolve(json(returnRow("draft"), 201));
      }
      if (method === "PATCH") {
        return Promise.resolve(
          json({
            ...returnRow("draft"),
            smallBusinessRelief: body.smallBusinessReliefElected === true,
            workpaper: {
              ...returnRow("draft").workpaper,
              adjustments: body.adjustments ?? [MANUAL_ROW],
              elections: { smallBusinessReliefElected: body.smallBusinessReliefElected === true },
            },
            computation: COMPUTATION,
          })
        );
      }
      if (method === "POST" && url.endsWith("/compute")) {
        return Promise.resolve(
          json({ return: returnRow("computed"), computation: { ...COMPUTATION, taxPayable: 2400 } })
        );
      }
      if (url.endsWith("/corporate-tax/returns")) {
        listFetches += 1;
        if (listFetches > 1) return new Promise<Response>(() => {}); // a refetch that never lands
        return Promise.resolve(json(listRows));
      }
      if (url.endsWith("/related-parties")) return Promise.resolve(json([]));
      return Promise.resolve(json({}));
    })
  );
}

function renderEditor(status: string, onUpdated = vi.fn()) {
  return act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(CtAdjustmentsEditor, { taxReturn: returnRow(status), onUpdated })
      )
    );
  });
}

describe("T-566 CT SBR election and adjustments", () => {
  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useI18n.setState({ locale: "en" });
    await loadLocale("en");
    queryClient.clear();
    toast.mockClear();
    calls = [];
    reliefOverride = null;
    companyState.id = "c1";
    listFetches = 0;
    listRows = [];
    stubFetch();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  it("asks the preview for sbrElected=true when the election is switched on", async () => {
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(CorporateTax))
      );
    });
    await flush();
    const label = translateNow("hr.calculate");
    const calcButton = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === label
    )!;
    await act(async () => calcButton.click());
    await vi.waitFor(() => expect(byTestId("ct-preview-sbr-switch")).not.toBeNull());
    expect(byTestId("ct-preview-sbr").textContent).toContain(
      translateNow("corporateTax.sbrWithoutRelief")
    );
    const first = calls.find((c) => c.url.includes("/calculate"))!;
    expect(first.url).not.toContain("sbrElected");

    await act(async () => byTestId("ct-preview-sbr-switch").click());
    await vi.waitFor(() =>
      expect(calls.filter((c) => c.url.includes("sbrElected=true")).length).toBe(1)
    );
    await vi.waitFor(() =>
      expect(byTestId("ct-preview-sbr-verdict").textContent).toContain(
        translateNow("corporateTax.sbrApplied")
      )
    );
  });

  it("PATCHes the election on a draft return", async () => {
    const onUpdated = vi.fn();
    await renderEditor("draft", onUpdated);
    await act(async () => byTestId("ct-return-sbr-switch").click());
    await vi.waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0].url).toContain("/api/corporate-tax/returns/ret-1");
    expect(patches()[0].body).toEqual({ smallBusinessReliefElected: true });
    await vi.waitFor(() => expect(onUpdated).toHaveBeenCalledTimes(1));
    expect(onUpdated.mock.calls[0][0]).not.toHaveProperty("computation");
  });

  it("sends edited manual adjustments only (ledger rows stay server-side) and shows the server figures", async () => {
    await renderEditor("computed");
    expect(byTestId("ct-ledger-adjustments").textContent).toContain("Fines (posted)");
    expect(byTestId("ct-server-computation").textContent).toContain("2,340");

    const amount = container.querySelector("#m-1-amount") as HTMLInputElement;
    await setValue(amount, "1250.50");
    await setValue(
      container.querySelector("#m-1-category") as HTMLSelectElement,
      "entertainment_50"
    );
    await setValue(container.querySelector("#m-1-label") as HTMLInputElement, "Client dinner");
    await act(async () => byTestId("button-ct-adjustments-save").click());
    await vi.waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0].body).toEqual({
      adjustments: [
        {
          id: "m-1",
          category: "entertainment_50",
          amount: 1250.5,
          source: "manual",
          label: "Client dinner",
        },
      ],
    });
    expect(JSON.stringify(patches()[0].body)).not.toContain("ledger-acc-1");
  });

  it("adds and removes rows, blocks an invalid amount, and recomputes through POST /compute", async () => {
    await renderEditor("draft");
    await act(async () => byTestId("button-ct-adjustment-add").click());
    const rows = container.querySelectorAll('[data-testid^="ct-adjustment-manual-"]');
    expect(rows).toHaveLength(1);
    // A new row starts blank, which is not a valid adjustment.
    expect((byTestId("button-ct-adjustments-save") as HTMLButtonElement).disabled).toBe(true);
    const amount = rows[0].querySelector('input[inputmode="decimal"]') as HTMLInputElement;
    await setValue(amount, "12.345");
    expect((byTestId("button-ct-recompute") as HTMLButtonElement).disabled).toBe(true);
    expect((byTestId("button-ct-adjustments-save") as HTMLButtonElement).disabled).toBe(true);
    await setValue(amount, "75");
    await act(async () => byTestId("button-ct-recompute").click());
    await vi.waitFor(() => expect(calls.some((c) => c.url.endsWith("/compute"))).toBe(true));
    const compute = calls.find((c) => c.url.endsWith("/compute"))!;
    expect(compute.method).toBe("POST");
    expect(compute.body.adjustments).toHaveLength(2);
    expect(compute.body.adjustments[1]).toMatchObject({ category: "other_addback", amount: 75 });
    await vi.waitFor(() =>
      expect(byTestId("ct-server-computation").textContent).toContain("2,400")
    );

    await act(async () =>
      (
        container.querySelector(
          '[data-testid^="button-ct-adjustment-remove-"]'
        ) as HTMLButtonElement
      ).click()
    );
    expect(container.querySelectorAll('[data-testid^="ct-adjustment-"]').length).toBeLessThan(3);
  });

  it("detail summary shows the server's add-backs and deductions, consistent with taxable income", async () => {
    // Manual add-back of 1,000 and an exempt-income adjustment of 5,000: the saved base inputs
    // still say deductions 0, so the summary must take the server's figures for every row.
    listRows = [
      {
        ...returnRow("computed"),
        workpaper: {
          ...returnRow("computed").workpaper,
          adjustments: [
            MANUAL_ROW,
            { id: "m-2", category: "exempt_income", amount: 5000, source: "manual" },
          ],
          computation: {
            ...COMPUTATION,
            totalAddBacks: 1000,
            totalDeductions: 5000,
            taxableIncome: 396000,
          },
        },
      },
    ];
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(CorporateTax))
      );
    });
    await flush();
    await vi.waitFor(() => expect(byTestId("button-ct-more-ret-1")).not.toBeNull());
    await act(async () => {
      byTestId("button-ct-more-ret-1").dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false })
      );
    });
    await flush();
    await act(async () =>
      (document.querySelector('[data-testid="menu-ct-view-ret-1"]') as HTMLElement).click()
    );
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="ct-server-addbacks"]')).not.toBeNull()
    );
    const text = (id: string) => document.querySelector(`[data-testid="${id}"]`)?.textContent ?? "";
    expect(text("ct-server-addbacks")).toContain("1,000");
    expect(text("ct-detail-deductions")).toContain("5,000");
    // revenue - expenses + add-backs - deductions = 500,000 - 100,000 + 1,000 - 5,000
    expect(500000 - 100000 + 1000 - 5000).toBe(396000);
    expect(document.body.textContent).toContain("396,000");
  });

  it("renders a filed return read-only", async () => {
    await renderEditor("filed");
    expect(byTestId("ct-adjustments-readonly")).not.toBeNull();
    for (const id of [
      "ct-return-sbr-switch",
      "button-ct-adjustment-add",
      "button-ct-adjustments-save",
      "button-ct-recompute",
    ]) {
      expect((byTestId(id) as HTMLButtonElement).disabled).toBe(true);
    }
    expect((container.querySelector("#m-1-amount") as HTMLInputElement).disabled).toBe(true);
    expect(calls.filter((c) => c.method !== "GET")).toHaveLength(0);
  });

  async function calculatePreview() {
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(CorporateTax))
      );
    });
    await flush();
    const label = translateNow("hr.calculate");
    const calcButton = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === label
    )!;
    await act(async () => calcButton.click());
    await vi.waitFor(() => expect(byTestId("ct-preview-sbr-switch")).not.toBeNull());
  }

  it("shows the ineligible reason from catalog copy in Arabic, never the server's English note", async () => {
    reliefOverride = {
      eligible: false,
      elected: false,
      applied: false,
      note: "English only server note",
      ineligibleReason: "revenue_cap",
    };
    await loadLocale("ar");
    await act(async () => useI18n.getState().setLocale("ar"));
    await calculatePreview();
    const text = byTestId("ct-preview-sbr").textContent ?? "";
    const reason = translateNow("corporateTax.sbrReasonRevenueCap");
    expect(reason).toMatch(/[؀-ۿ]/);
    expect(text).toContain(reason);
    expect(text).not.toContain("English only server note");
  });

  it("carries the preview election in the create body", async () => {
    await calculatePreview();
    await act(async () => byTestId("ct-preview-sbr-switch").click());
    await vi.waitFor(() =>
      expect(calls.filter((c) => c.url.includes("sbrElected=true")).length).toBe(1)
    );
    await vi.waitFor(() =>
      expect(byTestId("ct-preview-sbr-verdict").textContent).toContain(
        translateNow("corporateTax.sbrApplied")
      )
    );
    const label = translateNow("corporateTaxScreen.saveAsDraft");
    const save = () =>
      [...container.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === label
      ) as HTMLButtonElement;
    await vi.waitFor(() => expect(save().disabled).toBe(false));
    await act(async () => save().click());
    await vi.waitFor(() =>
      expect(
        calls.some((c) => c.method === "POST" && c.url.endsWith("/corporate-tax/returns"))
      ).toBe(true)
    );
    const create = calls.find(
      (c) => c.method === "POST" && c.url.endsWith("/corporate-tax/returns")
    )!;
    expect(create.body.smallBusinessReliefElected).toBe(true);
  });

  it("elect, then type a workpaper row: the screen shows the statutory rate and matches what is saved", async () => {
    await calculatePreview();
    await act(async () => byTestId("ct-preview-sbr-switch").click());
    await vi.waitFor(() =>
      expect(byTestId("ct-preview-sbr-verdict").textContent).toContain(
        translateNow("corporateTax.sbrApplied")
      )
    );
    const revenue = [...container.querySelectorAll("tbody tr")]
      .map((tr) => tr.querySelectorAll("td")[2]?.querySelector('input[type="number"]'))
      .find(Boolean) as HTMLInputElement;
    await setValue(revenue, "1000000");
    // (1,000,000 - 375,000) x 9% = 56,250: never the relief-adjusted 0%.
    await vi.waitFor(() => expect(container.textContent).toContain("56,250"));
    expect(byTestId("ct-preview-sbr-switch")).toBeNull();
    const label = translateNow("corporateTaxScreen.saveAsDraft");
    const save = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === label
    ) as HTMLButtonElement;
    await act(async () => save.click());
    await vi.waitFor(() =>
      expect(
        calls.some((c) => c.method === "POST" && c.url.endsWith("/corporate-tax/returns"))
      ).toBe(true)
    );
    const create = calls.find(
      (c) => c.method === "POST" && c.url.endsWith("/corporate-tax/returns")
    )!;
    expect(create.body.totalRevenue).toBe(1000000);
    expect(create.body).not.toHaveProperty("smallBusinessReliefElected");
  });

  it("drops the preview election when the company changes", async () => {
    await calculatePreview();
    await act(async () => byTestId("ct-preview-sbr-switch").click());
    await vi.waitFor(() =>
      expect(calls.filter((c) => c.url.includes("sbrElected=true")).length).toBe(1)
    );
    companyState.id = "c2";
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(CorporateTax))
      );
    });
    await flush();
    calls.length = 0;
    const label = translateNow("hr.calculate");
    const calcButton = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === label
    )!;
    await act(async () => calcButton.click());
    await vi.waitFor(() =>
      expect(calls.some((c) => c.url.includes("/c2/corporate-tax/calculate"))).toBe(true)
    );
    expect(calls.filter((c) => c.url.includes("sbrElected=true"))).toHaveLength(0);
  });

  it("sends no preview request when the period changes after electing", async () => {
    await calculatePreview();
    await act(async () => byTestId("ct-preview-sbr-switch").click());
    await vi.waitFor(() =>
      expect(calls.filter((c) => c.url.includes("sbrElected=true")).length).toBe(1)
    );
    await flush();
    calls.length = 0;
    await act(async () => (document.querySelector("#periodEnd") as HTMLButtonElement).click());
    const day = [...document.querySelectorAll('.rdp button[name="day"]')].find(
      (b) => b.getAttribute("aria-selected") !== "true" && !(b as HTMLButtonElement).disabled
    ) as HTMLButtonElement;
    await act(async () => day.click());
    await flush();
    await flush();
    expect(calls.filter((c) => c.url.includes("/corporate-tax/calculate"))).toHaveLength(0);
  });

  it("accepts a stored zero-amount manual adjustment (the server allows it)", async () => {
    const row = returnRow("draft");
    row.workpaper.adjustments = [{ ...MANUAL_ROW, amount: 0 }];
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(CtAdjustmentsEditor, { taxReturn: row, onUpdated: vi.fn() })
        )
      );
    });
    expect((byTestId("button-ct-adjustments-save") as HTMLButtonElement).disabled).toBe(false);
    expect((byTestId("button-ct-recompute") as HTMLButtonElement).disabled).toBe(false);
    await act(async () => byTestId("button-ct-adjustments-save").click());
    await vi.waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0].body.adjustments[0].amount).toBe(0);
  });

  it("keeps unsaved adjustment edits when the election is toggled", async () => {
    await renderEditor("draft");
    await setValue(container.querySelector("#m-1-amount") as HTMLInputElement, "777");
    await act(async () => byTestId("ct-return-sbr-switch").click());
    await vi.waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0].body).toEqual({ smallBusinessReliefElected: true });
    await flush();
    expect((container.querySelector("#m-1-amount") as HTMLInputElement).value).toBe("777");
  });

  it("shows an unsaved-changes hint for edited rows and clears it after saving", async () => {
    await renderEditor("draft");
    expect(container.querySelector('[data-testid="ct-adjustments-unsaved"]')).toBeNull();
    await setValue(container.querySelector("#m-1-amount") as HTMLInputElement, "5");
    expect(byTestId("ct-adjustments-unsaved").textContent).toBe(
      translateNow("corporateTax.adjUnsaved")
    );
    await act(async () => byTestId("button-ct-adjustments-save").click());
    await vi.waitFor(() =>
      expect(container.querySelector('[data-testid="ct-adjustments-unsaved"]')).toBeNull()
    );
  });

  it("reopens a saved return with the saved rows before the list refetch lands", async () => {
    listRows = [returnRow("draft")];
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(CorporateTax))
      );
    });
    const moreButton = () =>
      container.querySelector('button[data-testid^="button-ct-more-"]') as HTMLButtonElement;
    // The row's actions live in the "..." menu: open it, then pick "View details".
    const openView = async () => {
      await act(async () => {
        moreButton().dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false })
        );
      });
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid^="menu-ct-view-"]')).not.toBeNull()
      );
      await act(async () =>
        (document.querySelector('[data-testid^="menu-ct-view-"]') as HTMLElement).click()
      );
    };
    await vi.waitFor(() => expect(moreButton()).not.toBeNull());
    await openView();
    await vi.waitFor(() => expect(document.querySelector("#m-1-amount")).not.toBeNull());
    await setValue(document.querySelector("#m-1-amount") as HTMLInputElement, "321");
    await act(async () =>
      (document.querySelector('[data-testid="button-ct-adjustments-save"]') as HTMLElement).click()
    );
    await vi.waitFor(() => expect(patches()).toHaveLength(1));
    await flush();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await vi.waitFor(() => expect(document.querySelector("#m-1-amount")).toBeNull());
    await openView();
    await vi.waitFor(() => expect(document.querySelector("#m-1-amount")).not.toBeNull());
    expect((document.querySelector("#m-1-amount") as HTMLInputElement).value).toBe("321");
  });

  it("shows Arabic labels", async () => {
    await loadLocale("ar");
    await act(async () => useI18n.getState().setLocale("ar"));
    await renderEditor("draft");
    const text = container.textContent ?? "";
    for (const key of [
      "corporateTax.adjTitle",
      "corporateTax.sbrElectLabel",
      "corporateTax.adjSave",
    ]) {
      const ar = translateNow(key);
      expect(ar).not.toBe(key);
      expect(ar).toMatch(/[؀-ۿ]/);
      expect(text).toContain(ar);
    }
    // Category options come from the shared Arabic labels.
    expect((container.querySelector("#m-1-category") as HTMLSelectElement).textContent).toContain(
      "إضافة أخرى"
    );
  });
});
