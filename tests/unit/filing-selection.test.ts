import { describe, expect, it } from "vitest";
import {
  filingSelectionKey,
  isCurrentSelection,
  visiblePack,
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

  it("shows the pack for the selection it was loaded for", () => {
    const pack = { id: "pack-A" };
    expect(visiblePack({ selection: a, pack }, { ...a })).toBe(pack);
  });

  it("hides the pack once the selection changes, so Record filing cannot post another selection", () => {
    const loaded = { selection: a, pack: { id: "pack-A" } };
    expect(visiblePack(loaded, { ...a, companyId: "B" })).toBeNull();
    expect(visiblePack(loaded, { ...a, periodEnd: "2026-04-30" })).toBeNull();
    expect(visiblePack(null, a)).toBeNull();
  });

  it("builds distinct keys for values that would collide when concatenated", () => {
    expect(filingSelectionKey({ ...a, companyId: "A1", filingType: "x" })).not.toBe(
      filingSelectionKey({ ...a, companyId: "A", filingType: "1x" })
    );
  });
});
