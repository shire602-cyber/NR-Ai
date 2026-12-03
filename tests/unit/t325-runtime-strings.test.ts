import { act } from "react";
import { beforeAll, describe, expect, it } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import {
  deliveryNeedsCompanyMessage,
  deliveryTitleOrFallback,
  handoffGapsQueueAgainMessage,
  retryRequeuedFromDashboardMessage,
  syncedReportsLabel,
} from "../../client/src/lib/deliveryCopy";
import { translateNow } from "../../client/src/lib/i18n";

const LATIN = /[A-Za-z]/;

async function setLocale(locale: "en" | "ar") {
  await loadLocale(locale);
  act(() => useI18n.getState().setLocale(locale));
}

describe("T-325 runtime-built strings", () => {
  beforeAll(async () => {
    await loadLocale("en");
    await loadLocale("ar");
  });

  it("keeps English copy unchanged", async () => {
    await setLocale("en");
    expect(syncedReportsLabel(7)).toBe("7 synced reports");
    expect(deliveryNeedsCompanyMessage("queue")).toBe("Select a company before queuing delivery.");
    expect(deliveryNeedsCompanyMessage("retry")).toBe("Select a company before retrying delivery.");
    expect(deliveryNeedsCompanyMessage("update")).toBe(
      "Select a company before updating delivery."
    );
    expect(deliveryTitleOrFallback(undefined)).toBe("Report delivery");
    expect(retryRequeuedFromDashboardMessage("Pack")).toBe("Pack was requeued from Dashboard.");
    expect(translateNow("components.vwPasteFirst")).toBe("Paste at least one VAT row.");
  });

  it("renders the synced-reports badge in Arabic with no Latin letters", async () => {
    await setLocale("ar");
    const label = syncedReportsLabel(12);
    expect(label).toContain("12");
    expect(label).not.toMatch(LATIN);
  });

  it("returns the Arabic message for delivery actions without a company", async () => {
    await setLocale("ar");
    for (const action of ["update", "queue", "retry"] as const) {
      const message = deliveryNeedsCompanyMessage(action);
      expect(message).toMatch(/[\u0600-\u06FF]/);
      expect(message).not.toMatch(LATIN);
    }
    expect(deliveryTitleOrFallback(null)).toBe("تسليم التقرير");
    expect(retryRequeuedFromDashboardMessage("X")).toBe(
      "أُعيدت إضافة X إلى الطابور من لوحة المعلومات."
    );
    expect(handoffGapsQueueAgainMessage(undefined)).not.toMatch(LATIN);
  });

  it("localises the VAT workspace paste validation errors in Arabic", async () => {
    await setLocale("ar");
    for (const key of [
      "components.vwPasteFirst",
      "components.vwSelectFirst",
      "components.vwChooseRowFirst",
    ]) {
      const message = translateNow(key);
      expect(message).toMatch(/[\u0600-\u06FF]/);
      expect(message).not.toMatch(LATIN);
    }
  });
});
