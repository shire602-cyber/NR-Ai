// @vitest-environment jsdom
/**
 * T-503: Turnstile tokens are single use. After a failed register / forgot-password submit the
 * widget must be removed and rendered again (fresh token), and the submit button stays disabled
 * until the new token arrives. Behaviour test with a mocked security config and window.turnstile.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FAKE_PASSWORD } from "../fixtures/credentials/fake-credentials";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../../client/src/lib/securityApi", () => ({
  fetchSecurityConfig: async () => ({
    captcha: { provider: "turnstile", status: "live", siteKey: "site-key" },
    breachedPassword: { mode: "off" },
  }),
  loadTurnstile: async () => undefined,
}));

type RenderOpts = { callback: (t: string) => void };
let container: HTMLDivElement;
let root: Root;
let render: ReturnType<typeof vi.fn>;
let remove: ReturnType<typeof vi.fn>;
let posts: { url: string; body: Record<string, unknown> }[];

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, "", "/register");
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  render = vi.fn((_el: HTMLElement, _o: RenderOpts) => `w${render.mock.calls.length}`);
  remove = vi.fn();
  (window as unknown as { turnstile: unknown }).turnstile = { render, remove };
  posts = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = String(url);
      if (init?.body) posts.push({ url: u, body: JSON.parse(String(init.body)) });
      // Every submit fails with a 400 (e.g. breached password): the token is spent.
      return new Response(JSON.stringify({ message: "rejected" }), { status: 400 });
    })
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (window as unknown as { turnstile?: unknown }).turnstile;
  vi.unstubAllGlobals();
});

async function settle(rounds = 5) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  }
}

function typeInto(testId: string, value: string) {
  const input = container.querySelector(`[data-testid="${testId}"]`) as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const submitButton = (testId: string) =>
  container.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement;

async function issueToken(call: number, token: string) {
  await act(async () => (render.mock.calls[call][1] as RenderOpts).callback(token));
}

async function prepare(locale: "en" | "ar") {
  const i18n = await import("../../client/src/lib/i18n");
  await i18n.loadLocale(locale);
  i18n.useI18n.setState({ locale });
}

async function mountRegister() {
  const { default: PublicProviders } =
    await import("../../client/src/components/marketing/PublicProviders");
  const { RegisterForm } = await import("../../client/src/components/auth/RegisterForm");
  const { CaptchaField } = await import("../../client/src/components/security/CaptchaField");
  const { useCaptchaGate } = await import("../../client/src/components/security/useCaptchaGate");
  // The same wiring pages/Register.tsx uses.
  function Harness() {
    const gate = useCaptchaGate();
    return createElement(RegisterForm, {
      onSuccess: vi.fn(),
      captchaToken: gate.token,
      captchaBlocked: gate.blocked,
      onCaptchaReset: gate.reset,
      captcha: createElement(CaptchaField, { gate }),
    });
  }
  await act(async () => root.render(createElement(PublicProviders, null, createElement(Harness))));
  await settle();
}

async function mountForgot() {
  const { default: ForgotPassword } = await import("../../client/src/pages/ForgotPassword");
  const { Router } = await import("wouter");
  await act(async () => root.render(createElement(Router, null, createElement(ForgotPassword))));
  await settle();
}

describe.each(["en", "ar"] as const)("Turnstile retry after a failed submit (%s)", (locale) => {
  vi.setConfig({ testTimeout: 40_000 });
  it("register: a 400 clears the token and remounts the widget; submit waits for a fresh token", async () => {
    await prepare(locale);
    await mountRegister();
    expect(render).toHaveBeenCalledTimes(1);
    // Required but unsolved: submit is disabled.
    expect(submitButton("button-register").disabled).toBe(true);
    await issueToken(0, "tok-1");
    expect(submitButton("button-register").disabled).toBe(false);

    typeInto("input-name", "Sara Ali");
    typeInto("input-email", "sara@example.ae");
    typeInto("input-password", FAKE_PASSWORD);
    await act(async () => submitButton("button-register").click());
    await settle();

    const first = posts.find((p) => p.url.endsWith("/api/auth/register"));
    expect(first?.body.captchaToken).toBe("tok-1");
    expect(remove).toHaveBeenCalledWith("w1");
    expect(render).toHaveBeenCalledTimes(2);
    expect(submitButton("button-register").disabled).toBe(true);

    await issueToken(1, "tok-2");
    expect(submitButton("button-register").disabled).toBe(false);
    await act(async () => submitButton("button-register").click());
    await settle();
    const registers = posts.filter((p) => p.url.endsWith("/api/auth/register"));
    expect(registers).toHaveLength(2);
    expect(registers[1].body.captchaToken).toBe("tok-2");
  });

  it("forgot password: a non-OK response clears the token and remounts the widget", async () => {
    await prepare(locale);
    await mountForgot();
    expect(render).toHaveBeenCalledTimes(1);
    expect(submitButton("button-send-reset").disabled).toBe(true);
    await issueToken(0, "tok-1");
    expect(submitButton("button-send-reset").disabled).toBe(false);

    typeInto("input-email", "owner@example.com");
    await act(async () => submitButton("button-send-reset").click());
    await settle();

    expect(posts[0].body.captchaToken).toBe("tok-1");
    expect(remove).toHaveBeenCalledWith("w1");
    expect(render).toHaveBeenCalledTimes(2);
    expect(submitButton("button-send-reset").disabled).toBe(true);

    await issueToken(1, "tok-2");
    await act(async () => submitButton("button-send-reset").click());
    await settle();
    expect(posts).toHaveLength(2);
    expect(posts[1].body.captchaToken).toBe("tok-2");
  });
});
