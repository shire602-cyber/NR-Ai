// @vitest-environment jsdom
/**
 * T-503: the widget reports its own failures (challenge error, expiry, script load failure) with
 * an inline alert and a retry that remounts it; submit is disabled while a CAPTCHA is required and
 * missing; when CAPTCHA is not live nothing renders and submit stays enabled.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cfg = vi.hoisted(() => ({ live: true, loadFails: 0 }));
vi.mock("../../client/src/lib/securityApi", () => ({
  fetchSecurityConfig: async () => ({
    captcha: cfg.live
      ? { provider: "turnstile", status: "live", siteKey: "site-key" }
      : { provider: "turnstile", status: "requires_external", siteKey: null },
    breachedPassword: { mode: "off" },
  }),
  loadTurnstile: async () => {
    if (cfg.loadFails > 0) {
      cfg.loadFails -= 1;
      throw new Error("Turnstile failed to load");
    }
  },
}));

type Opts = {
  callback: (t: string) => void;
  "error-callback": () => unknown;
  "expired-callback": () => void;
  "timeout-callback": () => void;
};
let container: HTMLDivElement;
let root: Root;
let render: ReturnType<typeof vi.fn>;
let remove: ReturnType<typeof vi.fn>;

beforeEach(() => {
  cfg.live = true;
  cfg.loadFails = 0;
  render = vi.fn((_el: HTMLElement, _o: Opts) => `w${render.mock.calls.length}`);
  remove = vi.fn();
  (window as unknown as { turnstile: unknown }).turnstile = { render, remove };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (window as unknown as { turnstile?: unknown }).turnstile;
});

async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  await act(async () => {});
}

async function mount() {
  const { CaptchaField } = await import("../../client/src/components/security/CaptchaField");
  const { useCaptchaGate } = await import("../../client/src/components/security/useCaptchaGate");
  function Harness() {
    const gate = useCaptchaGate();
    return createElement(
      "div",
      null,
      createElement(CaptchaField, { gate }),
      createElement("button", { "data-testid": "submit", disabled: gate.blocked }, "go"),
      createElement("span", { "data-testid": "token" }, gate.token ?? "")
    );
  }
  await act(async () => root.render(createElement(Harness)));
  await settle();
}

const q = (id: string) => container.querySelector(`[data-testid="${id}"]`);
const opts = (call: number) => render.mock.calls[call][1] as Opts;

async function use(locale: "en" | "ar") {
  const i18n = await import("../../client/src/lib/i18n");
  await i18n.loadLocale(locale);
  i18n.useI18n.setState({ locale });
  return i18n.t[locale];
}

describe.each(["en", "ar"] as const)("Turnstile failure states (%s)", (locale) => {
  it("error-callback shows the alert, disables submit, and retry remounts the widget", async () => {
    const copy = await use(locale);
    await mount();
    await act(async () => opts(0).callback("tok"));
    expect(q("token")!.textContent).toBe("tok");
    expect((q("submit") as HTMLButtonElement).disabled).toBe(false);

    await act(async () => opts(0)["error-callback"]());
    expect(q("token")!.textContent).toBe("");
    expect(q("captcha-problem")!.textContent).toContain(copy["security.captchaLoadFailed"]);
    expect((q("submit") as HTMLButtonElement).disabled).toBe(true);

    await act(async () => (q("button-captcha-retry") as HTMLButtonElement).click());
    await settle();
    expect(remove).toHaveBeenCalledWith("w1");
    expect(render).toHaveBeenCalledTimes(2);
    expect(q("captcha-problem")).toBeNull();
    await act(async () => opts(1).callback("tok-2"));
    expect((q("submit") as HTMLButtonElement).disabled).toBe(false);
  });

  it("expired and timeout callbacks show the expiry message", async () => {
    const copy = await use(locale);
    await mount();
    await act(async () => opts(0)["expired-callback"]());
    expect(q("captcha-problem")!.textContent).toContain(copy["security.captchaExpired"]);
    await act(async () => (q("button-captcha-retry") as HTMLButtonElement).click());
    await settle();
    await act(async () => opts(1)["timeout-callback"]());
    expect(q("captcha-problem")!.textContent).toContain(copy["security.captchaExpired"]);
    expect((q("submit") as HTMLButtonElement).disabled).toBe(true);
  });

  it("a rejected script load shows the alert and retry loads again", async () => {
    const copy = await use(locale);
    cfg.loadFails = 1;
    await mount();
    expect(render).not.toHaveBeenCalled();
    expect(q("captcha-problem")!.textContent).toContain(copy["security.captchaLoadFailed"]);
    expect(q("button-captcha-retry")!.textContent).toBe(copy["security.captchaRetry"]);
    expect((q("submit") as HTMLButtonElement).disabled).toBe(true);

    await act(async () => (q("button-captcha-retry") as HTMLButtonElement).click());
    await settle();
    expect(render).toHaveBeenCalledTimes(1);
    expect(q("captcha-problem")).toBeNull();
  });
});

describe("Turnstile not live", () => {
  it("renders nothing and leaves submit enabled", async () => {
    cfg.live = false;
    await mount();
    expect(q("captcha-widget")).toBeNull();
    expect(render).not.toHaveBeenCalled();
    expect((q("submit") as HTMLButtonElement).disabled).toBe(false);
  });
});
