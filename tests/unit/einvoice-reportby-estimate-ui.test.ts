// @vitest-environment jsdom
// T-197b: the report-by date is labelled as an estimate; only a statutory miss (overdue) is
// shown as overdue. Renders the real header strip and list cell in both languages.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { loadNamespace, useI18n } from "../../client/src/lib/i18n";
import { EInvoiceHeaderStrip } from "../../client/src/components/einvoice/EInvoiceHeaderStrip";
import { EInvoiceListCell } from "../../client/src/components/einvoice/EInvoiceListCell";
import { reportByMessageKey } from "../../client/src/components/einvoice/einvoice-meta";
import { einvoiceStatusKey } from "../../client/src/components/einvoice/use-einvoice";

type Flags = { reportByIsEstimate: boolean; estimatePassed: boolean; overdue: boolean };

const CASES: Array<{ name: string; flags: Flags; en: RegExp; ar: RegExp; overdueStyle: boolean }> =
  [
    {
      name: "estimate",
      flags: { reportByIsEstimate: true, estimatePassed: false, overdue: false },
      en: /Estimated report-by/,
      ar: /تاريخ الإبلاغ التقديري/,
      overdueStyle: false,
    },
    {
      name: "estimate passed",
      flags: { reportByIsEstimate: true, estimatePassed: true, overdue: false },
      en: /Estimated report-by date .* has passed/,
      ar: /انقضى تاريخ الإبلاغ التقديري/,
      overdueStyle: false,
    },
    {
      name: "overdue",
      flags: { reportByIsEstimate: false, estimatePassed: false, overdue: true },
      en: /Report-by date .* has passed|Report overdue/,
      ar: /انقضى موعد الإبلاغ|الإبلاغ متأخر/,
      overdueStyle: true,
    },
  ];

describe("e-invoice report-by estimate labelling", () => {
  it("picks the message key from the flags", () => {
    expect(reportByMessageKey({ reportByIsEstimate: true })).toBe("einvoicing.reportByEstimated");
    expect(reportByMessageKey({ reportByIsEstimate: true, estimatePassed: true })).toBe(
      "einvoicing.reportByEstimatePassed"
    );
    expect(reportByMessageKey({ overdue: true })).toBe("einvoicing.reportByPassed");
    expect(reportByMessageKey({ overdue: true }, true)).toBe("launchProof.reportOverdueShort");
    expect(reportByMessageKey({})).toBe("einvoicing.reportBy");
  });

  it.each(CASES.flatMap((c) => (["en", "ar"] as const).map((locale) => [c, locale] as const)))(
    "renders $0.name in $1",
    async (c, locale) => {
      await loadNamespace(locale, "einvoicing");
      await loadNamespace(locale, "launchProof");
      const priorLocale = useI18n.getState().locale;
      const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
      const priorEnv = env.IS_REACT_ACT_ENVIRONMENT;
      env.IS_REACT_ACT_ENVIRONMENT = true;
      const node = document.createElement("div");
      const root = createRoot(node);
      const client = new QueryClient();
      const invoiceId = "inv-reportby";
      client.setQueryData(einvoiceStatusKey(invoiceId), {
        applicable: true,
        tracks: {
          delivery: { status: "queued", at: null },
          reporting: {
            status: "pending",
            at: null,
            required: true,
            obligationKnown: true,
            reportBy: "2026-01-15",
            ...c.flags,
          },
        },
        transmission: { provider: null, environment: null, recipientAcknowledgement: null },
        issues: [],
        rejection: null,
        checklist: [],
        events: [],
      });
      try {
        useI18n.setState({ locale });
        await act(async () => {
          root.render(
            createElement(QueryClientProvider, {
              client,
              children: [
                createElement(EInvoiceHeaderStrip, { invoiceId, key: "header" }),
                createElement(EInvoiceListCell, {
                  key: "list",
                  invoice: { id: invoiceId },
                  evidence: {
                    pill: {
                      invoiceId,
                      delivery: "queued",
                      reporting: "pending",
                      reportBy: "2026-01-15",
                      reportingRequired: true,
                      reportingObligationKnown: true,
                      ...c.flags,
                    },
                  },
                }),
              ],
            })
          );
        });
        const header = node.querySelector("[data-testid=einvoice-header-reportby]");
        const pill = node.querySelector(`[data-testid=einvoice-indicator-${invoiceId}]`);
        expect(header?.textContent).toMatch(c[locale]);
        expect(pill?.textContent).toMatch(c[locale]);
        // Overdue styling belongs to overdue === true only.
        expect(header?.className.includes("text-warning-subtle-foreground")).toBe(c.overdueStyle);
      } finally {
        await act(async () => root.unmount());
        client.clear();
        useI18n.setState({ locale: priorLocale });
        env.IS_REACT_ACT_ENVIRONMENT = priorEnv;
      }
    }
  );
});
