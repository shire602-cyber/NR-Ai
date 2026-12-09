// @vitest-environment jsdom
/**
 * Debit note helper copy: visible descriptions stay one plain sentence in en and ar,
 * accounting posting details live in the "How this is recorded" popover triggers, and the list
 * page renders the trigger button with the right aria-label and data-testid.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "c-1", company: { id: "c-1" }, isLoading: false }),
}));
vi.mock("@/hooks/useCompanyPermission", () => ({
  useCompanyPermission: () => ({ can: () => true, gate: () => ({}) }),
}));

const repoRoot = process.cwd();
const readCatalog = (locale: "en" | "ar"): Record<string, string> =>
  JSON.parse(readFileSync(join(repoRoot, `client/src/locales/${locale}/purchases.json`), "utf8"));

const enCatalog = readCatalog("en");
const arCatalog = readCatalog("ar");

const NEW_KEYS = [
  "purchases.debitNote.howRecorded",
  "purchases.debitNote.recordedListDetail",
  "purchases.debitNote.recordedEditorDetail",
  "purchases.debitNote.recordedLinesDetail",
] as const;

const SINGLE_SENTENCE_KEYS = [
  "purchases.debitNote.listDesc",
  "purchases.debitNote.editorDesc",
  "purchases.debitNote.linesDesc",
] as const;

const NOTES = [
  {
    id: "n-open",
    debit_note_number: "DN-1",
    vendor_name: "Supplier LLC",
    bill_id: null,
    note_date: "2026-03-01",
    currency: "AED",
    total_amount: "105.00",
    amount_applied: "0",
    status: "open",
    reason: "x",
  },
];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/csrf-token")) return json({ csrfToken: "x" });
      if (method === "GET" && url.endsWith("/debit-notes")) return json(NOTES);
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
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mountList() {
  const { queryClient } = await import("../../client/src/lib/queryClient");
  const { default: DebitNotes } = await import("../../client/src/pages/DebitNotes");
  queryClient.clear();
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client: queryClient }, createElement(DebitNotes))
    );
  });
  await flush();
}

describe("debit note helper copy", () => {
  it("defines the four new popover keys with non-empty strings in both locales", () => {
    for (const [locale, catalog] of [
      ["en", enCatalog],
      ["ar", arCatalog],
    ] as const) {
      for (const key of NEW_KEYS) {
        expect(typeof catalog[key], `${locale}:${key}`).toBe("string");
        expect(catalog[key].trim().length, `${locale}:${key}`).toBeGreaterThan(0);
      }
    }
  });

  it("keeps each visible debit note helper to a single sentence in both locales", () => {
    for (const [locale, catalog] of [
      ["en", enCatalog],
      ["ar", arCatalog],
    ] as const) {
      for (const key of SINGLE_SENTENCE_KEYS) {
        expect(typeof catalog[key], `${locale}:${key}`).toBe("string");
        expect(catalog[key].trim(), `${locale}:${key}`).toMatch(/^[^.؟]+[.؟]$/);
      }
    }
  });

  it("renders the list page popover trigger with the English aria-label", async () => {
    await mountList();
    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="debit-note-recorded-list"]'
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.tagName).toBe("BUTTON");
    expect(trigger?.getAttribute("aria-label")).toBe("How this is recorded");
    await act(async () => {
      trigger?.click();
    });
    await flush();
    expect(document.body.textContent).toContain(
      enCatalog["purchases.debitNote.recordedListDetail"]
    );
  });

  it("renders the list page popover trigger with the Arabic aria-label", async () => {
    const { useI18n } = await import("../../client/src/lib/i18n");
    await act(async () => useI18n.getState().setLocale("ar"));
    await mountList();
    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="debit-note-recorded-list"]'
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.tagName).toBe("BUTTON");
    expect(trigger?.getAttribute("aria-label")).toBe(arCatalog["purchases.debitNote.howRecorded"]);
  });
});
