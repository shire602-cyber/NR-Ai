// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { FtaAuditFileDialog } from "../../client/src/pages/reports/StatementParts";

// Stand-in for the calendar popover: exposes the min/max the control passes to the picker.
vi.mock("../../client/src/components/ui/date-picker", () => ({
  DatePicker: (p: { value: string; min?: string; max?: string; "data-testid"?: string }) =>
    createElement("input", {
      "data-testid": p["data-testid"],
      value: p.value,
      "data-min": p.min,
      "data-max": p.max,
      readOnly: true,
    }),
}));

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await loadLocale("en");
  await loadLocale("ar");
  // Radix uses browser APIs that jsdom does not implement.
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.scrollIntoView ??= () => undefined;
}, 120_000);

async function mount(baseCurrency?: string) {
  const node = document.createElement("div");
  document.body.appendChild(node);
  const root = createRoot(node);
  useI18n.setState({ locale: "en" });
  await act(async () => {
    root.render(
      createElement(FtaAuditFileDialog, {
        companyId: "c1",
        from: "2024-01-01",
        to: "2024-12-31",
        baseCurrency,
      })
    );
  });
  return {
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      node.remove();
    },
  };
}

describe("FtaAuditFileDialog", () => {
  it("keeps the From/To pickers and the download out of the page until the button is pressed", async () => {
    const { unmount } = await mount();
    try {
      expect(document.querySelector("[data-testid=button-fta-audit-file-open]")).not.toBeNull();
      expect(document.querySelector("[data-testid=input-faf-from]")).toBeNull();
      expect(document.querySelector("[data-testid=input-faf-to]")).toBeNull();
      expect(document.querySelector("[data-testid=link-fta-audit-file]")).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("opens a dialog with the pickers and the not-transmitted line when the button is pressed", async () => {
    const { unmount } = await mount();
    try {
      const trigger = document.querySelector<HTMLButtonElement>(
        "[data-testid=button-fta-audit-file-open]"
      );
      expect(trigger).not.toBeNull();
      await act(async () => {
        trigger!.click();
      });
      const dialog = document.querySelector("[role=dialog]");
      expect(dialog).not.toBeNull();
      expect(dialog!.querySelector("[data-testid=input-faf-from]")).not.toBeNull();
      expect(dialog!.querySelector("[data-testid=input-faf-to]")).not.toBeNull();
      expect(dialog!.querySelector("a[data-testid=link-fta-audit-file]")).not.toBeNull();
      expect(dialog!.textContent).toContain(
        "Generated for upload/inspection — not transmitted to FTA"
      );
    } finally {
      await unmount();
    }
  });

  it("a non-AED base still opens the dialog and shows the AED explanation", async () => {
    const { unmount } = await mount("usd");
    try {
      const trigger = document.querySelector<HTMLButtonElement>(
        "[data-testid=button-fta-audit-file-open]"
      );
      expect(trigger).not.toBeNull();
      expect(trigger!.disabled).toBe(false);
      await act(async () => {
        trigger!.click();
      });
      const dialog = document.querySelector("[role=dialog]");
      expect(dialog).not.toBeNull();
      expect(dialog!.querySelector("[role=alert]")?.textContent).toContain("AED");
      expect(dialog!.querySelector("a[data-testid=link-fta-audit-file]")).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("the dialog title is the FTA audit file label", async () => {
    const { unmount } = await mount();
    try {
      const trigger = document.querySelector<HTMLButtonElement>(
        "[data-testid=button-fta-audit-file-open]"
      );
      expect(trigger).not.toBeNull();
      await act(async () => {
        trigger!.click();
      });
      const dialog = document.querySelector("[role=dialog]");
      expect(dialog).not.toBeNull();
      const titleId = dialog!.getAttribute("aria-labelledby");
      expect(titleId).toBeTruthy();
      const title = document.getElementById(titleId!);
      expect(title?.textContent).toBe("FTA audit file");
    } finally {
      await unmount();
    }
  });
});
