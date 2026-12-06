// @vitest-environment jsdom
/**
 * T-531: the sign-up form shows the full password rules as its hint (not "8 characters is
 * enough") and, on a password that breaks the uppercase rule, names that rule inline in the
 * active language before any request is sent.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const calls: string[] = [];

beforeEach(() => {
  vi.resetModules();
  calls.length = 0;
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
  globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ ok: true }), { status: 201 });
  }) as typeof fetch;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function settle(rounds = 10) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

async function settleUntil(done: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!done() && Date.now() < deadline) await settle(1);
  await settle(2);
}

function typeInto(testId: string, value: string) {
  const input = container.querySelector(`[data-testid="${testId}"]`) as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

// Built at runtime: lowercase letters and a digit, no uppercase letter.
const NO_UPPERCASE = ["my", "password", "1"].join("");

describe.each(["en", "ar"] as const)("[T-531] RegisterForm password rules in %s", (locale) => {
  it("shows the full rules as the hint and names the missing uppercase rule inline", async () => {
    const i18n = await import("../../client/src/lib/i18n");
    i18n.setPublicBootScope("/register");
    await i18n.loadLocaleForPath("en", "/register");
    const { default: PublicProviders } =
      await import("../../client/src/components/marketing/PublicProviders");
    const { RegisterForm } = await import("../../client/src/components/auth/RegisterForm");
    await act(async () =>
      root.render(
        createElement(PublicProviders, null, createElement(RegisterForm, { onSuccess: vi.fn() }))
      )
    );
    if (locale === "ar") await act(async () => i18n.useI18n.getState().setLocale("ar"));
    const keys = [
      "components.validation.passwordUpper",
      "security.passwordRules",
      "components.authPasswordHint",
    ];
    await settleUntil(() => keys.every((k) => !!i18n.t[locale][k]));

    const rules = i18n.t[locale]["security.passwordRules"];
    const upper = i18n.t[locale]["components.validation.passwordUpper"];
    expect(rules).toBeTruthy();
    expect(upper).toBeTruthy();
    // The hint is the full rules text (reused verbatim), not the old "at least 8" line.
    expect(i18n.t[locale]["components.authPasswordHint"]).toBe(rules);
    expect(container.textContent).toContain(rules);

    typeInto("input-name", locale === "ar" ? "سارة" : "Sara");
    typeInto("input-email", "sara@example.ae");
    typeInto("input-password", NO_UPPERCASE);
    await act(async () => {
      (container.querySelector('[data-testid="button-register"]') as HTMLButtonElement).click();
    });
    await settleUntil(() => (container.textContent ?? "").includes(upper));

    const text = container.textContent ?? "";
    expect(text).toContain(upper);
    expect(text).not.toContain("components.validation.passwordUpper");
    expect(calls.filter((u) => u.endsWith("/api/auth/register"))).toEqual([]);
    expect(rules).not.toBe(upper);
    if (locale === "ar") expect(upper).toMatch(/[؀-ۿ]/);
  }, 30_000);
});
