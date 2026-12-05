// @vitest-environment jsdom
/**
 * T-517: a sign-in that fails on the network (fetch rejects with a TypeError) or with a non-JSON
 * body (a 502 HTML page) shows translated catalog copy, never the browser's "Failed to fetch" or
 * "Unexpected token <". A real JSON INVALID_CREDENTIALS body keeps its own mapped message.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import en from "../../client/src/locales/en/components.json";
import ar from "../../client/src/locales/ar/components.json";
import { FAKE_PASSWORD } from "../fixtures/credentials/fake-credentials";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const catalogs = { en, ar } as Record<"en" | "ar", Record<string, string>>;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, "", "/login");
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
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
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

async function signIn(locale: "en" | "ar", fetchImpl: () => Promise<Response>) {
  const i18n = await import("../../client/src/lib/i18n");
  await i18n.loadLocale(locale);
  i18n.useI18n.setState({ locale });
  vi.stubGlobal("fetch", vi.fn(fetchImpl));
  const { default: PublicProviders } =
    await import("../../client/src/components/marketing/PublicProviders");
  const { LoginForm } = await import("../../client/src/components/auth/LoginForm");
  await act(async () =>
    root.render(
      createElement(
        PublicProviders,
        null,
        createElement(Router, null, createElement(LoginForm, { onSuccess: vi.fn() }))
      )
    )
  );
  await settle();
  typeInto("input-email", "sara@example.ae");
  typeInto("input-password", FAKE_PASSWORD);
  await act(async () => {
    (container.querySelector('[data-testid="button-login"]') as HTMLButtonElement).click();
  });
  await settle();
  return container.querySelector('[data-testid="login-error"]')?.textContent ?? "";
}

describe.each(["en", "ar"] as const)("sign-in failure copy (%s)", (locale) => {
  vi.setConfig({ testTimeout: 40_000 });
  const cat = catalogs[locale];

  it("a dropped connection shows the network copy, not 'Failed to fetch'", async () => {
    const text = await signIn(locale, async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(text).toContain(cat["components.authNetworkError"]);
    expect(text).not.toContain("Failed to fetch");
  });

  it("a 502 with an HTML body shows the network copy, not 'Unexpected token'", async () => {
    const text = await signIn(
      locale,
      async () => new Response("<html><body>Bad gateway</body></html>", { status: 502 })
    );
    expect(text).toContain(cat["components.authLoginFailed"]);
    expect(text).not.toContain("Unexpected token");
    expect(text).not.toContain("<html");
  });

  it("a 401 INVALID_CREDENTIALS body keeps the mapped credentials copy", async () => {
    const text = await signIn(
      locale,
      async () =>
        new Response(JSON.stringify({ code: "INVALID_CREDENTIALS", message: "nope" }), {
          status: 401,
        })
    );
    expect(text).toContain(cat["components.authInvalidCredentials"]);
    expect(text).not.toContain("Failed to fetch");
    expect(text).not.toContain("Unexpected token");
  });
});
