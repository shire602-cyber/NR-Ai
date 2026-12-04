import { describe, expect, it } from "vitest";
import { COMM_STATUS_KEYS, commStatusKey } from "../../client/src/pages/firm/commsStatus";
import en from "../../client/src/locales/en/clientsFirm.json";
import ar from "../../client/src/locales/ar/clientsFirm.json";

const STATUSES = ["queued", "sent", "delivered", "read", "failed"] as const;

describe("T-385 CommStatusBadge labels", () => {
  it.each(STATUSES)("%s has an English and an Arabic catalog label, not the raw status", (s) => {
    const key = commStatusKey(s);
    expect(key).toBe(COMM_STATUS_KEYS[s]);
    const enLabel = (en as Record<string, string>)[key];
    const arLabel = (ar as Record<string, string>)[key];
    expect(enLabel).toBeTruthy();
    expect(arLabel).toBeTruthy();
    expect(enLabel.toLowerCase()).not.toBe("queued_raw");
    expect(arLabel).not.toBe(enLabel);
    expect(arLabel).toMatch(/[\u0600-\u06FF]/);
  });

  it("an unknown status falls back to a catalog key", () => {
    const key = commStatusKey("logged");
    expect((en as Record<string, string>)[key]).toBeTruthy();
    expect((ar as Record<string, string>)[key]).toBeTruthy();
  });
});
