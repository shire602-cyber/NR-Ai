// T-645: only real business rejections (400/409/422) reject an invoice. Auth, endpoint, server
// and transport problems are retryable "failed" results with a code naming the cause, and a failed
// poll must never move a submitted invoice.
import { describe, it, expect } from "vitest";
import { HttpEInvoiceProvider } from "../../server/services/einvoice-provider-http";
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

const retryable: Array<[string, unknown, string]> = [
  ["401", respond(401), "PROVIDER_AUTH"],
  ["403", respond(403), "PROVIDER_AUTH"],
  ["404", respond(404), "PROVIDER_ENDPOINT"],
  ["405", respond(405), "PROVIDER_ENDPOINT"],
  ["402", respond(402), "PROVIDER_ENDPOINT"],
  ["413", respond(413), "PROVIDER_ENDPOINT"],
  ["408", respond(408), "TRANSPORT_ERROR"],
  ["429", respond(429), "TRANSPORT_ERROR"],
  ["503", respond(503), "TRANSPORT_ERROR"],
  ["network error", networkError, "TRANSPORT_ERROR"],
  ["timeout", timeout, "TRANSPORT_ERROR"],
];

describe("HTTP ASP adapter error classification (T-645)", () => {
  for (const [name, f, code] of retryable) {
    it(`submit: ${name} is failed/${code}, never rejected`, async () => {
      const r = await provider(f).submit(submission);
      expect(r.status).toBe("failed");
      expect(r.errorCode).toBe(code);
    });
    it(`getStatus: ${name} is failed/${code}`, async () => {
      const r = await provider(f).getStatus("doc-1");
      expect(r.status).toBe("failed");
      expect(r.errorCode).toBe(code);
    });
  }

  for (const status of [400, 409, 422]) {
    it(`submit: ${status} is a business rejection`, async () => {
      const r = await provider(respond(status)).submit(submission);
      expect(r.status).toBe("rejected");
      expect(r.errorCode ?? null).toBeNull();
    });
  }

  it("submit: only a 409 carries the conflict flag (T-709)", async () => {
    expect((await provider(respond(409)).submit(submission)).conflict).toBe(true);
    for (const status of [400, 422, 503]) {
      expect((await provider(respond(status)).submit(submission)).conflict, String(status)).toBe(
        undefined
      );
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
});
