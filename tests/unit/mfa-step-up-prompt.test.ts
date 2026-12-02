// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLocale, useI18n } from "@/lib/i18n";
import { apiRequest } from "@/lib/queryClient";
import { fetchWithStepUp } from "@/lib/mfa-step-up";
import { MfaStepUpDialog } from "@/components/MfaStepUpDialog";

vi.mock("@/lib/csrf", () => ({
  withCsrfHeader: async (_m: string, h: Record<string, string>) => ({
    ...h,
    "X-CSRF-Token": "csrf-test",
  }),
  clearCsrfToken: () => undefined,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const STEP_UP = { message: "Confirm", code: "MFA_STEP_UP_REQUIRED" };

let root: Root;
let container: HTMLDivElement;
let fetchMock: ReturnType<typeof vi.fn>;
let sensitiveCalls = 0;
let stepUpResponse: () => Response;

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(() => {
  useI18n.getState().setLocale("en");
  sensitiveCalls = 0;
  stepUpResponse = () => json(200, { mfaAt: 1 });
  fetchMock = vi.fn(async (url: string) => {
    if (String(url).endsWith("/api/auth/mfa/step-up")) return stepUpResponse();
    sensitiveCalls += 1;
    // Refused until a step-up has succeeded.
    const verified = fetchMock.mock.calls.some((c) => String(c[0]).endsWith("/mfa/step-up"));
    return verified && stepUpResponse().ok ? json(200, { ok: true }) : json(403, STEP_UP);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const mount = () => act(async () => root.render(createElement(MfaStepUpDialog)));
const dialogs = () => document.querySelectorAll('[data-testid="dialog-mfa-step-up"]');
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

async function typeCode(value: string) {
  const input = document.querySelector<HTMLInputElement>('[data-testid="input-mfa-step-up-code"]')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const click = (testId: string) =>
  act(async () => {
    document.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!.click();
  });

describe("T-250 MFA step-up prompt", () => {
  it("opens the dialog on MFA_STEP_UP_REQUIRED, posts the code and retries once", async () => {
    await mount();
    let result: unknown;
    const pending = apiRequest("POST", "/api/sensitive", { a: 1 }).then((r) => (result = r));
    await flush();
    expect(dialogs()).toHaveLength(1);

    await typeCode("123456");
    await click("button-mfa-step-up-verify");
    await pending;

    const stepUpCall = fetchMock.mock.calls.find((c) => String(c[0]).endsWith("/mfa/step-up"))!;
    expect(stepUpCall[1].method).toBe("POST");
    expect(JSON.parse(stepUpCall[1].body)).toEqual({ code: "123456" });
    expect(stepUpCall[1].headers["X-CSRF-Token"]).toBe("csrf-test");
    expect(sensitiveCalls).toBe(2);
    expect(result).toEqual({ ok: true });
    expect(dialogs()).toHaveLength(0);
  });

  it("rejects with the original error when the user cancels", async () => {
    await mount();
    const pending = apiRequest("POST", "/api/sensitive", {});
    const outcome = pending.then(
      () => null,
      (e) => e
    );
    await flush();
    await click("button-mfa-step-up-cancel");
    const err = await outcome;
    expect(err).toMatchObject({ status: 403, body: { code: "MFA_STEP_UP_REQUIRED" } });
    expect(sensitiveCalls).toBe(1);
  });

  it("shows the server message for a wrong code and the locked copy for 429", async () => {
    await mount();
    const pending = apiRequest("POST", "/api/sensitive", {}).catch(() => null);
    await flush();

    stepUpResponse = () => json(400, { message: "That code is not valid", code: "MFA_INVALID" });
    await typeCode("000000");
    await click("button-mfa-step-up-verify");
    expect(document.querySelector('[data-testid="text-mfa-step-up-error"]')?.textContent).toBe(
      "That code is not valid"
    );
    expect(dialogs()).toHaveLength(1);

    stepUpResponse = () => json(429, { message: "Too many", code: "ACCOUNT_LOCKED" });
    await click("button-mfa-step-up-verify");
    expect(document.querySelector('[data-testid="text-mfa-step-up-error"]')?.textContent).toContain(
      "Too many invalid codes"
    );

    await click("button-mfa-step-up-cancel");
    await pending;
  });

  it("T-251: a raw fetch download prompts on the refusal and retries once", async () => {
    await mount();
    let blob: Response | null = null;
    const pending = fetchWithStepUp(() => fetch("/api/backups/b1/download")).then(
      (r) => (blob = r)
    );
    await flush();
    expect(dialogs()).toHaveLength(1);
    await typeCode("123456");
    await click("button-mfa-step-up-verify");
    await pending;
    expect(blob!.status).toBe(200);
    expect(sensitiveCalls).toBe(2);
  });

  it("T-251: a cancelled prompt resolves null without a second download request", async () => {
    await mount();
    const pending = fetchWithStepUp(() => fetch("/api/backups/b1/download"));
    await flush();
    await click("button-mfa-step-up-cancel");
    expect(await pending).toBeNull();
    expect(sensitiveCalls).toBe(1);
  });

  it("T-254e: with no prompter registered fetchWithStepUp returns the original 403", async () => {
    const res = await fetchWithStepUp(() => fetch("/api/backups/b1/download"));
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
    expect((await res!.json()).code).toBe("MFA_STEP_UP_REQUIRED");
    expect(sensitiveCalls).toBe(1);
  });

  it("shares one dialog and one verification between concurrent requests", async () => {
    await mount();
    const a = apiRequest("POST", "/api/sensitive-a", {});
    const b = apiRequest("POST", "/api/sensitive-b", {});
    await flush();
    expect(dialogs()).toHaveLength(1);

    await typeCode("654321");
    await click("button-mfa-step-up-verify");
    await Promise.all([a, b]);

    const stepUps = fetchMock.mock.calls.filter((c) => String(c[0]).endsWith("/mfa/step-up"));
    expect(stepUps).toHaveLength(1);
    // two refusals plus one retry each
    expect(sensitiveCalls).toBe(4);
  });
});
