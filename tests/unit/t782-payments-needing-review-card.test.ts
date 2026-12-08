// @vitest-environment jsdom
/** T-782: the "Payments needing review" card shows the count and one row per held event. */
import { beforeAll, describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { loadLocale } from "../../client/src/lib/i18n";
import { PaymentsNeedingReviewList } from "../../client/src/components/invoices/PaymentsNeedingReviewCard";

const row = (eventId: string, invoiceNumber: string, amount: number) => ({
  eventId,
  provider: "stripe",
  reference: eventId,
  invoiceId: `inv-${eventId}`,
  invoiceNumber,
  amount,
  currency: "AED",
  receivedAt: "2026-02-01T10:00:00Z",
});

beforeAll(async () => {
  await loadLocale("en");
});

describe("PaymentsNeedingReviewList", () => {
  it("renders the count, the heading and a row per event", () => {
    const html = renderToString(
      createElement(PaymentsNeedingReviewList, {
        data: { total: 2, items: [row("evt_a", "INV-0001", 1050), row("evt_b", "INV-0002", 200)] },
      })
    );
    expect(html).toContain("Payments needing review");
    expect(html).toMatch(/data-testid="count-payments-needing-review"[^>]*>2</);
    expect(html).toContain("row-payment-needing-review-evt_a");
    expect(html).toContain("INV-0001");
    expect(html).toContain("INV-0002");
    expect(html).toContain("evt_b");
    expect(html).toContain("stripe");
  });

  it("shows a mark-reviewed button per row when a handler is given", () => {
    const html = renderToString(
      createElement(PaymentsNeedingReviewList, {
        data: { total: 1, items: [row("evt_a", "INV-0001", 1050)] },
        onResolve: () => {},
      })
    );
    expect(html).toContain("button-resolve-payment-evt_a");
    expect(html).toContain("Mark reviewed");
    expect(html).toContain("Amount reported by the gateway:");
  });

  it("labels a link-derived amount neutrally and shows Showing X of N with Load more", () => {
    const html = renderToString(
      createElement(PaymentsNeedingReviewList, {
        data: {
          total: 7,
          items: [{ ...row("evt_a", "INV-0001", 1050), amountSource: "link" as const }],
        },
        onResolve: () => {},
        onLoadMore: () => {},
      })
    );
    expect(html).toContain("Payment link amount:");
    expect(html).not.toContain("Amount reported by the gateway:");
    expect(html).toContain("Showing 1 of 7");
    expect(html).toContain("button-payments-needing-review-load-more");
  });

  it("keys rows by provider and event id", () => {
    const html = renderToString(
      createElement(PaymentsNeedingReviewList, {
        data: {
          total: 2,
          items: [row("evt_a", "INV-0001", 1), { ...row("evt_a", "INV-0002", 2), provider: "tap" }],
        },
      })
    );
    expect(html).toContain("INV-0001");
    expect(html).toContain("INV-0002");
  });

  it("renders nothing when no payment needs review", () => {
    expect(
      renderToString(createElement(PaymentsNeedingReviewList, { data: { total: 0, items: [] } }))
    ).toBe("");
  });
});
