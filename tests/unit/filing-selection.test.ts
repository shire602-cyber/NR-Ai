import { describe, expect, it } from "vitest";
import {
  filingSelectionKey,
  isCurrentSelection,
  packAfterLoad,
  type FilingSelection,
} from "../../client/src/pages/firm/filingSelection";

const a: FilingSelection = {
  companyId: "A",
  filingType: "vat201",
  periodStart: "2026-01-01",
  periodEnd: "2026-03-31",
};

describe("T-687 filing pack follows the current selection", () => {
  it("treats any changed field as a different selection", () => {
    expect(isCurrentSelection(a, { ...a })).toBe(true);
    expect(isCurrentSelection(a, { ...a, companyId: "B" })).toBe(false);
    expect(isCurrentSelection(a, { ...a, filingType: "ct" })).toBe(false);
    expect(isCurrentSelection(a, { ...a, periodStart: "2026-02-01" })).toBe(false);
    expect(isCurrentSelection(a, { ...a, periodEnd: "2026-04-30" })).toBe(false);
  });

  it("keeps a pack that arrives for the current selection", () => {
    const pack = { id: "pack-A" };
    expect(packAfterLoad(pack, a, { ...a })).toBe(pack);
  });

  it("drops a pack that arrives after the selection changed", () => {
    expect(packAfterLoad({ id: "pack-A" }, a, { ...a, companyId: "B" })).toBeNull();
  });

  it("builds distinct keys for values that would collide when concatenated", () => {
    expect(filingSelectionKey({ ...a, companyId: "A1", filingType: "x" })).not.toBe(
      filingSelectionKey({ ...a, companyId: "A", filingType: "1x" })
    );
  });
});
