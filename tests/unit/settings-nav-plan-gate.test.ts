import { describe, it, expect } from "vitest";
import {
  SETTINGS_NAV,
  filterSettingsNavByPlan,
  type SettingsNavItem,
} from "../../client/src/components/layout/settings-nav";

describe("filterSettingsNavByPlan", () => {
  it("hides the developer settings item when the plan has no API access", () => {
    const filtered = filterSettingsNavByPlan(SETTINGS_NAV, (feature) => feature !== "apiAccess");
    expect(filtered.some((item) => item.href === "/developer-settings")).toBe(false);
    expect(filtered.some((item) => item.key === "company")).toBe(true);
    expect(filtered.some((item) => item.key === "team")).toBe(true);
  });

  it("keeps the developer settings item when the plan includes API access", () => {
    const filtered = filterSettingsNavByPlan(SETTINGS_NAV, () => true);
    expect(filtered.some((item) => item.key === "developer")).toBe(true);
  });

  it("keeps items without a feature requirement even when all features are disallowed", () => {
    const items: SettingsNavItem[] = [
      { key: "open", labelKey: "settings.open", href: "/settings/open" },
      { key: "gated", labelKey: "settings.gated", href: "/settings/gated", feature: "apiAccess" },
    ];
    const filtered = filterSettingsNavByPlan(items, () => false);
    expect(filtered.map((item) => item.key)).toEqual(["open"]);
  });

  it("keeps the developer item in SETTINGS_NAV with href and apiAccess feature", () => {
    const developer = SETTINGS_NAV.find((item) => item.key === "developer");
    expect(developer).toBeDefined();
    expect(developer?.href).toBe("/developer-settings");
    expect(developer?.feature).toBe("apiAccess");
  });

  it("preserves the original order of the remaining items", () => {
    const filtered = filterSettingsNavByPlan(SETTINGS_NAV, (feature) => feature !== "apiAccess");
    const expectedKeys = SETTINGS_NAV.filter((item) => item.key !== "developer").map(
      (item) => item.key
    );
    expect(filtered.map((item) => item.key)).toEqual(expectedKeys);
  });
});
