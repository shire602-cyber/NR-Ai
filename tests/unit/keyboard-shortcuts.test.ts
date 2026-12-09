// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { eventCombo, useKeyboardShortcuts } from "../../client/src/hooks/useKeyboardShortcuts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function key(init: KeyboardEventInit): KeyboardEvent {
  return new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
}

describe("eventCombo", () => {
  it("names a shifted symbol by the character it produced", () => {
    expect(eventCombo(key({ key: "?", shiftKey: true }))).toBe("?");
    expect(eventCombo(key({ key: "?", shiftKey: true, ctrlKey: true }))).toBe("mod+?");
  });
  it("keeps shift for letters and named keys", () => {
    expect(eventCombo(key({ key: "K", shiftKey: true }))).toBe("shift+k");
    expect(eventCombo(key({ key: "Enter", shiftKey: true }))).toBe("shift+enter");
    expect(eventCombo(key({ key: "k", metaKey: true }))).toBe("mod+k");
  });
});

describe("useKeyboardShortcuts", () => {
  it("fires a '?' binding when Shift+/ produces '?'", () => {
    const handler = vi.fn();
    function Probe() {
      useKeyboardShortcuts([{ combo: "?", handler }]);
      return null;
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => root.render(createElement(Probe)));
    window.dispatchEvent(key({ key: "?", shiftKey: true }));
    expect(handler).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
    container.remove();
  });
});
