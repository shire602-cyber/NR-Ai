import { describe, expect, it } from "vitest";
import { bulkInviteTargets } from "../../client/src/lib/portal-invite";

const contacts = [
  { id: "a", name: "Alpha Trading", isCustomer: true },
  { id: "b", name: "Beta Supplies", isCustomer: true },
  { id: "s", name: "Vendor Only", isCustomer: false },
];

describe("T-680 bulk portal invite", () => {
  it("excludes a ticked customer that the search filter hides", () => {
    const selected = new Set(["a", "b"]);
    // Search "alpha" leaves only "a" visible; "b" stays ticked but hidden.
    const filtered = contacts.filter((c) => c.name.toLowerCase().includes("alpha"));
    const visibleIds = filtered.filter((c) => c.isCustomer !== false).map((c) => c.id);
    const targets = bulkInviteTargets(contacts, visibleIds, selected);
    expect(targets.map((c) => c.id)).toEqual(["a"]);
  });

  it("never includes non-customers even when ticked and visible", () => {
    const targets = bulkInviteTargets(contacts, ["a", "s"], new Set(["a", "s"]));
    expect(targets.map((c) => c.id)).toEqual(["a"]);
  });
});
