import { describe, expect, it, vi } from "vitest";
import {
  submitEnquiry,
  validateEnquiry,
} from "../../client/src/components/marketing/phase/enquiry-submit";

const fields = {
  companyName: "Acme Trading LLC",
  contactName: "Sara Ali",
  email: "sara@acme.test",
  jurisdiction: "Dubai",
  consent: true,
};
const ID = "11111111-1111-4111-8111-111111111111";

function mockFetch(post: Response) {
  return vi.fn(async (url: string) =>
    url === "/api/csrf-token" ? Response.json({ csrfToken: "tok-1" }) : post
  ) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

describe("enquiry form submission", () => {
  it("fetches a CSRF token then posts requestId, header, honeypot and consent", async () => {
    const f = mockFetch(Response.json({ received: true, reference: "ENQ-ABC" }, { status: 201 }));
    const out = await submitEnquiry(fields, { requestId: ID, language: "ar", fetchImpl: f });
    expect(out).toEqual({ kind: "success", reference: "ENQ-ABC" });
    const calls = (f as unknown as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0][0]).toBe("/api/csrf-token");
    const [url, init] = calls[1];
    expect(url).toBe("/api/public/enquiries");
    expect(init.method).toBe("POST");
    expect(init.headers["X-CSRF-Token"]).toBe("tok-1");
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({
      requestId: ID,
      companyName: "Acme Trading LLC",
      contactName: "Sara Ali",
      email: "sara@acme.test",
      jurisdiction: "Dubai",
      language: "ar",
      marketingConsent: true,
      website: "",
    });
  });

  it("maps 429 to rate-limited with Retry-After", async () => {
    const f = mockFetch(new Response("{}", { status: 429, headers: { "Retry-After": "120" } }));
    expect(await submitEnquiry(fields, { requestId: ID, language: "en", fetchImpl: f })).toEqual({
      kind: "rate-limited",
      retryAfterSeconds: 120,
    });
  });

  it("maps a server 400 VALIDATION_ERROR to field names", async () => {
    const f = mockFetch(
      Response.json({ code: "VALIDATION_ERROR", fields: { email: ["bad"] } }, { status: 400 })
    );
    expect(await submitEnquiry(fields, { requestId: ID, language: "en", fetchImpl: f })).toEqual({
      kind: "validation",
      fields: ["email"],
    });
  });

  it("returns error when the CSRF fetch or network fails", async () => {
    const bad = vi.fn(async () => new Response("", { status: 500 })) as unknown as typeof fetch;
    expect(await submitEnquiry(fields, { requestId: ID, language: "en", fetchImpl: bad })).toEqual({
      kind: "error",
    });
    const boom = vi.fn(async () => {
      throw new Error("net");
    }) as unknown as typeof fetch;
    expect(
      (await submitEnquiry(fields, { requestId: ID, language: "en", fetchImpl: boom })).kind
    ).toBe("error");
  });

  it("validates client-side before any request", () => {
    expect(validateEnquiry(fields)).toEqual([]);
    expect(validateEnquiry({ ...fields, companyName: "A", email: "nope", consent: false })).toEqual(
      ["companyName", "email", "consent"]
    );
  });
});
