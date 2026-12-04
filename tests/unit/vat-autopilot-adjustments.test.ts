import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DERIVED_BOX_KEYS } from "../../server/tax/vat-boxes";
import {
  isAdjustableVat201BoxKey,
  VAT201_BOX_KEYS,
} from "../../server/services/vat-autopilot.service";

const load = (lang: string) =>
  JSON.parse(readFileSync(`client/src/locales/${lang}/compliance.json`, "utf8")) as Record<
    string,
    string
  >;

describe("autopilot VAT adjustment notes", () => {
  it("hint copy no longer claims amounts are applied to the boxes (en + ar)", () => {
    const en = load("en");
    expect(en["compliance.autopilotAdjustHint"]).not.toMatch(/applied on top/i);
    expect(en["compliance.autopilotAdjustHint"]).toMatch(/does not change/i);
    expect(en["compliance.autopilotAdjustmentSavedBody"]).toMatch(/unchanged/i);
    const ar = load("ar");
    expect(ar["compliance.autopilotAdjustHint"]).not.toContain("تُطبَّق");
    expect(ar["compliance.autopilotAdjustHint"]).toContain("لا تغيّر");
  });

  it("rejects derived boxes and accepts input boxes", () => {
    expect(isAdjustableVat201BoxKey("box14PayableTax")).toBe(false);
    for (const k of DERIVED_BOX_KEYS) expect(isAdjustableVat201BoxKey(k)).toBe(false);
    expect(isAdjustableVat201BoxKey("box1bDubaiVat")).toBe(true);
    expect(isAdjustableVat201BoxKey("nope")).toBe(false);
    expect(VAT201_BOX_KEYS.some((k) => isAdjustableVat201BoxKey(k))).toBe(true);
  });

  it("client box picker offers no derived box", () => {
    // Source inspection: the picker constant is not exported from the page component.
    const src = readFileSync("client/src/pages/VATAutopilot.tsx", "utf8");
    const block = src.match(/const ADJUSTMENT_BOXES = \[([\s\S]*?)\] as const/)![1];
    for (const k of DERIVED_BOX_KEYS) expect(block).not.toContain(`"${k}"`);
  });
});
