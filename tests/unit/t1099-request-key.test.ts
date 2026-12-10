// T-1099: the form's repeat-save key. One key per form attempt (same key on every retry), a new key
// once released; apiRequest sends it on the first try and on the retries after a session refresh or
// a stale CSRF token; both refusal codes have English and Arabic copy.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import enForms from "../../client/src/locales/en/forms.json";
import arForms from "../../client/src/locales/ar/forms.json";
import {
  isRequestKeyRefusal,
  keyedRequest,
  releaseRequestKey,
  requestKeyHeaders,
  takeReplayed,
} from "../../client/src/lib/request-key";
import { ApiError } from "../../client/src/lib/queryClient";

const refreshSession = vi.hoisted(() => vi.fn());
vi.mock("../../client/src/lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../client/src/lib/auth")>()),
  refreshSession,
}));

import { apiRequest } from "../../client/src/lib/queryClient";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("request key scope", () => {
  it("returns the same key until released, then a new one", () => {
    const first = requestKeyHeaders("t1099-a")["Idempotency-Key"];
    expect(first).toMatch(/^req-[A-Za-z0-9-]{8,}$/);
    expect(requestKeyHeaders("t1099-a")["Idempotency-Key"]).toBe(first);
    releaseRequestKey("t1099-a");
    expect(requestKeyHeaders("t1099-a")["Idempotency-Key"]).not.toBe(first);
  });

  it("keeps separate keys per form", () => {
    expect(requestKeyHeaders("t1099-b")["Idempotency-Key"]).not.toBe(
      requestKeyHeaders("t1099-c")["Idempotency-Key"]
    );
  });

  it("fits what the server accepts: 8-128 characters of letters, digits, _ and -", () => {
    for (let i = 0; i < 20; i++) {
      releaseRequestKey("t1099-d");
      expect(requestKeyHeaders("t1099-d")["Idempotency-Key"]).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    }
  });
});

describe("apiRequest sends the key on every try", () => {
  beforeEach(() => {
    refreshSession.mockReset();
    vi.stubGlobal("localStorage", {
      getItem: vi.fn(() => "1"),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const keyOf = (call: unknown[]) =>
    new Headers((call[1] as RequestInit).headers as HeadersInit).get("Idempotency-Key");

  it("sends it again on the retry after a 401 session refresh", async () => {
    refreshSession.mockResolvedValue(true);
    const fetchMock = vi.fn();
    fetchMock.mockImplementation(async (url: unknown) => {
      if (String(url).includes("csrf")) return json({ csrfToken: "t" });
      const posts = fetchMock.mock.calls.filter((c) => !String(c[0]).includes("csrf")).length;
      return posts === 1 ? json({ message: "expired" }, 401) : json({ ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    const headers = requestKeyHeaders("t1099-e");
    await apiRequest("POST", "/api/companies/c1/cash-sales", { a: 1 }, headers);
    const sends = fetchMock.mock.calls.filter((c) => !String(c[0]).includes("csrf"));
    expect(sends).toHaveLength(2);
    expect(keyOf(sends[0])).toBe(headers["Idempotency-Key"]);
    expect(keyOf(sends[1])).toBe(headers["Idempotency-Key"]);
  });

  it("sends it again on the retry after a stale CSRF token", async () => {
    let sent = 0;
    const fetchMock = vi.fn(async (url: unknown) => {
      if (String(url).includes("csrf")) return json({ csrfToken: "t" });
      sent++;
      return sent === 1 ? json({ message: "bad", code: "CSRF_INVALID" }, 403) : json({ ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    const headers = requestKeyHeaders("t1099-f");
    await apiRequest("POST", "/api/companies/c1/cash-sales", { a: 1 }, headers);
    const sends = fetchMock.mock.calls.filter((c) => !String(c[0]).includes("csrf"));
    expect(sends.length).toBeGreaterThanOrEqual(2);
    for (const c of sends) expect(keyOf(c)).toBe(headers["Idempotency-Key"]);
  });
});

describe("refusal copy", () => {
  it.each(["REQUEST_KEY_REUSED", "REQUEST_RESULT_GONE"])(
    "%s has English and Arabic text",
    (code) => {
      const k = `forms.serverErrors.${code}`;
      expect((enForms as Record<string, string>)[k]).toMatch(/check the list/i);
      expect((arForms as Record<string, string>)[k]).toMatch(/[؀-ۿ]/);
    }
  );
});

describe("replay and refusal detection", () => {
  beforeEach(() =>
    vi.stubGlobal("localStorage", {
      getItem: vi.fn(() => "1"),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    })
  );
  afterEach(() => vi.unstubAllGlobals());

  it("notes a replayed answer once, and a fresh answer clears it", async () => {
    const answer = (replayed: boolean) =>
      new Response(JSON.stringify({ ok: true }), {
        status: 201,
        headers: {
          "content-type": "application/json",
          ...(replayed ? { "Idempotent-Replayed": "true" } : {}),
        },
      });
    const fetchMock = vi.fn(async (url: unknown) =>
      String(url).includes("csrf") ? json({ csrfToken: "t" }) : answer(true)
    );
    vi.stubGlobal("fetch", fetchMock);
    await keyedRequest("POST", "/api/companies/c1/cash-sales", { a: 1 }, "t1099-g");
    expect(takeReplayed("t1099-g")).toBe(true);
    expect(takeReplayed("t1099-g")).toBe(false);
    fetchMock.mockImplementation(async (url: unknown) =>
      String(url).includes("csrf") ? json({ csrfToken: "t" }) : answer(false)
    );
    await keyedRequest("POST", "/api/companies/c1/cash-sales", { a: 1 }, "t1099-g");
    expect(takeReplayed("t1099-g")).toBe(false);
  });

  it("recognises only the two refusal codes", () => {
    expect(isRequestKeyRefusal(new ApiError("x", 409, { code: "REQUEST_KEY_REUSED" }))).toBe(true);
    expect(isRequestKeyRefusal(new ApiError("x", 409, { code: "REQUEST_RESULT_GONE" }))).toBe(true);
    expect(isRequestKeyRefusal(new ApiError("x", 409, { code: "OTHER" }))).toBe(false);
    expect(isRequestKeyRefusal(new ApiError("x", 400, { code: "REQUEST_KEY_REUSED" }))).toBe(false);
    expect(isRequestKeyRefusal(new TypeError("x"))).toBe(false);
  });
});
