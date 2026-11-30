// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@/lib/securityApi", () => ({
  fetchSecurityConfig: vi.fn(async () => ({
    captcha: { provider: "turnstile", status: "live", siteKey: "site-key" },
    breachedPassword: { mode: "off" },
  })),
  loadTurnstile: vi.fn(async () => undefined),
}));

import { loadNamespaces, useI18n } from "@/lib/i18n";
import { TurnstileWidget } from "@/components/security/TurnstileWidget";

afterEach(() => {
  useI18n.setState({ locale: "en" });
  vi.unstubAllGlobals();
});

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

it("renders Turnstile in the active locale and re-renders on a language switch", async () => {
  await loadNamespaces("ar", ["security"]);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const render = vi.fn(
    (_el: HTMLElement, _opts: { language?: string }) => `w${render.mock.calls.length}`
  );
  const remove = vi.fn();
  (window as unknown as { turnstile: unknown }).turnstile = { render, remove };
  const onToken = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    useI18n.setState({ locale: "ar" });
    act(() => root.render(createElement(TurnstileWidget, { onToken })));
    await flush();
    expect(render).toHaveBeenCalledTimes(1);
    expect(render.mock.calls[0][1].language).toBe("ar");

    act(() => useI18n.getState().setLocale("en"));
    await flush();
    expect(remove).toHaveBeenCalledWith("w1");
    expect(onToken).toHaveBeenCalledWith(null);
    expect(render).toHaveBeenCalledTimes(2);
    expect(render.mock.calls[1][1].language).toBe("en");
  } finally {
    act(() => root.unmount());
    delete (window as unknown as { turnstile?: unknown }).turnstile;
  }
});
