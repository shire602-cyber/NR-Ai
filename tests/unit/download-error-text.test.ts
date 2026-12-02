// @vitest-environment jsdom
/**
 * T-241: a failed download shows readable, localised text, never the raw JSON error body.
 */
import { readFileSync } from "node:fs";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const forbidden = () =>
  new Response(JSON.stringify({ code: "FORBIDDEN", message: "Forbidden" }), {
    status: 403,
    headers: { "Content-Type": "application/json" },
  });

beforeAll(async () => {
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  const { useI18n } = await import("../../client/src/lib/i18n");
  useI18n.setState({ locale: "en" });
});

async function messageFor(locale: "en" | "ar", make: () => Response): Promise<string> {
  const { useI18n } = await import("../../client/src/lib/i18n");
  const { downloadFile } = await import("../../client/src/pages/payroll/shared");
  useI18n.setState({ locale });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => make())
  );
  try {
    await downloadFile("/api/x", "a.pdf");
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("downloadFile should have rejected");
}

describe("download error text", () => {
  it("rejects with Arabic copy in Arabic mode", async () => {
    const message = await messageFor("ar", forbidden);
    expect(message).toMatch(/[؀-ۿ]/);
    expect(message.startsWith("{")).toBe(false);
  });

  it("rejects with a plain sentence in English mode", async () => {
    const message = await messageFor("en", forbidden);
    expect(message.startsWith("{")).toBe(false);
    expect(message).not.toContain("FORBIDDEN");
    expect(message.length).toBeGreaterThan(0);
  });

  it("falls back to the catalog copy when the body is not JSON", async () => {
    for (const locale of ["en", "ar"] as const) {
      const message = await messageFor(
        locale,
        () => new Response("<html>Bad gateway</html>", { status: 502 })
      );
      expect(message.startsWith("{")).toBe(false);
      expect(message).not.toContain("<html>");
    }
  });

  // T-287: the backup, ledger and budget exports raw-fetch, so each throws the helper's sentence.
  const rawFetchPages = [
    ["BackupRestore", "client/src/pages/BackupRestore.tsx"],
    ["AccountLedger", "client/src/pages/AccountLedger.tsx"],
    ["Budgets", "client/src/pages/Budgets.tsx"],
  ] as const;

  for (const [name, file] of rawFetchPages) {
    it(`${name}: a 500 shows the catalog sentence in ar and en, never the raw body or status`, async () => {
      // Source inspection: the screens need a full query/auth harness to render; the thrown
      // text is produced by failedDownloadMessage, exercised here on the same 500 response.
      expect(readFileSync(file, "utf8"), file).toContain("await failedDownloadMessage(");
      const { useI18n } = await import("../../client/src/lib/i18n");
      const { failedDownloadMessage } = await import("../../client/src/lib/validation-messages");
      const catalog = { en: "Download failed", ar: "فشل التنزيل" } as const;
      for (const locale of ["en", "ar"] as const) {
        useI18n.setState({ locale });
        const message = await failedDownloadMessage(
          new Response(JSON.stringify({ message: "boom" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          })
        );
        expect(message).not.toContain("boom");
        expect(message).not.toMatch(/^\d+$/);
        if (locale === "ar") {
          expect(message).toMatch(/[؀-ۿ]/);
          expect(message).not.toContain("Download failed");
        } else {
          expect(message.length).toBeGreaterThan(0);
        }
        expect(message).toBe(catalog[locale]);
      }
    });
  }

  it("the page download handlers use the shared helper, never response.text()", () => {
    // Source inspection: these handlers run inside large screens whose rendering needs a full
    // query/auth harness; the behaviour is covered above through the shared helper.
    for (const file of [
      "client/src/pages/CorporateTax.tsx",
      "client/src/components/vat/VatWorkpaperPanel.tsx",
      "client/src/pages/EvidenceCenter.tsx",
    ]) {
      const source = readFileSync(file, "utf8");
      expect(source, file).toContain("failedDownloadMessage(response)");
      expect(source, file).not.toContain("new Error(await response.text())");
    }
  });
});
