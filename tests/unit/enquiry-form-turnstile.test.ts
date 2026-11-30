// @vitest-environment jsdom
/**
 * T-042: with Turnstile live the enquiry form must render the shared widget and send
 * `captchaToken`; with it off it renders no widget and sends no token.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadLocale } from "../../client/src/lib/i18n";
import { EnquiryForm } from "../../client/src/components/marketing/phase/EnquiryForm";
import { submitEnquiry } from "../../client/src/components/marketing/phase/enquiry-submit";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cfg = vi.hoisted(() => ({ live: false }));
vi.mock("../../client/src/lib/securityApi", () => ({
  fetchSecurityConfig: async () => ({
    captcha: cfg.live ? { status: "live", siteKey: "site-key" } : { status: "disabled" },
  }),
  loadTurnstile: async () => undefined,
}));

beforeAll(async () => {
  await loadLocale("en");
});

let root: Root | null = null;
let node: HTMLDivElement | null = null;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  node?.remove();
  root = null;
  node = null;
  vi.unstubAllGlobals();
  delete (window as { turnstile?: unknown }).turnstile;
});

async function mount() {
  node = document.createElement("div");
  document.body.appendChild(node);
  root = createRoot(node);
  await act(async () => {
    root!.render(createElement(EnquiryForm, { tr: (t) => t[0], locale: "en" }));
  });
  await act(async () => {});
}

describe("enquiry form Turnstile", () => {
  it("renders no widget when the site key is not configured", async () => {
    cfg.live = false;
    await mount();
    expect(node!.querySelector('[data-testid="captcha-widget"]')).toBeNull();
  });

  it("renders the widget when live and posts the token it yields", async () => {
    cfg.live = true;
    let issue: (t: string) => void = () => undefined;
    (window as { turnstile?: unknown }).turnstile = {
      render: (_el: unknown, o: { callback: (t: string) => void }) => {
        issue = o.callback;
        return "w1";
      },
      remove: () => undefined,
    };
    const fetchMock = vi.fn(async (url: string) =>
      url === "/api/csrf-token"
        ? Response.json({ csrfToken: "c" })
        : Response.json({ received: true, reference: "ENQ-1" }, { status: 201 })
    );
    vi.stubGlobal("fetch", fetchMock);
    await mount();
    expect(node!.querySelector('[data-testid="captcha-widget"]')).not.toBeNull();
    await act(async () => issue("tok-xyz"));

    const set = (name: string, value: string) => {
      const el = node!.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
      el.value = value;
    };
    set("companyName", "Acme Trading LLC");
    set("contactName", "Sara Ali");
    set("email", "sara@acme.test");
    node!.querySelector<HTMLInputElement>('[name="consent"]')!.checked = true;
    await act(async () => {
      node!
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => {});
    const post = fetchMock.mock.calls.find((c) => c[0] === "/api/public/enquiries")!;
    expect(JSON.parse((post[1] as RequestInit).body as string).captchaToken).toBe("tok-xyz");
  });

  it.each([
    ["en", "We couldn’t verify that you are human"],
    ["ar", "تعذّر التحقق من أنك لست روبوتًا"],
  ] as const)(
    "shows the %s captcha message after CAPTCHA_FAILED and remounts the widget",
    async (loc, text) => {
      cfg.live = true;
      const renders: number[] = [];
      (window as { turnstile?: unknown }).turnstile = {
        render: (_el: unknown, o: { callback: (t: string) => void }) => {
          renders.push(1);
          o.callback("tok-" + renders.length);
          return "w" + renders.length;
        },
        remove: () => undefined,
      };
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
          url === "/api/csrf-token"
            ? Response.json({ csrfToken: "c" })
            : Response.json({ code: "CAPTCHA_FAILED" }, { status: 400 })
        )
      );
      node = document.createElement("div");
      document.body.appendChild(node);
      root = createRoot(node);
      const tr = (t: [string, string]) => (loc === "ar" ? t[1] : t[0]);
      await act(async () => {
        root!.render(createElement(EnquiryForm, { tr, locale: loc }));
      });
      await act(async () => {});
      expect(renders.length).toBe(1);
      const set = (name: string, value: string) => {
        node!.querySelector<HTMLInputElement>(`[name="${name}"]`)!.value = value;
      };
      set("companyName", "Acme Trading LLC");
      set("contactName", "Sara Ali");
      set("email", "sara@acme.test");
      node!.querySelector<HTMLInputElement>('[name="consent"]')!.checked = true;
      await act(async () => {
        node!
          .querySelector("form")!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      await act(async () => {});
      const alert = node!.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain(text);
      expect(renders.length).toBe(2);
    }
  );
});

describe("submitEnquiry captcha handling", () => {
  const fields = {
    companyName: "Acme Trading LLC",
    contactName: "Sara Ali",
    email: "sara@acme.test",
    jurisdiction: "",
    consent: true,
  };
  const ID = "11111111-1111-4111-8111-111111111111";

  it("omits captchaToken when none and maps CAPTCHA_FAILED", async () => {
    const f = vi.fn(async (url: string) =>
      url === "/api/csrf-token"
        ? Response.json({ csrfToken: "c" })
        : Response.json({ code: "CAPTCHA_FAILED" }, { status: 400 })
    ) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
    const out = await submitEnquiry(fields, { requestId: ID, language: "en", fetchImpl: f });
    expect(out).toEqual({ kind: "captcha" });
    const body = JSON.parse((f.mock.calls[1][1] as RequestInit).body as string);
    expect("captchaToken" in body).toBe(false);
  });
});
