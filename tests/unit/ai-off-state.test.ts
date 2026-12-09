// @vitest-environment jsdom
/**
 * T-514: the client's AI "off" and "limit" states follow the server's error code, not the HTTP
 * status. A 503 with no code (gateway, deploy) is "unavailable" and must not switch the
 * assistant off for the session.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { aiErrorState } from "../../client/src/lib/aiErrorState";
import { ApiError } from "../../client/src/lib/queryClient";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "c-1", company: { id: "c-1" }, isLoading: false }),
}));

describe("aiErrorState", () => {
  it("maps the error code to a state", () => {
    expect(aiErrorState(new ApiError("off", 503, { code: "AI_NOT_CONFIGURED" }))).toBe("off");
    expect(aiErrorState(new ApiError("limit", 429, { code: "AI_QUOTA_EXCEEDED" }))).toBe("limit");
    expect(aiErrorState(new ApiError("x", 502, { code: "AI_PROVIDER_UNAVAILABLE" }))).toBe(
      "unavailable"
    );
  });

  it("does not treat a 503 without the code as off", () => {
    expect(aiErrorState(new ApiError("Service Unavailable", 503))).toBe("unavailable");
    expect(aiErrorState(new ApiError("x", 503, { code: "SOMETHING_ELSE" }))).toBe("unavailable");
    expect(aiErrorState(new Error("network"))).toBe("unavailable");
    expect(aiErrorState(null)).toBe("unavailable");
  });
});

describe("AskPanel failure states", () => {
  let container: HTMLDivElement;
  let root: Root;
  let nlResponse: { status: number; body: unknown };

  const reply = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  beforeAll(async () => {
    const { loadLocale } = await import("../../client/src/lib/i18n");
    await loadLocale("en");
  });

  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : String(input);
        if (url.includes("/ai/status")) return reply(200, { configured: true });
        if (url.includes("/ai/nl-gateway")) return reply(nlResponse.status, nlResponse.body);
        return reply(200, {});
      })
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    window.localStorage.clear();
  });

  async function flush() {
    for (let i = 0; i < 8; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
  }

  async function askWith(status: number, body: unknown) {
    nlResponse = { status, body };
    const { queryClient } = await import("../../client/src/lib/queryClient");
    const { default: AskPanel } = await import("../../client/src/pages/assistant/AskPanel");
    queryClient.clear();
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(AskPanel))
      );
    });
    await flush();
    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="assistant-input"]')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(input, "What is revenue?");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-send"]')!.click();
    });
    await flush();
  }

  const unavailableNotice = () => container.querySelector('[data-testid="assistant-unavailable"]');
  const failed = () => container.querySelector('[data-testid="assistant-answer-failed"]');

  it("a 503 AI_NOT_CONFIGURED switches the assistant off", async () => {
    await askWith(503, { code: "AI_NOT_CONFIGURED", message: "off" });
    expect(unavailableNotice()).not.toBeNull();
  });

  it("a 503 with no code does not switch it off", async () => {
    await askWith(503, { message: "Service Unavailable" });
    expect(unavailableNotice()).toBeNull();
    expect(failed()?.textContent).toContain("could not be prepared");
  });

  it("a 429 AI_QUOTA_EXCEEDED shows the limit copy, not the off notice", async () => {
    await askWith(429, { code: "AI_QUOTA_EXCEEDED", message: "limit" });
    expect(unavailableNotice()).toBeNull();
    expect(failed()?.textContent).toContain("usage limit");
  });
});
