// T-709 / T-746: the pure decisions behind the HTTP-adapter recovery. The persistence and routes are
// covered by tests/db/t746-einvoice-http-recovery.test.ts; these run without a database so the
// high-risk branching is always exercised.
import { describe, expect, it } from "vitest";
import { interpretSubmitResult } from "../../server/services/einvoice/workflow";
import {
  documentSubmissionMetadata,
  submissionMayHaveLanded,
  withSubmissionPatch,
} from "../../server/services/einvoice/store";
import { EINVOICE_MAX_ATTEMPTS } from "../../server/services/einvoice-status";
import type { EInvoiceProviderResult } from "../../server/services/einvoice-provider";
import { linkEInvoiceBody, releaseEInvoiceBody } from "../../shared/validators/einvoice-recovery";

const now = new Date("2026-12-07T10:00:00Z");
const failed = (errorCode: string | null): EInvoiceProviderResult => ({
  providerMessageId: "",
  status: "failed",
  errorCode,
});
const conflict = (providerMessageId = ""): EInvoiceProviderResult => ({
  providerMessageId,
  status: "rejected",
  errorCode: "PROVIDER_CONFLICT",
});
const ctx = (over: Partial<Parameters<typeof interpretSubmitResult>[1]> = {}) => ({
  claimAmbiguous: false,
  tracksAmbiguity: true,
  attempt: 2,
  now,
  ...over,
});

describe("interpretSubmitResult (T-709)", () => {
  it("a 409 on a fresh send stays a rejection and never carries the id on", () => {
    const r = interpretSubmitResult(conflict("asp-1"), ctx());
    expect(r).toMatchObject({ status: "rejected", errorCode: "PROVIDER_CONFLICT" });
    expect(r.providerMessageId).toBe("");
  });

  it("a 409 after an ambiguous attempt that names the document is a submitted link", () => {
    const r = interpretSubmitResult(conflict("asp-1"), ctx({ claimAmbiguous: true }));
    expect(r).toMatchObject({ providerMessageId: "asp-1", status: "submitted" });
    expect(r.errorCode ?? null).toBeNull();
  });

  it("a 409 after an ambiguous attempt without an id holds the document for linking", () => {
    const r = interpretSubmitResult(conflict(), ctx({ claimAmbiguous: true }));
    expect(r).toMatchObject({ delivery: "needs_link", errorCode: "EINVOICE_NEEDS_LINK" });
  });

  it("the mock provider keeps its own behaviour: a 409-coded result is a plain rejection", () => {
    const r = interpretSubmitResult(
      conflict("asp-1"),
      ctx({ claimAmbiguous: true, tracksAmbiguity: false })
    );
    expect(r).toMatchObject({ status: "rejected", providerMessageId: "" });
  });

  it.each(["TRANSPORT_ERROR", "PROVIDER_AUTH", "PROVIDER_ENDPOINT", "PROVIDER_THROTTLED"])(
    "an ambiguous claim answered %s retries while retries remain, then needs a link",
    (code) => {
      const retry = interpretSubmitResult(failed(code), ctx({ claimAmbiguous: true }));
      expect(retry).toMatchObject({ delivery: "delivery_failed", errorCode: "TRANSPORT_ERROR" });
      const spent = interpretSubmitResult(
        failed(code),
        ctx({ claimAmbiguous: true, attempt: EINVOICE_MAX_ATTEMPTS })
      );
      expect(spent).toMatchObject({ delivery: "needs_link" });
    }
  );

  it("an ambiguous claim answered with a validation rejection is held, not rejected", () => {
    const r = interpretSubmitResult(
      { providerMessageId: "", status: "rejected", errorCode: null },
      ctx({ claimAmbiguous: true })
    );
    expect(r).toMatchObject({ delivery: "needs_link" });
  });

  it("a fresh claim: 5xx at the last attempt needs a link, 401 and 429 stay resendable", () => {
    const last = ctx({ attempt: EINVOICE_MAX_ATTEMPTS });
    expect(interpretSubmitResult(failed("TRANSPORT_ERROR"), last)).toMatchObject({
      delivery: "needs_link",
    });
    for (const code of ["PROVIDER_AUTH", "PROVIDER_ENDPOINT", "PROVIDER_THROTTLED"]) {
      const r = interpretSubmitResult(failed(code), last);
      expect(r).toMatchObject({ status: "failed", errorCode: code });
      expect(r.delivery).toBeUndefined();
    }
  });

  it("a fresh claim before the last attempt returns the failure for backoff", () => {
    const r = interpretSubmitResult(failed("TRANSPORT_ERROR"), ctx());
    expect(r).toMatchObject({ status: "failed", errorCode: "TRANSPORT_ERROR" });
  });

  it("a result with a document id is returned untouched", () => {
    const ok: EInvoiceProviderResult = { providerMessageId: "asp-2", status: "submitted" };
    expect(interpretSubmitResult(ok, ctx({ claimAmbiguous: true }))).toBe(ok);
  });
});

