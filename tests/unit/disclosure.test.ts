// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Disclosure, type DisclosureProps } from "../../client/src/components/ui/disclosure";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
});

async function renderDisclosure(props: DisclosureProps = {}) {
  const { children = createElement("p", null, "Section body"), ...rest } = props;
  await act(async () => {
    root.render(createElement(Disclosure, { title: "More details", ...rest }, children));
  });
  const button = container.querySelector<HTMLButtonElement>("button");
  if (!button) throw new Error("Disclosure toggle button not found");
  const controlsId = button.getAttribute("aria-controls");
  const region = controlsId ? document.getElementById(controlsId) : null;
  return { button, controlsId, region };
}

describe("Disclosure", () => {
  it("is collapsed by default and wires aria-expanded and aria-controls to its region", async () => {
    const { button, controlsId, region } = await renderDisclosure();

    expect(button.type).toBe("button");
    expect(button.textContent).toContain("More details");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(controlsId).toBeTruthy();
    expect(region).not.toBeNull();
    expect(region?.getAttribute("role")).toBe("region");
    expect(region?.getAttribute("aria-labelledby")).toBe(button.id);
    expect(region?.hidden).toBe(true);
    expect(region?.textContent).toContain("Section body");
  });

  it("toggles open and closed on click and updates aria-expanded", async () => {
    const onOpenChange = vi.fn();
    const { button, region } = await renderDisclosure({ onOpenChange });

    await act(async () => {
      button.click();
    });
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(region?.hidden).toBe(false);
    expect(onOpenChange).toHaveBeenLastCalledWith(true);

    await act(async () => {
      button.click();
    });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(region?.hidden).toBe(true);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it("toggles with Enter and Space keyboard events and ignores unrelated keys", async () => {
    const { button, region } = await renderDisclosure();

    const enterEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      button.dispatchEvent(enterEvent);
    });
    expect(enterEvent.defaultPrevented).toBe(true);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(region?.hidden).toBe(false);

    const repeatEnterEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      button.dispatchEvent(repeatEnterEvent);
    });
    expect(button.getAttribute("aria-expanded")).toBe("true");

    const otherKeyEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      button.dispatchEvent(otherKeyEvent);
    });
    expect(otherKeyEvent.defaultPrevented).toBe(false);
    expect(button.getAttribute("aria-expanded")).toBe("true");

    const spaceEvent = new KeyboardEvent("keydown", {
      key: " ",
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      button.dispatchEvent(spaceEvent);
    });
    expect(spaceEvent.defaultPrevented).toBe(true);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(region?.hidden).toBe(true);
  });

  it("respects defaultOpen and still allows collapsing", async () => {
    const { button, region } = await renderDisclosure({ defaultOpen: true });

    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(region?.hidden).toBe(false);

    await act(async () => {
      button.click();
    });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(region?.hidden).toBe(true);
  });

  it("keeps the region open when forceOpen is true despite clicks, keyboard input, or stored closed state", async () => {
    const storageKey = "t796.disclosure.forceOpen";
    localStorage.setItem(storageKey, "false");
    const onOpenChange = vi.fn();

    const { button, region } = await renderDisclosure({
      forceOpen: true,
      storageKey,
      onOpenChange,
    });

    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(region?.hidden).toBe(false);

    await act(async () => {
      button.click();
      button.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
      );
      button.dispatchEvent(
        new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })
      );
    });

    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(region?.hidden).toBe(false);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(localStorage.getItem(storageKey)).toBe("false");
  });

  it("opens an already-mounted collapsed disclosure when forceOpen switches to true", async () => {
    const { button, region } = await renderDisclosure({ forceOpen: false });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(region?.hidden).toBe(true);

    await renderDisclosure({ forceOpen: true });
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(region?.hidden).toBe(false);
  });

  it("persists open/closed state in localStorage when storageKey is set", async () => {
    const storageKey = "t796.disclosure.persist";
    const first = await renderDisclosure({ storageKey });
    expect(first.button.getAttribute("aria-expanded")).toBe("false");

    await act(async () => {
      first.button.click();
    });
    expect(localStorage.getItem(storageKey)).toBe("true");
    expect(first.button.getAttribute("aria-expanded")).toBe("true");

    // Unmount and remount to confirm persisted open state is restored.
    act(() => root.unmount());
    root = createRoot(container);

    const second = await renderDisclosure({ storageKey, defaultOpen: false });
    expect(second.button.getAttribute("aria-expanded")).toBe("true");
    expect(second.region?.hidden).toBe(false);

    await act(async () => {
      second.button.click();
    });
    expect(localStorage.getItem(storageKey)).toBe("false");
    expect(second.button.getAttribute("aria-expanded")).toBe("false");

    // Unmount and remount with defaultOpen=true; stored closed state wins.
    act(() => root.unmount());
    root = createRoot(container);

    const third = await renderDisclosure({ storageKey, defaultOpen: true });
    expect(third.button.getAttribute("aria-expanded")).toBe("false");
    expect(third.region?.hidden).toBe(true);
  });

  it("merges custom className onto the root container", async () => {
    await renderDisclosure({ className: "custom-disclosure-class" });
    const wrapper = container.firstElementChild;
    expect(wrapper?.className).toContain("custom-disclosure-class");
    expect(wrapper?.className).toContain("rounded-lg");
  });

  it("latchOpen opens when the value appears and stays open when it is cleared", async () => {
    const render = (latchOpen: boolean) =>
      act(async () => {
        root.render(
          createElement(Disclosure, { title: "Notes", latchOpen }, createElement("p", null, "body"))
        );
      });
    await render(false);
    const button = container.querySelector<HTMLButtonElement>("button")!;
    expect(button.getAttribute("aria-expanded")).toBe("false");
    await render(true);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    await render(false);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    // The user can still close it.
    await act(async () => {
      button.click();
    });
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });
});
