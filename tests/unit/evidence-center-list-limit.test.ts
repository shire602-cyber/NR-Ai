// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { ListLimitFooter } from "../../client/src/pages/evidence-center/ListLimitFooter";
import {
  EVIDENCE_LIST_LIMIT,
  limitList,
  useExpandedLists,
} from "../../client/src/pages/evidence-center/limitedList";
import en from "../../client/src/locales/en/documentsEvidence.json";
import ar from "../../client/src/locales/ar/documentsEvidence.json";

/**
 * T-682: the Evidence Center lists were cut with slice(0, 12/20) and no total. The page builds each
 * list from limitList + ListLimitFooter (same pieces rendered here with 30 items).
 */

function Demo({ count, limit }: { count: number; limit: number }) {
  const { isExpanded, toggle } = useExpandedLists();
  const items = Array.from({ length: count }, (_, i) => `row-${i + 1}`);
  const list = limitList(items, limit, isExpanded("demo"));
  return createElement(
    "div",
    null,
    createElement(
      "ul",
      null,
      list.rows.map((r) => createElement("li", { key: r, "data-row": "1" }, r))
    ),
    createElement(ListLimitFooter, { list, onToggle: () => toggle("demo"), testId: "demo-limit" })
  );
}

let host: HTMLDivElement;
let root: Root;
const rows = () => host.querySelectorAll("[data-row]").length;
const byId = (id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

async function mount(count: number, limit: number) {
  await act(async () => {
    root.render(createElement(Demo, { count, limit }));
  });
}

describe("evidence center list limits (T-682)", () => {
  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await loadLocale("en");
    useI18n.getState().setLocale("en");
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("shows 'Showing 12 of 30' for 30 items and expands to all of them", async () => {
    await mount(30, EVIDENCE_LIST_LIMIT.cards);
    expect(rows()).toBe(12);
    expect(byId("demo-limit-count")?.textContent).toBe("Showing 12 of 30");

    await act(async () => byId("demo-limit-toggle")!.click());
    expect(rows()).toBe(30);
    expect(byId("demo-limit-count")?.textContent).toBe("Showing 30 of 30");
    expect(byId("demo-limit-toggle")?.textContent).toBe("Show fewer");

    await act(async () => byId("demo-limit-toggle")!.click());
    expect(rows()).toBe(12);
  });

  it("uses the 20-row limit for the proof table", async () => {
    await mount(30, EVIDENCE_LIST_LIMIT.table);
    expect(rows()).toBe(20);
    expect(byId("demo-limit-count")?.textContent).toBe("Showing 20 of 30");
  });

  it("adds no footer when the list fits", async () => {
    await mount(12, EVIDENCE_LIST_LIMIT.cards);
    expect(rows()).toBe(12);
    expect(byId("demo-limit")).toBeNull();
  });

  it("limitList never reorders or drops rows when expanded", () => {
    const items = [1, 2, 3, 4, 5];
    expect(limitList(items, 2, false).rows).toEqual([1, 2]);
    expect(limitList(items, 2, true).rows).toEqual(items);
    expect(limitList(items, 2, false)).toMatchObject({ total: 5, shown: 2, truncated: true });
  });

  it("has Arabic for every new key", () => {
    for (const k of Object.keys(en).filter((k) => k.startsWith("evidenceCenter.list."))) {
      const v = (ar as Record<string, string>)[k];
      expect(v, k).toMatch(/[؀-ۿ]/);
    }
  });
});
