import { describe, expect, it } from "vitest";
import { recipientForClient } from "../../client/src/pages/firm/commsRecipient";

describe("T-686 compose recipient follows the selected client", () => {
  it("uses the selected client's contact details", () => {
    expect(recipientForClient({ contactEmail: "a@a.ae", contactPhone: "+971500000001" })).toEqual({
      email: "a@a.ae",
      phone: "+971500000001",
    });
  });

  it("clears the fields when switching to a client with no contact details", () => {
    // Client A selected first, then client B who has neither email nor phone.
    const a = recipientForClient({ contactEmail: "a@a.ae", contactPhone: "+971500000001" });
    const b = recipientForClient({ contactEmail: null, contactPhone: null });
    expect(a.email).toBe("a@a.ae");
    expect(b).toEqual({ email: "", phone: "" });
  });

  it("clears the fields when no client is selected", () => {
    expect(recipientForClient(undefined)).toEqual({ email: "", phone: "" });
  });
});
