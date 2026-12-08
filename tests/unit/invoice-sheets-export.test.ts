import { describe, expect, it, vi } from "vitest";
import { exportAllInvoicesToSheets } from "../../client/src/lib/invoice-sheets-export";

type Row = { id: string; date: string };

const pages: Record<string, { items: Row[]; nextCursor: string | null }> = {
  first: {
    items: [
      { id: "a", date: "2026-01-05" },
      { id: "b", date: "2026-01-06" },
    ],
    nextCursor: "p2",
  },
  p2: { items: [{ id: "c", date: "2026-02-01" }], nextCursor: "p3" },
  p3: { items: [{ id: "d", date: "2026-03-01" }], nextCursor: null },
};

describe("T-690 invoices Google Sheets export", () => {
  it("sends rows from every page, not only the loaded ones", async () => {
    const fetchPage = vi.fn(async (cursor: string | null) => pages[cursor ?? "first"]);
    const exportToSheets = vi.fn(async (_d: { rows: Row[] }[], _t: string, _c: string) => ({
      success: true,
    }));
    const out = await exportAllInvoicesToSheets({
      fetchPage,
      range: {},
      title: "Invoices",
      companyId: "co1",
      prepare: (rows) => ({ rows }),
      exportToSheets,
    });
    expect(fetchPage).toHaveBeenCalledTimes(3);
    expect(out?.count).toBe(4);
    const [data, title, companyId] = exportToSheets.mock.calls[0];
    expect(data[0].rows.map((r) => r.id)).toEqual(["a", "b", "c", "d"]);
    expect([title, companyId]).toEqual(["Invoices", "co1"]);
  });

  it("applies the date range across pages and skips the export when nothing matches", async () => {
    const fetchPage = async (cursor: string | null) => pages[cursor ?? "first"];
    const exportToSheets = vi.fn(async () => ({ success: true }));
    const base = {
      fetchPage,
      title: "t",
      companyId: "c",
      prepare: (r: Row[]) => r,
      exportToSheets,
    };
    const some = await exportAllInvoicesToSheets({
      ...base,
      range: { from: new Date(2026, 1, 1), to: new Date(2026, 2, 31) },
    });
    expect(some?.count).toBe(2);
    exportToSheets.mockClear();
    const none = await exportAllInvoicesToSheets({
      ...base,
      range: { from: new Date(2030, 0, 1) },
    });
    expect(none).toBeNull();
    expect(exportToSheets).not.toHaveBeenCalled();
  });
});
