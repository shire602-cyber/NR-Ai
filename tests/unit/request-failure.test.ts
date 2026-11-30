import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs helper shared with the e2e crawls
import { isIgnorableRequestFailure } from "../e2e/lib/request-failure.mjs";

describe("e2e requestfailed classifier", () => {
  it("ignores requests aborted by navigation, API calls included", () => {
    expect(isIgnorableRequestFailure("net::ERR_ABORTED")).toBe(true);
    expect(isIgnorableRequestFailure("NS_BINDING_ABORTED")).toBe(true);
  });

  it("keeps counting real network failures", () => {
    for (const reason of [
      "net::ERR_CONNECTION_REFUSED",
      "net::ERR_NAME_NOT_RESOLVED",
      "net::ERR_CONNECTION_RESET",
      "NS_ERROR_CONNECTION_REFUSED",
      "",
      undefined,
    ]) {
      expect(isIgnorableRequestFailure(reason)).toBe(false);
    }
  });
});
