import { expect, it } from "vitest";
import { requiresNewDocument } from "../../server/services/einvoice/tracks";

// T-190: legacy final-invalid rows of a provider removed from the build still need a credit note
// and a new invoice; A-Cube and unrelated codes do not.
it("requires a new document for a final-invalid code of an unregistered provider", () => {
  expect(
    requiresNewDocument({ provider: "complyance", lastErrorCode: "COMPLYANCE_FINAL_INVALID" })
  ).toBe(true);
  expect(requiresNewDocument({ provider: "gone", lastErrorCode: "GONE_FINAL_INVALID" })).toBe(true);
});

it("does not require one for registered providers or other codes", () => {
  expect(requiresNewDocument({ provider: "acube", lastErrorCode: "X_FINAL_INVALID" })).toBe(false);
  expect(requiresNewDocument({ provider: "mock", lastErrorCode: "X_FINAL_INVALID" })).toBe(false);
  expect(
    requiresNewDocument({ provider: "complyance", lastErrorCode: "EINVOICE_DELIVERY_FAILED" })
  ).toBe(false);
  expect(requiresNewDocument(null)).toBe(false);
  expect(requiresNewDocument({ provider: null, lastErrorCode: "X_FINAL_INVALID" })).toBe(false);
});
