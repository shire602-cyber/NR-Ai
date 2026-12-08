// @vitest-environment jsdom
/**
 * T-543: the e-invoicing "Request connection" mailto comes from the brand contact mailbox.
 */
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { MARKETING_BRAND } from "../../shared/marketing-brand";
import { RequestConnection } from "../../client/src/components/einvoice/ProviderCardParts";

describe("brand mailbox render", () => {
  it("RequestConnection links to the brand contact mailbox", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(RequestConnection, {
          testId: "rc",
          buttonTestId: "rc-btn",
          title: "T",
          body: "B",
          subject: "Hello there",
        })
      );
    });
    const link = container.querySelector<HTMLAnchorElement>("[data-testid=rc-btn]");
    expect(link?.getAttribute("href")).toBe(
      `mailto:${MARKETING_BRAND.contactEmail}?subject=${encodeURIComponent("Hello there")}`
    );
    await act(async () => root.unmount());
    container.remove();
  });
});
