// T-645: only real business rejections (400/409/422) reject an invoice. Auth, endpoint, server
// and transport problems are retryable "failed" results with a code naming the cause, and a failed
// poll must never move a submitted invoice.
// T-709: 408/429 are "not processed" (PROVIDER_THROTTLED, never ambiguous); a 409 carries
// PROVIDER_CONFLICT (and the id its body names) for the workflow to interpret; a poll 404/410 is
// PROVIDER_DOCUMENT_NOT_FOUND.
import { describe, it, expect } from "vitest";
import { HttpEInvoiceProvider, httpErrorCode } from "../../server/services/einvoice-provider-http";
import { refreshEInvoiceStatus } from "../../server/services/einvoice-submit.service";

const env = {
  EINVOICE_ASP_BASE_URL: "https://asp.example.ae/v1",
  EINVOICE_ASP_API_KEY: "k",
} as unknown as NodeJS.ProcessEnv;

const submission = {
  invoiceId: "inv-1",
  invoiceNumber: "INV-1",
  uuid: "u-1",
  xml: "<Invoice/>",
};

function provider(fetchImpl: unknown) {
  return new HttpEInvoiceProvider(env, { fetch: fetchImpl as typeof fetch });
}
const respond = (status: number, body: unknown = { message: "x" }) =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown;
const networkError = (async () => {
  throw new Error("ECONNRESET");
}) as unknown;
const timeout = (async () => {
  throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
}) as unknown;

// [name, response, code on submit, code on poll]
const retryable: Array<[string, unknown, string, string]> = [
  ["401", respond(401), "PROVIDER_AUTH", "PROVIDER_AUTH"],
  ["403", respond(403), "PROVIDER_AUTH", "PROVIDER_AUTH"],
  ["404", respond(404), "PROVIDER_ENDPOINT", "PROVIDER_DOCUMENT_NOT_FOUND"],
  ["410", respond(410), "PROVIDER_ENDPOINT", "PROVIDER_DOCUMENT_NOT_FOUND"],
  ["405", respond(405), "PROVIDER_ENDPOINT", "PROVIDER_ENDPOINT"],
  ["402", respond(402), "PROVIDER_ENDPOINT", "PROVIDER_ENDPOINT"],
  ["413", respond(413), "PROVIDER_ENDPOINT", "PROVIDER_ENDPOINT"],
  ["408", respond(408), "PROVIDER_THROTTLED", "PROVIDER_THROTTLED"],
  ["429", respond(429), "PROVIDER_THROTTLED", "PROVIDER_THROTTLED"],
  ["503", respond(503), "TRANSPORT_ERROR", "TRANSPORT_ERROR"],
  ["network error", networkError, "TRANSPORT_ERROR", "TRANSPORT_ERROR"],
  ["timeout", timeout, "TRANSPORT_ERROR", "TRANSPORT_ERROR"],
];

