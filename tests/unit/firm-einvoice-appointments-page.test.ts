// @vitest-environment jsdom
/**
 * The firm e-invoicing appointment tracker page: stage summary, deadline counter, stage filter,
 * name search, sort by stage, the per-row settings control and a CSV export of the visible rows
 * that carries booleans only (no TRN or TIN). Renders the real page in jsdom. The stage rule and
 * the CSV builder are also checked as pure functions.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appointmentsCsv,
  daysToAppointmentDeadline,
  deriveAppointmentStage,
  filterAppointmentRows,
  stageCounts,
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
  identityComplete: true,
  identityMissing: [],
  partner: null,
  partnerName: null,
  linkState: "none",
  linkExpiresAt: null,
  clientConfirmedAt: null,
  partnerStatus: null,
  partnerVerifiedAt: null,
  stage: "not_started",
  invoices12m: 0,
  bills12m: 0,
  einvoiceDocsThisYear: null,
  ...over,
});

const ROWS: EInvoiceAppointmentRow[] = [
  row({ companyId: "c1", name: "Al Noor Trading", stage: "not_started", invoices12m: 4 }),
  row({
    companyId: "c2",
    name: "Bluewave Marine",
    stage: "identity_missing",
    identityComplete: false,
    identityMissing: ["tin", "emirate"],
    hasVatTrn: false,
  }),
  row({
    companyId: "c3",
    name: "Cedar Foods",
    stage: "link_sent",
    partner: "acube",
    partnerName: "A-Cube",
    linkState: "active",
    linkExpiresAt: "2027-01-10T00:00:00.000Z",
  }),
  row({
    companyId: "c4",
    name: "=Delta Logistics",
    stage: "verified",
    partner: "acube",
    partnerName: "A-Cube",
    clientConfirmedAt: "2026-12-01T00:00:00.000Z",
    partnerStatus: "active",
    partnerVerifiedAt: "2026-12-02T00:00:00.000Z",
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

describe("e-invoicing appointment stage rule", () => {
  const base = {
    partnerVerified: false,
    clientConfirmed: false,
    linkState: "none" as const,
    partnerOnboarding: false,
    identityComplete: true,
  };
  it("takes the furthest milestone reached", () => {
    expect(deriveAppointmentStage(base)).toBe("not_started");
    expect(deriveAppointmentStage({ ...base, identityComplete: false })).toBe("identity_missing");
    expect(deriveAppointmentStage({ ...base, linkState: "active" })).toBe("link_sent");
    expect(deriveAppointmentStage({ ...base, linkState: "expired" })).toBe("link_sent");
    expect(deriveAppointmentStage({ ...base, partnerOnboarding: true })).toBe("link_sent");
    expect(deriveAppointmentStage({ ...base, linkState: "done" })).toBe("client_confirmed");
    expect(deriveAppointmentStage({ ...base, clientConfirmed: true })).toBe("client_confirmed");
    // A later milestone wins over an incomplete identity, and verification wins over everything.
    expect(deriveAppointmentStage({ ...base, identityComplete: false, linkState: "active" })).toBe(
      "link_sent"
    );
    expect(deriveAppointmentStage({ ...base, partnerVerified: true, clientConfirmed: true })).toBe(
      "verified"
    );
  });
  it("counts days to 31 Mar 2027", () => {
    expect(daysToAppointmentDeadline(new Date("2027-03-30T10:00:00Z"))).toBe(1);
    expect(daysToAppointmentDeadline(new Date("2027-03-31T23:00:00Z"))).toBe(0);
    expect(daysToAppointmentDeadline(new Date("2027-04-02T00:00:00Z"))).toBe(-2);
  });
  it("filters by stage and name and sorts by stage", () => {
    expect(stageCounts(ROWS)).toMatchObject({ not_started: 1, verified: 1, link_sent: 1 });
    expect(
      filterAppointmentRows(ROWS, { stage: "all", search: "" }).map((r) => r.companyId)
    ).toEqual(["c1", "c2", "c3", "c4"]);
    expect(
      filterAppointmentRows(ROWS, { stage: "all", search: "" }, "desc").map((r) => r.companyId)
    ).toEqual(["c4", "c3", "c2", "c1"]);
    expect(filterAppointmentRows(ROWS, { stage: "verified", search: "" })).toHaveLength(1);
    expect(filterAppointmentRows(ROWS, { stage: "all", search: " blue" })[0].companyId).toBe("c2");
  });
});

describe("e-invoicing appointments page", () => {
  it("shows the stage summary, the days-left counter and every client", async () => {
    await render();
    expect(q("einv-summary-not_started")?.textContent).toContain("1");
    expect(q("einv-summary-verified")?.textContent).toContain("1");
    expect(q("einv-days-left")?.textContent).toMatch(/days left to appoint|deadline/i);
    expect(names()).toEqual([
      "Al Noor Trading",
      "Bluewave Marine",
      "Cedar Foods",
      "=Delta Logistics",
    ]);
    // Identity gaps are named; the TRN itself is never on the page.
    expect(container.textContent).toContain("Missing: TIN, emirate");
    expect(container.textContent).not.toMatch(/\b1\d{14}\b/);
  });

  it("filters by stage from the summary and by name search, and toggles stage sort", async () => {
    await render();
    await act(async () => q("einv-summary-link_sent")!.click());
    expect(names()).toEqual(["Cedar Foods"]);
    await act(async () => q("einv-summary-link_sent")!.click());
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
    await act(async () => q("einv-summary-verified")!.click());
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
      [row({ name: 'Smith, "Sons"', stage: "link_sent", partnerName: "A-Cube", partner: "acube" })],
      {
        headers: ["Client", "TRN"],
        stage: {
          not_started: "n",
          identity_missing: "i",
          link_sent: "L",
          client_confirmed: "c",
          verified: "v",
        },
        yes: "Y",
        no: "N",
      }
    );
    expect(csv.split("\r\n")[1]).toBe('"Smith, ""Sons""",Y,Y,,A-Cube,L,none,,,,0,0,');
  });
});