describe("sticky mayHaveLanded metadata", () => {
  const doc = (submission: Record<string, unknown>) =>
    ({ validation: { valid: true, submission } }) as never;

  it("reads the flag, the not-found counter and the previous id from the submission pin", () => {
    const pin = documentSubmissionMetadata(
      doc({
        environment: "sandbox",
        mayHaveLanded: true,
        notFoundPolls: 2,
        previousProviderMessageId: "asp-0",
      })
    );
    expect(pin).toMatchObject({
      mayHaveLanded: true,
      notFoundPolls: 2,
      previousProviderMessageId: "asp-0",
    });
    expect(submissionMayHaveLanded(doc({ environment: "sandbox", mayHaveLanded: true }))).toBe(
      true
    );
  });

  it("is false for older rows and for malformed values", () => {
    expect(submissionMayHaveLanded(doc({ environment: "sandbox" }))).toBe(false);
    expect(submissionMayHaveLanded(doc({ environment: "sandbox", mayHaveLanded: "true" }))).toBe(
      false
    );
    expect(submissionMayHaveLanded(undefined)).toBe(false);
    expect(
      documentSubmissionMetadata(doc({ environment: "sandbox", notFoundPolls: -3 }))?.notFoundPolls
    ).toBe(0);
  });

  it("withSubmissionPatch keeps the pin and validation, and only changes what it is given", () => {
    const base = doc({ environment: "sandbox", operationId: "op-1", mayHaveLanded: true });
    const next = withSubmissionPatch(base, { mayHaveLanded: false, notFoundPolls: 0 });
    expect(next).toMatchObject({
      valid: true,
      submission: { environment: "sandbox", operationId: "op-1", mayHaveLanded: false },
    });
    expect(submissionMayHaveLanded({ validation: next } as never)).toBe(false);
  });
});

describe("operator route bodies (T-746)", () => {
  it("link takes one trimmed id of 1 to 200 characters and nothing else", () => {
    expect(linkEInvoiceBody.parse({ providerMessageId: "  asp-1 " })).toEqual({
      providerMessageId: "asp-1",
    });
    expect(linkEInvoiceBody.safeParse({ providerMessageId: "   " }).success).toBe(false);
    expect(linkEInvoiceBody.safeParse({ providerMessageId: "x".repeat(201) }).success).toBe(false);
    expect(linkEInvoiceBody.safeParse({ providerMessageId: "a", extra: 1 }).success).toBe(false);
  });

  it("release needs the literal confirmation", () => {
    expect(releaseEInvoiceBody.safeParse({ confirmNotHeld: true }).success).toBe(true);
    expect(releaseEInvoiceBody.safeParse({ confirmNotHeld: false }).success).toBe(false);
    expect(releaseEInvoiceBody.safeParse({}).success).toBe(false);
    expect(releaseEInvoiceBody.safeParse({ confirmNotHeld: "true" }).success).toBe(false);
  });
});
