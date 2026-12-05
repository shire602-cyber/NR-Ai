// @vitest-environment jsdom
/**
 * T-504: an invalid reset link or an expired verify link never dead-ends. The reset page offers
 * "Request a new link" (to /forgot-password) for a missing or rejected token; a signed-out visitor
 * on a dead verify link is told to sign in and gets a button to /login that returns them to the
 * security settings, where the (authenticated) resend lives.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { FAKE_PASSWORD } from "../fixtures/credentials/fake-credentials";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i++)
    await act(async () => await new Promise((r) => setTimeout(r, 20)));
}

async function mount(component: React.ComponentType) {
  const { hook } = memoryLocation({ path: "/" });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(Router, { hook }, createElement(component))
      )
    );
  });
  await settle();
}

const byId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);

beforeAll(async () => {
  await import("../../client/src/lib/zod-config");
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify({ message: "Invalid or expired token" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        })
    )
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

async function setLocale(locale: "en" | "ar") {
  const { useI18n } = await import("../../client/src/lib/i18n");
  act(() => useI18n.getState().setLocale(locale));
}

describe.each([
  ["en", "Request a new link"],
  ["ar", "طلب رابط جديد"],
] as const)("reset password dead ends (%s)", (locale, label) => {
  it("a missing token offers a new link", async () => {
    await setLocale(locale);
    window.history.replaceState(null, "", "/reset-password");
    const { default: Page } = await import("../../client/src/pages/ResetPassword");
    await mount(Page);
    const link = byId("link-request-new-reset");
    expect(link?.textContent).toBe(label);
    expect(link?.getAttribute("href")).toBe("/forgot-password");
  });

  it("a token the server rejects offers a new link", async () => {
    await setLocale(locale);
    window.history.replaceState(null, "", "/reset-password?token=" + "a".repeat(40));
    const { default: Page } = await import("../../client/src/pages/ResetPassword");
    await mount(Page);
    expect(byId("link-request-new-reset")).toBeNull();
    const set = (testId: string, value: string) => {
      const el = byId(testId) as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      act(() => {
        setter.call(el, value);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    set("input-password", FAKE_PASSWORD);
    set("input-confirm-password", FAKE_PASSWORD);
    await act(async () => {
      byId("button-reset-password")!.click();
    });
    await settle();
    const link = byId("link-request-new-reset");
    expect(link?.textContent).toBe(label);
    expect(link?.getAttribute("href")).toBe("/forgot-password");
  });
});

describe.each([
  ["en", "Sign in to request a new link"],
  ["ar", "سجّل الدخول لطلب رابط جديد"],
] as const)("verify email dead end, signed out (%s)", (locale, label) => {
  it("tells the visitor to sign in and returns them to security settings", async () => {
    await setLocale(locale);
    window.history.replaceState(null, "", "/verify-email?token=" + "b".repeat(40));
    const { VerifyEmailState } = await import("../../client/src/components/auth/VerifyEmailState");
    await mount(VerifyEmailState);
    expect(byId("button-verify-resend")).toBeNull();
    const button = byId("button-verify-sign-in");
    expect(button?.textContent).toBe(label);
    expect(button?.getAttribute("href")).toBe("/login?next=%2Fsettings%2Fsecurity");
  });
});
