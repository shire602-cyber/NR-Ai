// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { loadNamespace, useI18n, type Locale } from "../../client/src/lib/i18n";
import { EInvoiceSendArea } from "../../client/src/components/einvoice/EInvoiceStatus";
import { EInvoiceListCell } from "../../client/src/components/einvoice/EInvoiceListCell";
import { PortalInvoiceList } from "../../client/src/components/portal/PortalInvoiceList";
import { PortalAccountScope } from "../../client/src/lib/portal-scope";
import { customerEInvoiceLabel } from "../../client/src/lib/einvoice-outcome";
import enPortal from "../../client/src/locales/en/portal.json";
import arPortal from "../../client/src/locales/ar/portal.json";

async function renderInLocale(
  locale: Locale,
  namespaces: readonly string[],
  run: (render: (element: ReactElement) => Promise<HTMLDivElement>) => Promise<void>
): Promise<void> {
  for (const ns of namespaces) {
    await loadNamespace(locale, ns);
  }
  const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const priorActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  const node = document.createElement("div");
  const root = createRoot(node);
  try {
    useI18n.setState({ locale });
    await run(async (element) => {
      await act(async () => {
        root.render(element);
      });
      return node;
    });
  } finally {
    await act(async () => root.unmount());
    actEnvironment.IS_REACT_ACT_ENVIRONMENT = priorActEnvironment;
    useI18n.setState({ locale: "en" });
  }
}

const SEND_COPY: Record<
  Locale,
  {
    sandboxNotice: string;
    unknownNotice: string;
    sendTest: string;
    sendVia: string;
    testModePhrase: string;
    sandboxTag: string;
  }
> = {
  en: {
    sandboxNotice:
      "Test mode: this e-invoice goes to the provider's sandbox. It is not legally sent or reported to the FTA.",
    unknownNotice:
      "The provider environment could not be verified, so it is not known whether this e-invoice is a test. Check the e-invoicing settings before sending.",
    sendTest: "Send test via A-Cube",
    sendVia: "Send via A-Cube",
    testModePhrase: "Test mode",
    sandboxTag: "Sandbox",
  },
  ar: {
    sandboxNotice:
      "وضع الاختبار: ستُرسل هذه الفاتورة الإلكترونية إلى البيئة التجريبية لمزود الخدمة. لن تُرسَل قانونيًا ولن تُبلَّغ إلى الهيئة الاتحادية للضرائب.",
    unknownNotice:
      "تعذّر التحقق من بيئة مزود الخدمة، لذلك لا يُعرف إن كانت هذه الفاتورة اختبارًا. راجع إعدادات الفوترة الإلكترونية قبل الإرسال.",
    sendTest: "إرسال تجريبيًا عبر A-Cube",
    sendVia: "إرسال عبر A-Cube",
    testModePhrase: "وضع الاختبار",
    sandboxTag: "بيئة تجريبية",
  },
};

describe("e-invoice sandbox pre-send marker", () => {
  const sendArea = (environment: string | null, canSubmit = true) =>
    createElement(EInvoiceSendArea, {
      canSubmit,
      environment,
      providerName: "A-Cube",
      onSend: () => undefined,
    });

  it.each(["en", "ar"] as const)(
    "shows the sandbox notice and test-send button label in %s",
    async (locale) => {
      const copy = SEND_COPY[locale];
      await renderInLocale(locale, ["einvoicing"], async (render) => {
        const node = await render(sendArea("sandbox"));
        const notice = node.querySelector('[data-testid="einvoice-send-notice"]');
        const button = node.querySelector('[data-testid="einvoice-send"]');

        expect(notice?.getAttribute("role")).toBe("note");
        expect(notice?.textContent).toBe(copy.sandboxNotice);
        expect(button?.getAttribute("data-environment")).toBe("sandbox");
        expect(button?.textContent).toBe(copy.sendTest);
      });
    }
  );

  it.each(["en", "ar"] as const)(
    "shows neither a test notice nor test-send wording in production (%s)",
    async (locale) => {
      const copy = SEND_COPY[locale];
      await renderInLocale(locale, ["einvoicing"], async (render) => {
        const node = await render(sendArea("production"));
        const html = node.innerHTML;
        const notice = node.querySelector('[data-testid="einvoice-send-notice"]');
        const button = node.querySelector('[data-testid="einvoice-send"]');

        expect(notice).toBeNull();
        expect(html).not.toContain(copy.testModePhrase);
        expect(html).not.toContain(copy.sendTest);
        expect(button?.getAttribute("data-environment")).toBeNull();
        expect(button?.textContent).toBe(copy.sendVia);
      });
    }
  );

  it.each(["en", "ar"] as const)(
    "shows the unverified-environment notice and never the test-send label when environment is unknown (%s)",
    async (locale) => {
      const copy = SEND_COPY[locale];
      await renderInLocale(locale, ["einvoicing"], async (render) => {
        const node = await render(sendArea(null));
        const html = node.innerHTML;
        const notice = node.querySelector('[data-testid="einvoice-send-notice"]');
        const button = node.querySelector('[data-testid="einvoice-send"]');

        expect(notice?.getAttribute("role")).toBe("note");
        expect(notice?.textContent).toBe(copy.unknownNotice);
        expect(button?.getAttribute("data-environment")).toBeNull();
        expect(button?.textContent).toBe(copy.sendVia);
        expect(html).not.toContain(copy.sendTest);
        expect(html).not.toContain(copy.testModePhrase);
      });
    }
  );

  it("hides the send button and pre-send notice when submission is not available", async () => {
    await renderInLocale("en", ["einvoicing"], async (render) => {
      const node = await render(sendArea("sandbox", false));

      expect(node.querySelector('[data-testid="einvoice-send"]')).toBeNull();
      expect(node.querySelector('[data-testid="einvoice-send-notice"]')).toBeNull();
    });
  });
});

