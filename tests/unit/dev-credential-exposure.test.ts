import { afterEach, describe, expect, it, vi } from "vitest";
import { isDevCredentialExposureAllowed } from "../../server/config/env";

describe("T-522 isDevCredentialExposureAllowed", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(["production", "staging", "prod", "Development", "TEST", ""])(
    "denies NODE_ENV=%j",
    (value) => {
      vi.stubEnv("NODE_ENV", value);
      expect(isDevCredentialExposureAllowed()).toBe(false);
    }
  );

  it("denies an unset NODE_ENV", () => {
    vi.stubEnv("NODE_ENV", undefined);
    expect(process.env.NODE_ENV).toBeUndefined();
    expect(isDevCredentialExposureAllowed()).toBe(false);
  });

  it.each(["development", "test"])("allows NODE_ENV=%s", (value) => {
    vi.stubEnv("NODE_ENV", value);
    expect(isDevCredentialExposureAllowed()).toBe(true);
  });
});
