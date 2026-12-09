// @vitest-environment jsdom
/**
 * T-414: the FirmComms send toasts report WhatsApp (logged only) and unsent email honestly, with
 * translated descriptions and never the English server note.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import {
  COMPANY_ID,
  apiCalls,
  click,
  flush,
  flushUntil,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  pickOption,
  renderPage,
  resetHarness,
  setFixtures,
  setResponse,
  type,
  unmountPage,
} from "./helpers/form-harness";
import en from "../../client/src/locales/en/clientsFirm.json";
import ar from "../../client/src/locales/ar/clientsFirm.json";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());
const toasts: Array<{ title?: string; description?: string }> = [];
vi.mock("../../client/src/hooks/use-toast", () => {
  const toast = (t: { title?: string; description?: string }) => {
    toasts.push(t);
    return { id: "t", dismiss() {}, update() {} };
  };
  return { useToast: () => ({ toast, toasts: [], dismiss() {} }), toast };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOTE_MAIL = "SMTP boom";

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
  (globalThis as any).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (Element.prototype as any).scrollIntoView ??= () => {};
  (Element.prototype as any).hasPointerCapture ??= () => false;
  (Element.prototype as any).releasePointerCapture ??= () => {};
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as any;
});
beforeEach(() => {
  resetHarness();
  toasts.length = 0;
  setFixtures({
    "/api/firm/clients": [
      { id: COMPANY_ID, name: "Acme", contactEmail: "a@acme.test", contactPhone: "+971500000000" },
    ],
  });
});
afterEach(async () => {
  await unmountPage();
  act(() => useI18n.getState().setLocale("en"));
});

async function openComposeAndSend(channel: "email" | "whatsapp") {
  const { default: FirmComms } = await import("../../client/src/pages/firm/FirmComms");
  await renderPage(FirmComms);
  const tab = [...document.querySelectorAll('[role="tab"]')][1] as HTMLElement;
  await act(async () => {
    tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  });
  await flush();
  if (channel === "whatsapp") {
    const buttons = [...document.querySelectorAll("button")].filter((b) =>
      b.querySelector("svg.lucide-message-circle")
    );
    await click(buttons[0]);
  }
  await pickOption(document.querySelector('[role="combobox"]'), "Acme");
  await flush();
  await type(document.querySelector("textarea"), "Hello");
  const send = [...document.querySelectorAll("button")].find(
    (b) => b.getAttribute("role") !== "tab" && b.querySelector("svg.lucide-send")
  );
  await click(send ?? null);
}

describe("FirmComms send toasts", () => {
  it("WhatsApp is disabled until a provider is configured and never posts", async () => {
    const { default: FirmComms } = await import("../../client/src/pages/firm/FirmComms");
    await renderPage(FirmComms);
    const tab = [...document.querySelectorAll('[role="tab"]')][1] as HTMLElement;
    await act(async () => {
      tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
    await flush();
    const whatsapp = [...document.querySelectorAll("button")].find((b) =>
      b.querySelector("svg.lucide-message-circle")
    );
    expect(whatsapp?.hasAttribute("disabled")).toBe(true);
    expect(document.querySelector('[data-testid="whatsapp-not-connected-hint"]')?.textContent).toBe(
      "Not connected"
    );
    expect(apiCalls("POST").some((c) => c.url === "/api/firm/comms/send-whatsapp")).toBe(false);
  });

  it.each(["en", "ar"] as const)(
    "unsent email shows the translated description (%s)",
    async (locale) => {
      act(() => useI18n.getState().setLocale(locale));
      setResponse("/api/firm/comms/send-email", { success: false, note: NOTE_MAIL });
      await openComposeAndSend("email");
      await flushUntil(() => toasts.length > 0);
      const expected = (locale === "en" ? en : ar)["firmComms.emailNotDelivered"];
      expect(expected).toBeTruthy();
      expect(toasts[0].description).toBe(expected);
      expect(toasts[0].description).not.toContain(NOTE_MAIL);
      expect(toasts[0].title).toBe(locale === "en" ? "Logged (not sent)" : "تم التسجيل (لم يُرسل)");
    }
  );
});
