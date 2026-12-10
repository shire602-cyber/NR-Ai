// @vitest-environment jsdom
import { act, createElement, createRef, type ChangeEvent, type ComponentPropsWithRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Input } from "../../client/src/components/ui/input";
import { arabicDigitsToAscii } from "../../client/src/lib/numeric-input";
import { flush, setValue } from "./helpers/form-harness";

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let originalExecCommand: Document["execCommand"] | undefined;

async function mountInput(props: ComponentPropsWithRef<typeof Input>) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(Input, props));
  });
  await flush();
  return container.querySelector("input") as HTMLInputElement;
}

function stubExecCommand(input: HTMLInputElement) {
  // jsdom has no execCommand and sanitizes intermediate number states like "100." to "",
  // so track the edit buffer the way a browser's number-input shadow editor does.
  let buffer = input.value;
  const execCommand = vi.fn((command: string, _showUI?: boolean, value?: string) => {
    if (command !== "insertText" || typeof value !== "string") return false;
    buffer += value;
    setValue(input, buffer);
    return true;
  });
  Object.defineProperty(document, "execCommand", {
    value: execCommand,
    configurable: true,
    writable: true,
  });
  return execCommand;
}

beforeEach(() => {
  originalExecCommand = document.execCommand;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
  }
  container?.remove();
  container = null;
  root = null;
  document.body.innerHTML = "";
  if (originalExecCommand) {
    Object.defineProperty(document, "execCommand", {
      value: originalExecCommand,
      configurable: true,
      writable: true,
    });
  } else {
    Reflect.deleteProperty(document, "execCommand");
  }
  vi.unstubAllGlobals();
});

describe("arabicDigitsToAscii", () => {
  it("converts Arabic-Indic and Persian digits to ASCII", () => {
    expect(arabicDigitsToAscii("١٠٠")).toBe("100");
    expect(arabicDigitsToAscii("۱۲۳")).toBe("123");
  });

  it("maps Arabic decimal separator to a dot and drops Arabic thousands separator", () => {
    expect(arabicDigitsToAscii("١٠٠٫٥٠")).toBe("100.50");
    expect(arabicDigitsToAscii("١٬٠٠٠")).toBe("1000");
    expect(arabicDigitsToAscii("٫")).toBe(".");
    expect(arabicDigitsToAscii("٬")).toBe("");
  });

  it("returns null when input contains no Arabic or Persian numeric characters", () => {
    expect(arabicDigitsToAscii("100")).toBeNull();
    expect(arabicDigitsToAscii("100.50")).toBeNull();
    expect(arabicDigitsToAscii("")).toBeNull();
  });

  it("returns null for unsupported characters or multiple decimal separators", () => {
    expect(arabicDigitsToAscii("١٠٠،٥٠")).toBeNull();
    expect(arabicDigitsToAscii("١٫٢٫٣")).toBeNull();
    expect(arabicDigitsToAscii("abc١")).toBeNull();
    expect(arabicDigitsToAscii("-١٠٠")).toBeNull();
    expect(arabicDigitsToAscii("١٠٠ ")).toBeNull();
  });
});

describe("Input Arabic and Persian digit handling", () => {
  it("converts typed Arabic-Indic digits and decimal separator on number inputs", async () => {
    const values: string[] = [];
    const onChange = vi.fn((e: ChangeEvent<HTMLInputElement>) => {
      values.push(e.target.value);
    });
    const input = await mountInput({ type: "number", onChange });
    const execCommand = stubExecCommand(input);

    for (const data of ["١", "٠", "٠", "٫", "٥", "٠"]) {
      const event = new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data,
      });
      await act(async () => {
        input.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
    }

    expect(execCommand).toHaveBeenCalledTimes(6);
    expect(values[values.length - 1]).toBe("100.50");
    expect(input.value).toBe("100.50");
  });

  it("does not intercept ordinary ASCII digits on number inputs", async () => {
    const input = await mountInput({ type: "number" });
    const execCommand = stubExecCommand(input);

    const event = new InputEvent("beforeinput", {
      bubbles: true,
      cancelable: true,
      inputType: "insertText",
      data: "5",
    });
    await act(async () => {
      input.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(false);
    expect(execCommand).not.toHaveBeenCalled();
  });

  it("prevents lone Arabic thousands separator without inserting text", async () => {
    const input = await mountInput({ type: "number" });
    const execCommand = stubExecCommand(input);

    const event = new InputEvent("beforeinput", {
      bubbles: true,
      cancelable: true,
      inputType: "insertText",
      data: "٬",
    });
    await act(async () => {
      input.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(execCommand).not.toHaveBeenCalled();
  });

  it("converts pasted Arabic-Indic digits on number inputs", async () => {
    const values: string[] = [];
    const onChange = vi.fn((e: ChangeEvent<HTMLInputElement>) => {
      values.push(e.target.value);
    });
    const input = await mountInput({ type: "number", onChange });
    const execCommand = stubExecCommand(input);

    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: { getData: (format: string) => (format === "text/plain" ? "١٢٣" : "") },
    });
    await act(async () => {
      input.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(execCommand).toHaveBeenCalledWith("insertText", false, "123");
    expect(input.value).toBe("123");
    expect(values[values.length - 1]).toBe("123");
  });

  it("does not intercept Arabic digits on text inputs", async () => {
    const input = await mountInput({ type: "text" });
    const execCommand = stubExecCommand(input);

    const event = new InputEvent("beforeinput", {
      bubbles: true,
      cancelable: true,
      inputType: "insertText",
      data: "١",
    });
    await act(async () => {
      input.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(false);
    expect(execCommand).not.toHaveBeenCalled();
  });

  it("forwards object refs to the underlying input element", async () => {
    const ref = createRef<HTMLInputElement>();
    const input = await mountInput({ type: "number", ref });

    expect(ref.current).toBe(input);
  });

  it("forwards callback refs to the underlying input element", async () => {
    const callbackRef = vi.fn();
    const input = await mountInput({ type: "number", ref: callbackRef });

    expect(callbackRef).toHaveBeenCalledWith(input);
  });
});
