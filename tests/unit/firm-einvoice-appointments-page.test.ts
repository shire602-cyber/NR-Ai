// @vitest-environment jsdom
/**
 * The firm e-invoicing appointment tracker page: state summary, deadline counter, state filter,
 * name search, sort by state, the per-row settings control and a CSV export of the visible rows
 * that carries booleans only (no TRN or TIN). Renders the real page in jsdom. The states come
 * from the server (`firmEInvoicingStates`); the filter helpers and CSV builder are pure functions.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appointmentsCsv,
  daysToAppointmentDeadline,
  filterAppointmentRows,
  stateCounts,
  type EInvoiceAppointmentRow,
} from "../../shared/firm-einvoice-appointments";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const state = vi.hoisted(() => ({
  fixtures: {} as Record<string, unknown>,
  apiCalls: [] as string[],
  setActive: vi.fn(async (_id: string) => undefined),
}));

vi.mock("../../client/src/lib/queryClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../client/src/lib/queryClient")>();
  const { QueryClient: QC } = await import("@tanstack/react-query");
  const queryClient = new QC({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Infinity,
        queryFn: async ({ queryKey }) => state.fixtures[String(queryKey[0])] ?? [],
      },
    },
  });
  return {
    ...actual,
    queryClient,
    apiRequest: vi.fn(async (method: string, url: string) => {
      state.apiCalls.push(`${method} ${url}`);
      return {};
    }),
  };
});
vi.mock("../../client/src/components/ActiveCompanyProvider", () => ({
  useActiveCompany: () => ({ setActiveClientCompany: state.setActive }),
}));

const row = (over: Partial<EInvoiceAppointmentRow>): EInvoiceAppointmentRow => ({
  companyId: "c1",
  name: "Al Noor Trading",
  hasVatTrn: true,
  identityMissingCount: 0,
  partner: null,
  partnerName: null,
  state: "partner_not_chosen",
  invoices12m: 0,
  bills12m: 0,
  einvoiceDocsThisYear: null,
  ...over,
});

const ROWS: EInvoiceAppointmentRow[] = [
  row({ companyId: "c1", name: "Al Noor Trading", state: "appoint_partner", invoices12m: 4 }),
  row({
    companyId: "c2",
    name: "Bluewave Marine",
    state: "identity_missing",
    identityMissingCount: 2,
    hasVatTrn: false,
  }),
  row({
    companyId: "c3",
    name: "Cedar Foods",
    state: "awaiting_approval",
    partner: "acube",
    partnerName: "A-Cube",
  }),
  row({
    companyId: "c4",
    name: "=Delta Logistics",
    state: "connected",
    partner: "acube",
    partnerName: "A-Cube",
    einvoiceDocsThisYear: 12,
  }),
];

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

beforeAll(async () => {
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(async () => {
  window.localStorage.clear();
  state.fixtures = {
    "/api/firm/einvoicing/appointments": {
      deadline: "2027-03-31",
      generatedAt: "2026-12-08T00:00:00.000Z",
      rows: ROWS,
    },
  };
  state.apiCalls = [];
  state.setActive.mockClear();
  ({ queryClient: qc } = (await import("../../client/src/lib/queryClient")) as unknown as {
    queryClient: QueryClient;
  });
  qc.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const { useI18n } = await import("../../client/src/lib/i18n");
  act(() => useI18n.getState().setLocale("en"));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function settle() {
  for (let i = 0; i < 6; i++)
    await act(async () => void (await new Promise((r) => setTimeout(r, 15))));
}

async function render() {
  const { default: Page } = await import("../../client/src/pages/firm/EInvoicingAppointments");
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Page)));
  });
  await settle();
}

const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const names = () =>
  [...container.querySelectorAll('[data-testid^="einv-row-"]')].map(
    (tr) => tr.querySelector("td .font-medium")?.textContent
  );

describe("e-invoicing appointment helpers", () => {
  it("counts days to 31 Mar 2027", () => {
    expect(daysToAppointmentDeadline(new Date("2027-03-30T10:00:00Z"))).toBe(1);
    expect(daysToAppointmentDeadline(new Date("2027-03-31T23:00:00Z"))).toBe(0);
    expect(daysToAppointmentDeadline(new Date("2027-04-02T00:00:00Z"))).toBe(-2);
  });
  it("filters by state and name and sorts by state", () => {
    expect(stateCounts(ROWS)).toMatchObject({
      appoint_partner: 1,
      identity_missing: 1,
      awaiting_approval: 1,
      connected: 1,
      partner_not_chosen: 0,
    });
    expect(
      filterAppointmentRows(ROWS, { state: "all", search: "" }).map((r) => r.companyId)
    ).toEqual(["c2", "c1", "c3", "c4"]);
    expect(
      filterAppointmentRows(ROWS, { state: "all", search: "" }, "desc").map((r) => r.companyId)
    ).toEqual(["c4", "c3", "c1", "c2"]);
    expect(filterAppointmentRows(ROWS, { state: "connected", search: "" })).toHaveLength(1);
    expect(filterAppointmentRows(ROWS, { state: "all", search: " blue" })[0].companyId).toBe("c2");
  });
});

describe("e-invoicing appointments page", () => {
  it("shows the state summary, the days-left counter and every client", async () => {
    await render();
    expect(q("einv-summary-appoint_partner")?.textContent).toContain("1");
    expect(q("einv-summary-connected")?.textContent).toContain("1");
    expect(q("einv-days-left")?.textContent).toMatch(/days left to appoint|deadline/i);
    expect(names()).toEqual([
      "Bluewave Marine",
      "Al Noor Trading",
      "Cedar Foods",
      "=Delta Logistics",
    ]);
    // Labels are the firm console's; the identity gap shows its count, and the TRN is never shown.
    expect(q("einv-row-c2")?.textContent).toContain("2 details missing");
    expect(q("einv-row-c4")?.textContent).toContain("Connected");
    expect(q("einv-row-c3")?.textContent).toContain("Awaiting approval");
    expect(container.textContent).not.toMatch(/\b1\d{14}\b/);
  });

  it("filters by state from the summary and by name search, and toggles the sort", async () => {
    await render();
    await act(async () => q("einv-summary-awaiting_approval")!.click());
    expect(names()).toEqual(["Cedar Foods"]);
    await act(async () => q("einv-summary-awaiting_approval")!.click());
    expect(names()).toHaveLength(4);

    const search = q("einv-search") as HTMLInputElement;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      set.call(search, "marine");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(names()).toEqual(["Bluewave Marine"]);

    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      set.call(search, "");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => q("einv-sort-stage")!.click());
    expect(names()[0]).toBe("=Delta Logistics");
  });

  it("opens the client's e-invoicing settings after switching to that client", async () => {
    await render();
    await act(async () => q("einv-open-c3")!.click());
    await settle();
    expect(state.apiCalls).toContain("POST /api/firm/clients/c3/switch");
    expect(state.setActive).toHaveBeenCalledWith("c3");
    expect(window.location.pathname).toBe("/settings/einvoicing");
  });

  it("exports the visible rows as CSV with booleans and no TRN or TIN", async () => {
    let captured: Blob | null = null;
    (URL as unknown as { createObjectURL: (b: Blob) => string }).createObjectURL = (b: Blob) => {
      captured = b;
      return "blob:x";
    };
    (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = () => undefined;
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);
    await render();
    await act(async () => q("einv-summary-connected")!.click());
    await act(async () => q("einv-export-csv")!.click());
    expect(click).toHaveBeenCalled();
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(captured!);
    });
    const lines = text.replace(/^\uFEFF/, "").split("\r\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("VAT TRN on file");
    // The formula-looking name is neutralised, and the TRN column is Yes/No.
    expect(lines[1]).toContain("'=Delta Logistics,Yes,Yes");
    expect(text).not.toMatch(/\d{10}/);
    click.mockRestore();
  });
});

describe("appointments CSV", () => {
  it("never carries a TRN or TIN value and quotes awkward names", () => {
    const csv = appointmentsCsv(
      [
        row({
          name: 'Smith, "Sons"',
          state: "awaiting_approval",
          partnerName: "A-Cube",
          partner: "acube",
        }),
      ],
      {
        headers: ["Client", "TRN"],
        state: {
          identity_missing: "i",
          partner_not_chosen: "n",
          appoint_partner: "a",
          awaiting_approval: "L",
          approver_done: "d",
          self_confirmed: "c",
          connected: "v",
        },
        yes: "Y",
        no: "N",
      }
    );
    expect(csv.split("\r\n")[1]).toBe('"Smith, ""Sons""",Y,Y,0,A-Cube,L,0,0,');
  });
});