describe("HTTP ASP adapter error classification (T-645, T-709)", () => {
  it.each([
    [401, "PROVIDER_AUTH"],
    [403, "PROVIDER_AUTH"],
    [408, "PROVIDER_THROTTLED"],
    [429, "PROVIDER_THROTTLED"],
    [404, "PROVIDER_ENDPOINT"],
    [410, "PROVIDER_ENDPOINT"],
    [402, "PROVIDER_ENDPOINT"],
    [500, "TRANSPORT_ERROR"],
    [502, "TRANSPORT_ERROR"],
    [504, "TRANSPORT_ERROR"],
  ])("httpErrorCode(%i) is %s", (status, code) => {
    expect(httpErrorCode(status)).toBe(code);
  });

  for (const [name, f, submitCode, pollCode] of retryable) {
    it(`submit: ${name} is failed/${submitCode}, never rejected`, async () => {
      const r = await provider(f).submit(submission);
      expect(r.status).toBe("failed");
      expect(r.errorCode).toBe(submitCode);
    });
    it(`getStatus: ${name} is failed/${pollCode}`, async () => {
      const r = await provider(f).getStatus("doc-1");
      expect(r.status).toBe("failed");
      expect(r.errorCode).toBe(pollCode);
    });
  }

  for (const status of [400, 422]) {
    it(`submit: ${status} is a business rejection`, async () => {
      const r = await provider(respond(status)).submit(submission);
      expect(r.status).toBe("rejected");
      expect(r.errorCode ?? null).toBeNull();
    });
  }

  it("submit: a 409 without an id is a rejection coded PROVIDER_CONFLICT with no id", async () => {
    const r = await provider(respond(409, { message: "duplicate" })).submit(submission);
    expect(r.status).toBe("rejected");
    expect(r.errorCode).toBe("PROVIDER_CONFLICT");
    expect(r.providerMessageId).toBe("");
  });

  it("submit: a 409 whose body names the document carries that id", async () => {
    const r = await provider(respond(409, { message: "duplicate", id: "asp-77" })).submit(
      submission
    );
    expect(r.status).toBe("rejected");
    expect(r.errorCode).toBe("PROVIDER_CONFLICT");
    expect(r.providerMessageId).toBe("asp-77");
  });

  it("submit: an id in an auth, throttle or 5xx error body is never reported as a document id", async () => {
    for (const status of [401, 429, 500]) {
      const r = await provider(respond(status, { id: "err-1", message: "no" })).submit(submission);
      expect(r.providerMessageId, String(status)).toBe("");
      expect(r.status).toBe("failed");
    }
  });

  it("getStatus: a 422 poll still yields a transient code, not a verdict on the document", async () => {
    const r = await provider(respond(422)).getStatus("doc-1");
    expect(r.status).toBe("failed");
    expect(r.errorCode).toBe("PROVIDER_ENDPOINT");
  });

  it("an outage during a status refresh keeps the invoice status", async () => {
    for (const [name, f] of retryable) {
      const out = await refreshEInvoiceStatus({
        invoice: {
          einvoiceStatus: "submitted",
          einvoiceProviderMessageId: "doc-1",
        } as never,
        provider: provider(f),
      });
      expect(out.ok, name).toBe(false);
      if (!out.ok) expect(out.code).toBe("EINVOICE_PROVIDER_UNAVAILABLE");
    }
  });

  it("verifyDocument proves a document only when the body names the id with a live status", async () => {
    const verify = (body: unknown, status = 200) =>
      provider(respond(status, body)).verifyDocument("doc-1");
    expect(await verify({ id: "doc-1", status: "accepted" })).toMatchObject({
      providerMessageId: "doc-1",
      status: "accepted",
    });
    expect(await verify({ id: "doc-1", status: "queued" })).not.toBeNull();
    expect(await verify({})).toBeNull();
    expect(await verify({ status: "accepted" })).toBeNull();
    expect(await verify({ id: "doc-2", status: "accepted" })).toBeNull();
    expect(await verify({ id: "doc-1", status: "gibberish" })).toBeNull();
    expect(await verify({ id: "doc-1", status: "failed" })).toBeNull();
    expect(await verify({ id: "doc-1", status: "rejected" })).toBeNull();
    expect(await verify({ id: "doc-1" })).toBeNull();
    expect(await verify({ id: "doc-1", status: "accepted" }, 404)).toBeNull();
    expect(await provider(networkError).verifyDocument("doc-1")).toBeNull();
  });

  it("only a 404/410 poll is flagged providerNotFound; other outages are not", async () => {
    for (const [name, f, , pollCode] of retryable) {
      const out = await refreshEInvoiceStatus({
        invoice: { einvoiceStatus: "submitted", einvoiceProviderMessageId: "doc-1" } as never,
        provider: provider(f),
      });
      expect(!out.ok && out.providerNotFound === true, name).toBe(
        pollCode === "PROVIDER_DOCUMENT_NOT_FOUND"
      );
    }
  });
});
