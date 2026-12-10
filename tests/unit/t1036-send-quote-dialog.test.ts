// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SendQuoteDialog } from "../../client/src/components/invoices/SendQuoteDialog";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface QuoteRef {
  id: string;
  number: string;
}

let container: HTMLDivElement;
let root: Root;

function getToInput(): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>(
    '#send-quote-to[data-testid="input-send-quote-to"]'
  );
  expect(input).not.toBeNull();
  return input!;
}

async function typeIntoInput(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function renderElement(node: ReactElement): Promise<void> {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: queryClient }, node));
  });
}

function KeyedSendQuoteHost({
  quote,
  defaultEmail,
  onClose,
}: {
  quote: QuoteRef;
  defaultEmail: string | null;
  onClose: () => void;
}) {
  return createElement(SendQuoteDialog, {
    key: quote.id,
    quote,
    companyId: "company-1",
    defaultEmail,
    onClose,
  });
}

beforeAll(async () => {
  await loadLocale("en");
  useI18n.getState().setLocale("en");
  (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const elProto = Element.prototype as unknown as {
    scrollIntoView?: () => void;
    hasPointerCapture?: () => boolean;
    releasePointerCapture?: () => void;
  };
  elProto.scrollIntoView ??= () => {};
  elProto.hasPointerCapture ??= () => false;
  elProto.releasePointerCapture ??= () => {};
  window.matchMedia ??= (q: string) =>
    ({
      matches: false,
      media: q,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList;
});

beforeEach(() => {
  queryClient.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  document.body.innerHTML = "";
  queryClient.clear();
  vi.restoreAllMocks();
});

describe("SendQuoteDialog recipient default handling (T-1036)", () => {
  it("fills an untouched To field when defaultEmail arrives after mount", async () => {
    const quote: QuoteRef = { id: "quote-1", number: "QT-001" };
    const onClose = vi.fn();

    await renderElement(
      createElement(SendQuoteDialog, {
        quote,
        companyId: "company-1",
        defaultEmail: null,
        onClose,
      })
    );
    expect(getToInput().value).toBe("");

    await renderElement(
      createElement(SendQuoteDialog, {
        quote,
        companyId: "company-1",
        defaultEmail: "buyer@example.com",
        onClose,
      })
    );
    expect(getToInput().value).toBe("buyer@example.com");
  });

  it("keeps typed To text when defaultEmail arrives later for the same quote", async () => {
    const quote: QuoteRef = { id: "quote-1", number: "QT-001" };
    const onClose = vi.fn();

    await renderElement(
      createElement(SendQuoteDialog, {
        quote,
        companyId: "company-1",
        defaultEmail: null,
        onClose,
      })
    );
    await typeIntoInput(getToInput(), "typed@example.com");
    expect(getToInput().value).toBe("typed@example.com");

    await renderElement(
      createElement(SendQuoteDialog, {
        quote,
        companyId: "company-1",
        defaultEmail: "buyer@example.com",
        onClose,
      })
    );
    expect(getToInput().value).toBe("typed@example.com");
  });

  it("starts clean with the new quote defaultEmail when keyed by quote id", async () => {
    const quoteA: QuoteRef = { id: "quote-a", number: "QT-001" };
    const quoteB: QuoteRef = { id: "quote-b", number: "QT-002" };
    const onClose = vi.fn();

    await renderElement(
      createElement(KeyedSendQuoteHost, {
        quote: quoteA,
        defaultEmail: "alpha@example.com",
        onClose,
      })
    );
    await typeIntoInput(getToInput(), "typed@example.com");
    expect(getToInput().value).toBe("typed@example.com");

    await renderElement(
      createElement(KeyedSendQuoteHost, {
        quote: quoteB,
        defaultEmail: "beta@example.com",
        onClose,
      })
    );
    expect(getToInput().value).toBe("beta@example.com");
  });

  it("shows defaultEmail on initial mount when To is untouched", async () => {
    const quote: QuoteRef = { id: "quote-1", number: "QT-001" };
    const onClose = vi.fn();

    await renderElement(
      createElement(SendQuoteDialog, {
        quote,
        companyId: "company-1",
        defaultEmail: "buyer@example.com",
        onClose,
      })
    );
    expect(getToInput().value).toBe("buyer@example.com");
  });
});
