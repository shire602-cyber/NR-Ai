// @vitest-environment jsdom
// T-893 (PR #1086) collapsed the list cell to one badge; a failed FTA report must still show when
// a rejected delivery owns the primary badge. Renders the real list cell in both languages.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import en from "../../client/src/locales/en/einvoicing.json";
import ar from "../../client/src/locales/ar/einvoicing.json";
import { loadNamespace, useI18n } from "../../client/src/lib/i18n";
import { EInvoiceListCell } from "../../client/src/components/einvoice/EInvoiceListCell";
import type {
  DeliveryStatus,
  EInvoiceListEvidence,
  ReportingStatus,
} from "../../client/src/components/einvoice/einvoice-meta";

const id = "inv-list-cell";

function evidence(delivery: DeliveryStatus, reporting: ReportingStatus): EInvoiceListEvidence {
  return {
    pill: {
      invoiceId: id,
      reportBy: null,
      overdue: false,
      reportingRequired: true,
      reportingObligationKnown: true,
      delivery,
      reporting,
    },
    doc: {
      invoiceId: id,
      status: delivery === "rejected" ? "rejected" : "accepted",
      provider: "acube",
      providerStatus: null,
      environment: "sandbox",
      providerMessageId: "doc-1",
      deliveryStatus: delivery,
      reportingStatus: reporting,
      reportingObligationKnown: true,
      reportBy: null,
    },
  };
}

async function render(locale: "en" | "ar", ev: EInvoiceListEvidence) {
  await loadNamespace(locale, "einvoicing");
  await loadNamespace(locale, "launchProof");
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const priorEnv = env.IS_REACT_ACT_ENVIRONMENT;
  const priorLocale = useI18n.getState().locale;
  env.IS_REACT_ACT_ENVIRONMENT = true;
  const node = document.createElement("div");
  const root = createRoot(node);
  useI18n.setState({ locale });
  await act(async () => {
    root.render(createElement(EInvoiceListCell, { invoice: { id }, evidence: ev }));
  });
  return {
    node,
    done: async () => {
      await act(async () => root.unmount());
      useI18n.setState({ locale: priorLocale });
      env.IS_REACT_ACT_ENVIRONMENT = priorEnv;
    },
  };
}

describe("e-invoice list cell: reporting failure beside a rejected delivery", () => {
  it.each(["en", "ar"] as const)("shows both outcomes in %s", async (locale) => {
    const view = await render(locale, evidence("rejected", "report_failed"));
    try {
      const t = (locale === "en" ? en : ar) as Record<string, string>;
      const sandbox = t["einvoicing.sandbox"];
      const primary = view.node.querySelector(`[data-testid=einvoice-indicator-${id}]`);
      const second = view.node.querySelector(`[data-testid=einvoice-indicator-reporting-${id}]`);
      expect(primary?.textContent).toContain(sandbox);
      expect(primary?.textContent).not.toContain(t["einvoicing.reporting_report_failed"]);
      expect(second?.textContent).toBe(`${t["einvoicing.reporting_report_failed"]} · ${sandbox}`);
    } finally {
      await view.done();
    }
  });

  it("adds no second badge for single outcomes", async () => {
    for (const [delivery, reporting] of [
      ["rejected", "pending"],
      ["delivered", "report_failed"],
    ] as const) {
      const view = await render("en", evidence(delivery, reporting));
      try {
        expect(view.node.querySelector(`[data-testid=einvoice-indicator-${id}]`)).not.toBeNull();
        expect(
          view.node.querySelector(`[data-testid=einvoice-indicator-reporting-${id}]`)
        ).toBeNull();
      } finally {
        await view.done();
      }
    }
  });
});
