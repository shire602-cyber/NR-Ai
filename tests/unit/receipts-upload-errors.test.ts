// @vitest-environment jsdom
// T-240: a refused receipt read shows catalog copy in the active language, not the server's English.
import { act } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import {
  byTestId,
  click,
  flushUntil,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await loadLocale("en");
  await loadLocale("ar");
});

afterEach(async () => {
  await unmountPage();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await act(async () => useI18n.getState().setLocale("en"));
  resetHarness();
});

async function readRefusedReceipt(locale: "en" | "ar") {
  // Production never runs the browser OCR fallback, which would append English detail.
  vi.stubEnv("DEV", false);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/ocr/process")) {
      return Response.json(
        { code: "IMAGE_REQUIRED", message: "Missing imageData or content" },
        { status: 400 }
      );
    }
    if (url.endsWith("/api/csrf-token")) return Response.json({ csrfToken: "test-fixture" });
    throw new Error(`Unexpected fetch ${url}`);
  });
  setFixtures({ "/api/ocr/status": { aiConfigured: true } });
  await act(async () => useI18n.getState().setLocale(locale));
  const { default: Receipts } = await import("../../client/src/pages/Receipts");
  await renderPage(Receipts);
  const input = byTestId("input-file") as HTMLInputElement;
  Object.defineProperty(input, "files", {
    value: [new File(["fixture"], "r.png", { type: "image/png" })],
  });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flushUntil(() => {
    const button = byTestId("button-process-all") as HTMLButtonElement | null;
    return Boolean(button && !button.disabled);
  });
  await click(byTestId("button-process-all"));
  await flushUntil(() => document.querySelector(".text-destructive span.text-sm") !== null);
  return document.querySelector(".text-destructive span.text-sm")!.textContent ?? "";
}

describe("receipt read refusals (T-240)", () => {
  it("shows the Arabic catalog sentence for IMAGE_REQUIRED", { timeout: 60_000 }, async () => {
    const text = await readRefusedReceipt("ar");
    expect(text).toMatch(/[؀-ۿ]/);
    expect(text).not.toMatch(/[A-Za-z]{4,}/);
  });

  it("shows English for IMAGE_REQUIRED", { timeout: 60_000 }, async () => {
    const text = await readRefusedReceipt("en");
    expect(text).toMatch(/[A-Za-z]{4,}/);
    expect(text).not.toMatch(/[؀-ۿ]/);
  });
});
