// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { FreeTool } from "../../client/src/components/marketing/phase/Forms";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("calculates corporate tax from localized amounts without changing the threshold", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        createElement(FreeTool, {
          slug: "corporate-tax-estimator",
          locale: "ar",
          tr: (copy) => copy[1],
        })
      );
    });
    const input = container.querySelector("input")!;
    const output = container.querySelector("output")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const money = new Intl.NumberFormat("ar-AE", { style: "currency", currency: "AED" });
    const enter = async (value: string) => {
      await act(async () => {
        setValue.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(input.value).toBe(value);
      return output.querySelector("bdi")?.textContent;
    };

    expect(input.inputMode).toBe("decimal");
    expect(await enter("٥٠٠٬٠٠٠٫٥٠")).toBe(money.format(11_250.05));
    expect(await enter("500,000.50")).toBe(money.format(11_250.05));
    expect(await enter("٣٧٥٬٠٠٠")).toBe(money.format(0));
    expect(await enter("−٥٠٠٬٠٠٠")).toBe(money.format(0));
    expect(await enter("٥٠٬٠٠٫٥٠")).toBeUndefined();
    expect(await enter("١٬٠٠٠٬٠٠٠٬٠٠٠٬٠٠٠٫٠١")).toBeUndefined();
    expect(await enter("")).toBeUndefined();
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
