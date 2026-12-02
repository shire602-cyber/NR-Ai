// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { ShortcutsHelp } from "@/components/ShortcutsHelp";
import { loadLocale, useI18n } from "@/lib/i18n";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

beforeAll(async () => {
  await Promise.all([loadLocale("ar"), loadLocale("en")]);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

function mount(node: ReturnType<typeof createElement>, locale: "en" | "ar") {
  useI18n.getState().setLocale(locale);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(node));
}

function closeButton(): HTMLButtonElement {
  const el = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
    b.className.includes("end-3")
  );
  if (!el) throw new Error("Expected close button");
  return el;
}

const dialog = () =>
  createElement(
    Dialog,
    { open: true },
    createElement(
      DialogContent,
      null,
      createElement(DialogTitle, null, "t"),
      createElement(DialogDescription, null, "d")
    )
  );
const sheet = () =>
  createElement(
    Sheet,
    { open: true },
    createElement(
      SheetContent,
      null,
      createElement(SheetTitle, null, "t"),
      createElement(SheetDescription, null, "d")
    )
  );

describe.each([
  ["en", "Close"],
  ["ar", "إغلاق"],
] as const)("close targets (%s)", (locale, label) => {
  it.each([
    ["Dialog", dialog],
    ["Sheet", sheet],
  ])("%s close is 44px on phones and coarse pointers", (_n, make) => {
    mount(make(), locale);
    const btn = closeButton();
    expect(btn.className).toContain("h-11");
    expect(btn.className).toContain("w-11");
    expect(btn.className).toContain("sm:h-8");
    expect(btn.className).toContain("sm:w-8");
    expect(btn.className).toContain("[@media(pointer:coarse)]:h-11");
    expect(btn.className).toContain("[@media(pointer:coarse)]:w-11");
    expect(btn.textContent?.trim()).toBe(label);
  });
});

describe("ShortcutsHelp chord separator", () => {
  it("is Arabic in ar", () => {
    mount(createElement(ShortcutsHelp, { open: true, onOpenChange: () => {} }), "ar");
    const text = document.body.textContent ?? "";
    expect(text).toContain("ثم");
    expect(text).not.toContain(" then ");
  });
  it("is English in en", () => {
    mount(createElement(ShortcutsHelp, { open: true, onOpenChange: () => {} }), "en");
    expect(document.body.textContent).toContain(" then ");
  });
});
