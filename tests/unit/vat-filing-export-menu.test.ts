// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { toastMock } = vi.hoisted(() => ({
  toastMock: vi.fn(),
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastMock }),
  toast: toastMock,
}));

vi.mock("@/lib/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/i18n")>();
  const labels: Record<string, string> = {
    "compliance.vatExportMenu": "Export",
    "compliance.vatFilingDownloadPdf": "Download PDF",
    "compliance.vatFilingDownloadExcel": "Download Excel workbook",
  };
  const t = new Proxy(labels, {
    get(target, prop) {
      return typeof prop === "string" ? (target[prop] ?? prop) : undefined;
    },
  });
  return {
    ...actual,
    useTranslation: () => ({ locale: "en" as const, t }),
  };
});

vi.mock("@/lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth")>();
  return {
    ...actual,
    getAuthHeaders: () => ({}),
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

let container: HTMLDivElement;
let root: Root;
const originalCreateObjectUrl = URL.createObjectURL;
const originalRevokeObjectUrl = URL.revokeObjectURL;

beforeEach(() => {
  toastMock.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  Object.defineProperty(URL, "createObjectURL", {
    value: originalCreateObjectUrl,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    value: originalRevokeObjectUrl,
    configurable: true,
    writable: true,
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("VatExportMenu", () => {
  it("opens on Enter, lists PDF, Excel and EmaraTax CSV items, and downloads CSV on select", async () => {
    const { VatExportMenu } = await import("@/components/vat/VatFilingActions");
    const onPdf = vi.fn();
    const onXlsx = vi.fn();
    const returnId = "12345678-abcd-4000-8000-000000000001";

    const fetchMock = vi.fn(async () => ({
      ok: true,
      blob: async () => new Blob(["box,amount\n"], { type: "text/csv" }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(URL, "createObjectURL", {
      value: vi.fn(() => "blob:vat201-csv"),
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: vi.fn(),
      configurable: true,
      writable: true,
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    act(() =>
      root.render(
        createElement(VatExportMenu, {
          companyId: "company-1",
          vatReturn: { id: returnId },
          size: "sm",
          onPdf,
          onXlsx,
          triggerTestId: `button-export-menu-${returnId}`,
          pdfTestId: `button-export-pdf-${returnId}`,
          xlsxTestId: `button-export-vat201-excel-${returnId}`,
        })
      )
    );

    const trigger = container.querySelector<HTMLButtonElement>(
      `[data-testid="button-export-menu-${returnId}"]`
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent).toContain("Export");

    await act(async () => {
      trigger!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
      );
    });

    const pdfItem = document.querySelector<HTMLElement>(
      `[data-testid="button-export-pdf-${returnId}"]`
    );
    const xlsxItem = document.querySelector<HTMLElement>(
      `[data-testid="button-export-vat201-excel-${returnId}"]`
    );
    const csvItem = document.querySelector<HTMLElement>(
      `[data-testid="button-export-csv-${returnId}"]`
    );

    expect(pdfItem?.textContent).toContain("Download PDF");
    expect(xlsxItem?.textContent).toContain("Download Excel workbook");
    expect(csvItem?.textContent).toContain("EmaraTax portal CSV");

    await act(async () => {
      csvItem!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      `/api/vat-returns/${returnId}/export?format=csv`,
      expect.objectContaining({ credentials: "include" })
    );
  });
});

// Source check: VATFiling.tsx is too heavy to render in a unit test; this pins that
// the desktop and mobile row actions use the Notes label (not Edit) and that the
// compliance catalogs provide English and Arabic copy for Notes and Export.
describe("VATFiling row Notes label", () => {
  const src = readFileSync("client/src/pages/VATFiling.tsx", "utf8");
  const en: Record<string, string> = JSON.parse(
    readFileSync("client/src/locales/en/compliance.json", "utf8")
  );
  const ar: Record<string, string> = JSON.parse(
    readFileSync("client/src/locales/ar/compliance.json", "utf8")
  );

  it("uses compliance.vatNotesAction on desktop and mobile row buttons", () => {
    expect(src).toMatch(
      /data-testid=\{`mobile-button-edit-vat-\$\{vatReturn\.id\}`\}(?:(?!<\/Button>)[\s\S])*?t\["compliance\.vatNotesAction"\]/
    );
    expect(src).toMatch(
      /data-testid=\{`button-edit-\$\{vatReturn\.id\}`\}(?:(?!<\/Button>)[\s\S])*?t\["compliance\.vatNotesAction"\]/
    );
    expect(src).not.toContain('t["compliance.vatEdit"]');
  });

  it("defines Notes and Export menu copy in both catalogs and removes vatEdit", () => {
    expect(en["compliance.vatNotesAction"]).toBe("Notes");
    expect(ar["compliance.vatNotesAction"]).toBe("ملاحظات");
    expect(en["compliance.vatExportMenu"]).toBe("Export");
    expect(ar["compliance.vatExportMenu"]).toBe("تصدير");
    expect(en["compliance.vatEdit"]).toBeUndefined();
    expect(ar["compliance.vatEdit"]).toBeUndefined();
  });
});
