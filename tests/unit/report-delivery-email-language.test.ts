/**
 * T-297: report delivery emails follow the company locale (as the PDF/XLSX attachments do).
 * An "ar" company gets an Arabic subject and body; every other locale gets the English wording
 * that shipped before, pinned here string for string.
 */
import { describe, expect, it, vi } from "vitest";

// The executor imports the pool, outbox and renderer; these tests only call its pure builders.
vi.mock("../../server/db", () => ({ db: {}, pool: {} }));
vi.mock("../../server/outbox", () => ({
  activeProviderName: vi.fn(),
  deliverOutboxMessage: vi.fn(),
  enqueueEmail: vi.fn(),
}));
vi.mock("../../server/services/report-render/pack", () => ({
  buildDeliveryPack: vi.fn(),
  deliveryPeriod: vi.fn(),
}));

import {
  deliveryEmailBody,
  deliveryEmailSubject,
} from "../../server/services/report-render/delivery";

const TITLE = `Owner pack <b>"Q1" & more</b>`;
const COMPANY = "Gulf Trading & Co";
const PERIOD = "2026-05-01 – 2026-05-31";

const body = (locale: string | null, openInApp: string[]) =>
  deliveryEmailBody({
    locale,
    plan: { title: TITLE },
    companyName: COMPANY,
    periodLabel: PERIOD,
    rendered: ["Executive summary", "Profit and loss"],
    openInApp,
  });

describe("report delivery email language (T-297)", () => {
  it("renders an Arabic subject and body for an ar company, with the plan title HTML-escaped", () => {
    const subject = deliveryEmailSubject({
      locale: "ar",
      planTitle: TITLE,
      companyName: COMPANY,
      periodLabel: PERIOD,
    });
    expect(subject).toBe(`${TITLE} – ${COMPANY} – للفترة ${PERIOD}`);

    const { html, text } = body("ar", ["Cash forecast"]);
    expect(html.startsWith('<div dir="rtl" lang="ar">')).toBe(true);
    expect(html).toContain(
      "<p>Owner pack &#60;b&#62;&#34;Q1&#34; &#38; more&#60;/b&#62; لشركة Gulf Trading &#38; Co (2026-05-01 – 2026-05-31).</p>"
    );
    expect(html).toContain("<p>المرفقات: ملف PDF ومصنف Excel يتضمنان:</p>");
    expect(html).toContain("<li>Cash forecast</li>");
    expect(html).toContain("<p>تقارير المؤشرات غير المرفقة (افتحوها في Ticked):</p>");
    expect(html).toContain("<p>الأرقام مأخوذة من القيود المرحّلة في دفتر الأستاذ وقت الإرسال.</p>");
    expect(html).not.toContain("<b>");
    expect(html).not.toMatch(/Attached|Figures come|Indicator reports/);

    expect(text).toBe(
      [
        `${TITLE} لشركة ${COMPANY} (${PERIOD}).`,
        "المرفقات (PDF وExcel):",
        "- Executive summary",
        "- Profit and loss",
        "تقارير المؤشرات غير المرفقة (افتحوها في Ticked):",
        "- Cash forecast",
      ].join("\n")
    );
  });

  it("writes tanween as fathatan + alif in the Arabic copy", () => {
    const { html, text } = body("ar", ["x"]);
    // alif followed by fathatan (the wrong order) must not occur
    expect(html + text).not.toMatch(/اً/);
  });

  it("keeps the English email unchanged for an en company", () => {
    expect(
      deliveryEmailSubject({
        locale: "en",
        planTitle: TITLE,
        companyName: COMPANY,
        periodLabel: PERIOD,
      })
    ).toBe(`${TITLE} – ${COMPANY} – ${PERIOD}`);

    const { html, text } = body("en", ["Cash forecast"]);
    expect(html).toBe(
      "<p>Owner pack &#60;b&#62;&#34;Q1&#34; &#38; more&#60;/b&#62; for Gulf Trading &#38; Co (2026-05-01 – 2026-05-31).</p>\n" +
        "<p>Attached: a PDF and an Excel workbook with:</p><ul><li>Executive summary</li><li>Profit and loss</li></ul>" +
        "<p>Indicator reports not attached (open them in Ticked):</p><ul><li>Cash forecast</li></ul>" +
        "<p>Figures come from posted ledger entries at the time of sending.</p>"
    );
    expect(text).toBe(
      [
        `${TITLE} for ${COMPANY} (${PERIOD}).`,
        "Attached (PDF and Excel):",
        "- Executive summary",
        "- Profit and loss",
        "Indicator reports not attached (open them in Ticked):",
        "- Cash forecast",
      ].join("\n")
    );
  });

  it("omits the open-in-app section when every report is attached", () => {
    expect(body("en", []).html).not.toContain("Indicator reports");
    expect(body("ar", []).html).not.toContain("تقارير المؤشرات");
  });

  it("falls back to English when the locale is not ar", () => {
    for (const locale of [null, undefined as unknown as null, "fr", ""]) {
      expect(body(locale, []).text).toContain("Attached (PDF and Excel):");
    }
  });
});
