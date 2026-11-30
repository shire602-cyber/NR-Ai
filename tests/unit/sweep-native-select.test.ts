// @vitest-environment jsdom
// T-108: the sweep's native-input rule flags raw OS pickers (date/file/unstyled select) but not a
// select that the public design system styles and labels on purpose (opt-in `data-ds-select`).
// Behaviour test of the in-page snapshot function with layout stubbed (jsdom has no layout).
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error - plain .mjs module without type declarations
import { pageSnapshot } from "../e2e/lib/sweep-checks.mjs";

afterEach(() => {
  document.body.innerHTML = "";
});

function snapshotNative(html: string): string[] {
  document.body.innerHTML = `<main>${html}</main>`;
  // jsdom has no innerText.
  for (const el of [document.body, document.querySelector("main")!]) {
    Object.defineProperty(el, "innerText", { value: el.textContent ?? "", configurable: true });
  }
  for (const el of document.querySelectorAll("select, input")) {
    const box = { width: 200, height: 48, top: 0, left: 0, right: 200, bottom: 48 };
    (el as HTMLElement).getBoundingClientRect = () => box as DOMRect;
    (el as HTMLElement).getClientRects = () => [box] as unknown as DOMRectList;
  }
  return pageSnapshot().native;
}

describe("sweep native-input rule and the design-system select", () => {
  it("still flags an unmarked visible select and a date input", () => {
    const native = snapshotNative(
      '<select id="a"><option>x</option></select><input type="date" id="d" />'
    );
    expect(native).toEqual(["select[]#a", "input[date]#d"]);
  });

  it("accepts a labelled select marked data-ds-select", () => {
    const native = snapshotNative(
      '<label for="s">Plan</label><select id="s" data-ds-select><option>x</option></select>'
    );
    expect(native).toEqual([]);
  });

  it("does not accept a marked select that has no label", () => {
    const native = snapshotNative('<select id="s" data-ds-select><option>x</option></select>');
    expect(native).toEqual(["select[]#s"]);
  });
});