describe("e-invoice sandbox post-send status markers", () => {
  it.each(["en", "ar"] as const)(
    "keeps the sandbox qualifier on sent list-cell indicators in %s and omits it in production",
    async (locale) => {
      const { sandboxTag } = SEND_COPY[locale];
      await renderInLocale(locale, ["einvoicing"], async (render) => {
        const cell1 = await render(
          createElement(EInvoiceListCell, {
            key: "sbx-queued",
            invoice: { id: "sbx-queued", einvoiceStatus: "submitted" },
            evidence: {
              doc: {
                invoiceId: "sbx-queued",
                status: "submitted",
                provider: "acube",
                providerStatus: "processed",
                environment: "sandbox",
                providerMessageId: "sbx-msg-1",
                deliveryStatus: "queued",
                reportingStatus: "not_required",
                reportingObligationKnown: true,
                reportBy: null,
              },
            },
          })
        );
        const sbxQueuedText =
          cell1.querySelector('[data-testid="einvoice-indicator-sbx-queued"]')?.textContent ?? "";

        const cell2 = await render(
          createElement(EInvoiceListCell, {
            key: "sbx-acube",
            invoice: { id: "sbx-acube", einvoiceStatus: "accepted" },
            evidence: {
              doc: {
                invoiceId: "sbx-acube",
                status: "accepted",
                provider: "acube",
                providerStatus: "accepted",
                environment: "sandbox",
                providerMessageId: "sbx-msg-2",
                deliveryStatus: "delivered",
                reportingStatus: "pending",
                reportingObligationKnown: true,
                reportBy: null,
              },
            },
          })
        );
        const sbxAcubeText =
          cell2.querySelector('[data-testid="einvoice-indicator-sbx-acube"]')?.textContent ?? "";

        const cell3 = await render(
          createElement(EInvoiceListCell, {
            key: "prod-queued",
            invoice: { id: "prod-queued", einvoiceStatus: "submitted" },
            evidence: {
              doc: {
                invoiceId: "prod-queued",
                status: "submitted",
                provider: "acube",
                providerStatus: "processed",
                environment: "production",
                providerMessageId: "prod-msg-1",
                deliveryStatus: "queued",
                reportingStatus: "not_required",
                reportingObligationKnown: true,
                reportBy: null,
              },
            },
          })
        );
        const prodQueuedText =
          cell3.querySelector('[data-testid="einvoice-indicator-prod-queued"]')?.textContent ?? "";

        expect(sbxQueuedText).toContain(` · ${sandboxTag}`);
        expect(sbxAcubeText).toContain(` · ${sandboxTag}`);
        expect(prodQueuedText).not.toContain(sandboxTag);
      });
    }
  );

  it.each([
    ["en", enPortal],
    ["ar", arPortal],
  ] as const)(
    "qualifies sandbox e-invoice labels in the portal helper and invoice list (%s)",
    async (locale, catalog) => {
      const { sandboxTag } = SEND_COPY[locale];

      const deliveredSandbox = customerEInvoiceLabel(
        { status: "delivered", environment: "sandbox" },
        catalog
      );
      const deliveredProduction = customerEInvoiceLabel(
        { status: "delivered", environment: "production" },
        catalog
      );
      expect(deliveredSandbox).toContain(` · ${sandboxTag}`);
      expect(deliveredProduction).not.toContain(sandboxTag);

      await renderInLocale(locale, ["portal"], async (render) => {
        const node = await render(
          createElement(
            PortalAccountScope.Provider,
            { value: "supplier-1" },
            createElement(PortalInvoiceList, {
              onlinePayment: false,
              invoices: [
                {
                  id: "inv-sbx-sub",
                  number: "INV-SBX-1",
                  invoiceType: "invoice",
                  date: "2026-12-01",
                  dueDate: "2026-12-31",
                  currency: "AED",
                  total: 1050,
                  amountDue: 1050,
                  paymentStatus: "unpaid",
                  einvoice: { status: "submitted", environment: "sandbox", hasXml: true },
                },
                {
                  id: "inv-prod-sub",
                  number: "INV-PROD-1",
                  invoiceType: "invoice",
                  date: "2026-12-01",
                  dueDate: "2026-12-31",
                  currency: "AED",
                  total: 1050,
                  amountDue: 1050,
                  paymentStatus: "unpaid",
                  einvoice: { status: "submitted", environment: "production", hasXml: true },
                },
              ],
            })
          )
        );

        const sbxRow =
          node.querySelector('[data-testid="portal-invoice-row-inv-sbx-sub"]')?.textContent ?? "";
        const prodRow =
          node.querySelector('[data-testid="portal-invoice-row-inv-prod-sub"]')?.textContent ?? "";

        expect(sbxRow).toContain(`${catalog["portal.doc.einvoice"]} · ${sandboxTag}`);
        expect(prodRow).toContain(catalog["portal.doc.einvoice"]);
        expect(prodRow).not.toContain(sandboxTag);
      });
    }
  );
});
