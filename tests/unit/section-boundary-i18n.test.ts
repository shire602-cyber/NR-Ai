import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { SectionErrorFallback } from "../../client/src/components/ErrorBoundary";

vi.mock("../../client/src/lib/api", () => ({ apiUrl: (path: string) => path }));

describe("section crash message in Arabic", () => {
  const previous = useI18n.getState().locale;
  afterEach(() => useI18n.getState().setLocale(previous));

  it("shows the generic Arabic text, not the English route slug", async () => {
    await loadLocale("ar");
    useI18n.getState().setLocale("ar");
    const html = renderToStaticMarkup(
      createElement(SectionErrorFallback, {
        error: null,
        onRetry: () => undefined,
        name: "Account Ledger",
      })
    );
    expect(html).toContain("تعذر تحميل هذا القسم");
    // The slug stays in the test id for telemetry but is never visible text.
    expect(html).toContain('data-testid="error-boundary-Account Ledger"');
    expect(html.replace(/data-testid="[^"]*"/g, "")).not.toContain("Account Ledger");
  });

  it("names the section only when a localised label is given", async () => {
    await loadLocale("ar");
    useI18n.getState().setLocale("ar");
    const html = renderToStaticMarkup(
      createElement(SectionErrorFallback, {
        error: null,
        onRetry: () => undefined,
        name: "Account Ledger",
        label: "دفتر الأستاذ",
      })
    );
    expect(html).toContain("تعذر تحميل دفتر الأستاذ");
  });
});
