// @vitest-environment jsdom
/**
 * T-938: sign-in validates only that a password was typed. The server decides whether it is
 * right, so an existing short password is never rejected by a client-side length rule. Strength
 * rules stay on registration and reset-password.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import en from "../../client/src/locales/en/components.json";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

async function submit(password: string) {
  const i18n = await import("../../client/src/lib/i18n");
  await i18n.loadLocale("en");
  i18n.useI18n.setState({ locale: "en" });
  const fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify({ code: "INVALID_CREDENTIALS", message: "nope" }), {
        status: 401,
      })
  );
  vi.stubGlobal("fetch", fetchMock);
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
  if (password) typeInto("input-password", password);
  await act(async () => {
    (container.querySelector('[data-testid="button-login"]') as HTMLButtonElement).click();
  });
  await settle();
  const loginCalls = fetchMock.mock.calls.filter((c) =>
    String((c as unknown[])[0]).includes("/api/auth/login")
  );
  return { loginCalls, text: container.textContent ?? "" };
}

describe("sign-in password validation (T-938)", () => {
  vi.setConfig({ testTimeout: 40_000 });

  it("sends a short password to the server instead of rejecting it on length", async () => {
    const { loginCalls, text } = await submit("abc");
    expect(loginCalls).toHaveLength(1);
    expect(text).not.toContain("at least 6 characters");
  });

  it("an empty password is stopped client-side with the required message", async () => {
    const { loginCalls, text } = await submit("");
    expect(loginCalls).toHaveLength(0);
    expect(text).toContain(en["components.validation.required"]);
  });
});
