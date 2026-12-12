import fs from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { ApiError, apiRequest } from "../../client/src/lib/queryClient";
import { clearCsrfToken } from "../../client/src/lib/csrf";
import {
  clearUnconfirmedSave,
  createSubmitGate,
  isNoAnswerError,
  isUnconfirmedSave,
  markUnconfirmedSave,
} from "../../client/src/lib/submit-guard";
import { UnconfirmedSaveNotice } from "../../client/src/components/UnconfirmedSaveNotice";

describe("createSubmitGate", () => {
  it("allows begin once, blocks while busy, and allows again after end", () => {
    const gate = createSubmitGate();
    expect(gate.isBusy()).toBe(false);
    expect(gate.begin()).toBe(true);
    expect(gate.isBusy()).toBe(true);
    expect(gate.begin()).toBe(false);
    gate.end();
    expect(gate.isBusy()).toBe(false);
    expect(gate.begin()).toBe(true);
    gate.end();
  });
});

describe("isNoAnswerError", () => {
  it("classifies network, abort, timeout, and codeless gateway errors as no-answer", () => {
    expect(isNoAnswerError(new TypeError("Failed to fetch"))).toBe(true);
    const aborted = Object.assign(new Error("Aborted"), { name: "AbortError" });
    const timedOut = Object.assign(new Error("Timed out"), { name: "TimeoutError" });
    expect(isNoAnswerError(aborted)).toBe(true);
    expect(isNoAnswerError(timedOut)).toBe(true);
    expect(isNoAnswerError(new ApiError("Bad Gateway", 502, undefined))).toBe(true);
    expect(isNoAnswerError(new ApiError("Gateway Timeout", 504, { error: "upstream" }))).toBe(true);
    expect(isNoAnswerError(new ApiError("Request Timeout", 408, undefined))).toBe(true);
    // A success whose body would not parse: the server may have saved, the answer is unusable.
    expect(isNoAnswerError(new SyntaxError("Unexpected end of JSON input"))).toBe(true);
  });

  it("classifies 4xx, coded 5xx, and offline status 0 as real answers", () => {
    expect(isNoAnswerError(new ApiError("Bad Request", 400, { code: "X" }))).toBe(false);
    expect(isNoAnswerError(new ApiError("Server Error", 500, { code: "X" }))).toBe(false);
    expect(isNoAnswerError(new ApiError("Unavailable", 503, { code: "X" }))).toBe(false);
    expect(isNoAnswerError(new ApiError("Bad Request", 400, undefined))).toBe(false);
    expect(isNoAnswerError(new ApiError("Timeout", 408, { code: "X" }))).toBe(false);
    expect(isNoAnswerError(new ApiError("Offline", 0))).toBe(false);
  });
});

describe("apiRequest + isNoAnswerError", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    clearCsrfToken();
  });

  const stubFetchWith = (responder: () => Response) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/api/csrf-token")) {
          return new Response(JSON.stringify({ csrfToken: "test-csrf" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return responder();
      })
    );
  };

  const postAndCatch = async (responder: () => Response) => {
    stubFetchWith(responder);
    try {
      await apiRequest("POST", "/api/test/payment", { amount: 10 });
      return undefined;
    } catch (err) {
      return err;
    }
  };

  it("treats 502 HTML as no-answer and 400 JSON / 500 JSON {code} as real answers", async () => {
    const err502 = await postAndCatch(
      () =>
        new Response("<!DOCTYPE html><html><body>502 Bad Gateway</body></html>", {
          status: 502,
          statusText: "Bad Gateway",
          headers: { "content-type": "text/html" },
        })
    );
    expect(err502).toBeInstanceOf(ApiError);
    expect(isNoAnswerError(err502)).toBe(true);

    const err400 = await postAndCatch(
      () =>
        new Response(JSON.stringify({ error: "Invalid amount" }), {
          status: 400,
          statusText: "Bad Request",
          headers: { "content-type": "application/json" },
        })
    );
    expect(err400).toBeInstanceOf(ApiError);
    expect(isNoAnswerError(err400)).toBe(false);

    const err500 = await postAndCatch(
      () =>
        new Response(JSON.stringify({ code: "INTERNAL_ERROR", message: "Boom" }), {
          status: 500,
          statusText: "Internal Server Error",
          headers: { "content-type": "application/json" },
        })
    );
    expect(err500).toBeInstanceOf(ApiError);
    expect(isNoAnswerError(err500)).toBe(false);
  });
});

describe("unconfirmed save registry", () => {
  afterEach(() => {
    clearUnconfirmedSave("invoice-payment:inv-1");
    clearUnconfirmedSave("invoice-payment:inv-2");
  });

  it("tracks keys independently across mark and clear", () => {
    expect(isUnconfirmedSave("invoice-payment:inv-1")).toBe(false);
    markUnconfirmedSave("invoice-payment:inv-1");
    expect(isUnconfirmedSave("invoice-payment:inv-1")).toBe(true);
    expect(isUnconfirmedSave("invoice-payment:inv-2")).toBe(false);
    clearUnconfirmedSave("invoice-payment:inv-1");
    expect(isUnconfirmedSave("invoice-payment:inv-1")).toBe(false);
  });
});

