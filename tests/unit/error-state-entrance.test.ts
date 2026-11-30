// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { ErrorState } from "../../client/src/components/ui/error-state";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * T-102: the invoice list's failing-API state failed axe color-contrast (4.35, desktop) because the
 * ErrorState is a direct child of a `.stagger-in` page and was scanned while its rise-in fade was
 * still running. The fix is a stylesheet rule that skips the entrance for `[role="alert"]`.
 */
describe("ErrorState entrance animation (T-102)", () => {
  it("renders as role=alert, the hook the stylesheet rule keys on", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() =>
      root.render(createElement(ErrorState, { title: "t", description: "d", testId: "e" }))
    );
    expect(container.querySelector("[data-testid=e]")?.getAttribute("role")).toBe("alert");
    act(() => root.unmount());
    container.remove();
  });

  it("the stylesheet exempts alerts from the stagger-in rise", () => {
    // Source inspection: jsdom does not load index.css or run CSS animations, and a computed
    // contrast check is not reliable there, so the only thing a unit test can pin is the rule.
    const css = readFileSync(path.resolve(__dirname, "../../client/src/index.css"), "utf8");
    const rule = css.match(/\.stagger-in > \[role="alert"\]\s*\{([^}]*)\}/);
    expect(rule).not.toBeNull();
    expect(rule![1]).toMatch(/animation:\s*none/);
    // The rule must come after the base entrance so it wins at equal specificity.
    expect(css.indexOf('.stagger-in > [role="alert"]')).toBeGreaterThan(
      css.indexOf(".stagger-in > * {")
    );
  });
});
