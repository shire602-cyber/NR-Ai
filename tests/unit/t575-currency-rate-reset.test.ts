// @vitest-environment jsdom
/**
 * T-575: changing the document currency resets the exchange rate instead of keeping the
 * previous currency's rate; a rate typed for the current currency is never overwritten.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useForm, type UseFormReturn } from "react-hook-form";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.setConfig({ hookTimeout: 15000 });

const rates = vi.hoisted(() => ({ byCurrency: {} as Record<string, string> }));
vi.mock("../../client/src/lib/queryClient", async () => {
  const actual = await vi.importActual<typeof import("../../client/src/lib/queryClient")>(
    "../../client/src/lib/queryClient"
  );
  return {
    ...actual,
    apiRequest: async (_m: string, url: string) => {
      const from = new URL(url, "http://x").searchParams.get("from") ?? "";
      const text = rates.byCurrency[from];
      return text ? { rate: Number(text), rateText: text } : {};
    },
  };
});

let container: HTMLDivElement;
let root: Root;
let form: UseFormReturn<{ currency: string; exchangeRate: string; date: Date }>;

beforeAll(async () => {
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await loadLocale("en");
});
beforeEach(() => {
  rates.byCurrency = {};
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
const input = () =>
  container.querySelector<HTMLInputElement>("[data-testid=input-invoice-exchange-rate]")!;

async function render(currency: string) {
  const { InvoiceCurrencyFields } =
    await import("../../client/src/components/invoices/InvoiceCurrencyFields");
  const { Form } = await import("../../client/src/components/ui/form");
  function Harness() {
    const f = useForm({
      defaultValues: { currency, exchangeRate: "", date: new Date("2026-11-10") },
    });
    form = f;
    return createElement(
      Form,
      f as never,
      createElement(InvoiceCurrencyFields as never, {
        form: f,
        companyId: "c1",
        baseCurrency: "AED",
      })
    );
  }
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness)));
  });
  await flush();
}

const setCurrency = async (c: string) => {
  await act(async () => {
    form.setValue("currency", c);
  });
  await flush();
};

describe("T-575 currency change resets the exchange rate", () => {
  it("USD to EUR with no EUR rate leaves the rate empty", async () => {
    await render("USD");
    expect(input().value).toBe("3.6725");
    await setCurrency("EUR");
    expect(input().value).toBe("");
  });

  it("USD to EUR with a company EUR rate shows that rate", async () => {
    rates.byCurrency.EUR = "4.0123";
    await render("USD");
    await setCurrency("EUR");
    expect(input().value).toBe("4.0123");
  });

  it("a manual rate survives a re-render for the same currency, and resets on change", async () => {
    await render("EUR");
    await act(async () => {
      form.setValue("exchangeRate", "4.5", { shouldDirty: true });
    });
    await flush();
    expect(input().value).toBe("4.5");
    await act(async () => {
      form.setValue("date", new Date("2026-11-11"));
    });
    await flush();
    expect(input().value).toBe("4.5");
    await setCurrency("GBP");
    expect(input().value).toBe("");
  });
});