describe("UnconfirmedSaveNotice", () => {
  const previous = useI18n.getState().locale;
  afterEach(() => useI18n.getState().setLocale(previous));

  const nouns = ["payments", "creditNotes", "sales", "stockMovements"] as const;
  const copy = {
    en: {
      payments: "We couldn't confirm this was saved. Check the payments list before trying again.",
      creditNotes:
        "We couldn't confirm this was saved. Check the credit notes list before trying again.",
      sales: "We couldn't confirm this was saved. Check the sales list before trying again.",
      stockMovements:
        "We couldn't confirm this was saved. Check the stock movements list before trying again.",
      confirm: "I've checked. Send it again",
    },
    ar: {
      payments: "تعذّر تأكيد الحفظ. راجع قائمة الدفعات قبل المحاولة مرة أخرى.",
      creditNotes: "تعذّر تأكيد الحفظ. راجع قائمة إشعارات الدائن قبل المحاولة مرة أخرى.",
      sales: "تعذّر تأكيد الحفظ. راجع قائمة المبيعات قبل المحاولة مرة أخرى.",
      stockMovements: "تعذّر تأكيد الحفظ. راجع قائمة حركات المخزون قبل المحاولة مرة أخرى.",
      confirm: "راجعتُ الحفظ. أرسله مرة أخرى",
    },
  } as const;

  for (const locale of ["en", "ar"] as const) {
    for (const noun of nouns) {
      it(`renders alert, checkbox, and copy for ${noun} (${locale})`, async () => {
        useI18n.getState().setLocale(locale);
        await loadLocale(locale);
        const html = renderToStaticMarkup(
          createElement(UnconfirmedSaveNotice, {
            noun,
            confirmed: false,
            onConfirmedChange: () => undefined,
          })
        );
        const decoded = html.replace(/&#x27;/g, "'");
        expect(html).toContain('role="alert"');
        expect(html).toContain('type="checkbox"');
        // The English render is checked against the rendered markup. The Arabic copy is checked
        // against the shipped catalog: the node test env does not switch the lazy catalogs.
        if (locale === "en") {
          expect(decoded).toContain(copy.en[noun]);
          expect(decoded).toContain(copy.en.confirm);
        } else {
          const catalog = JSON.parse(
            fs.readFileSync(path.resolve("client/src/locales/ar/forms.json"), "utf8")
          ) as Record<string, string>;
          expect(catalog[`forms.unconfirmed.${noun}`]).toBe(copy.ar[noun]);
          expect(catalog["forms.unconfirmed.confirm"]).toBe(copy.ar.confirm);
        }
        expect(decoded).not.toContain("forms.unconfirmed.");
      });
    }
  }
});

// Source-inspection check, kept only for the screens that are not rendered above: BillPay,
// Invoices, CreditNotes, CashSale and Inventory are 1,500 to 4,000 line pages whose payment
// forms sit inside dialogs behind row menus, so a render needs most of the app's providers.
// The browser run (Chromium, real server) covers their behaviour; ReceivePayment is rendered in
// t1098-receive-payment-behaviour.test.ts. This only pins that each submit is gated and honours
// the tick.
describe("submit-guard wiring on the other document-recording screens", () => {
  const pages = [
    { file: "client/src/pages/Invoices.tsx", minGateBegins: 2 },
    { file: "client/src/pages/BillPay.tsx", minGateBegins: 1 },
    { file: "client/src/pages/CreditNotes.tsx", minGateBegins: 1 },
    { file: "client/src/pages/sales/CashSale.tsx", minGateBegins: 1 },
    { file: "client/src/pages/Inventory.tsx", minGateBegins: 1 },
  ];

  for (const { file, minGateBegins } of pages) {
    it(`gates the submit, refuses without the tick, and uses the shared notice in ${file}`, () => {
      const src = fs.readFileSync(path.resolve(process.cwd(), file), "utf8");
      expect(src).toMatch(/import\s+\{[^}]*\buseSubmitGate\b[^}]*\}\s+from/);
      expect(src).toMatch(/import\s+\{[^}]*\bisNoAnswerError\b[^}]*\}\s+from/);
      expect(src).toMatch(/import\s+\{[^}]*\bUnconfirmedSaveNotice\b[^}]*\}\s+from/);
      const gateBegins = src.match(/\b\w*gate\.begin\(\)/gi) ?? [];
      expect(gateBegins.length).toBeGreaterThanOrEqual(minGateBegins);
      const tickGuards = src.match(/!\w+\.canSubmit \|\| !submitGate\.begin\(\)/g) ?? [];
      expect(tickGuards.length).toBe(gateBegins.length);
      // A mutation that is offline must be refused, not paused and sent on reconnect.
      expect(src).toMatch(/networkMode:\s*"always"/);
    });
  }
});
