/**
 * A2: pure rules of the A-Cube exchange layer: which provider words are mapped (and which are
 * left raw), participant ids, stale-observation ordering, lifecycle steps and secret rotation.
 */
import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ACUBE_DOCUMENTED_STATUS_MEANINGS,
  ACUBE_UNCONFIRMED_STATUS_WORDS,
  classifyProviderStatus,
  observationIsStale,
} from "../../server/services/einvoice/exchange/status-meanings";
import {
  checkParticipantId,
  classifySupplierParticipant,
} from "../../server/services/einvoice/exchange/participants";
import {
  allowedTransitions,
  lifecycleEnforced,
} from "../../server/services/einvoice/exchange/lifecycle";
import {
  previousPinnedSignatureKeys,
  webhookTokenVerdict,
} from "../../server/services/einvoice/exchange/credential-rotation";
import { mapAcubeDeliveryStatus } from "../../server/services/einvoice/tracks";
import { EINVOICE_LIFECYCLE_STATES } from "../../shared/schema";
import { LIFECYCLE_STATE_VALUES } from "../../shared/validators/einvoice-exchange";

describe("status meanings: only documented words are mapped", () => {
  it("maps the four documented A-Cube words to their tracks", () => {
    expect(classifyProviderStatus("acube", "processed")).toMatchObject({
      track: "dispatch",
      state: "handed_over",
      confirmation: "partner_documented",
    });
    expect(classifyProviderStatus("acube", " Delivered ")).toMatchObject({
      track: "buyer_delivery",
      state: "received",
    });
    expect(classifyProviderStatus("acube", "accepted")).toMatchObject({ state: "accepted" });
    expect(classifyProviderStatus("acube", "rejected")).toMatchObject({ state: "rejected" });
  });

  it("leaves every other word, known to the code or not, unmapped and unconfirmed", () => {
    for (const word of [...ACUBE_UNCONFIRMED_STATUS_WORDS, "cleared", "reported", "mystery"]) {
      expect(classifyProviderStatus("acube", word), word).toMatchObject({
        track: null,
        state: "unmapped",
        confirmation: "unconfirmed",
      });
    }
    // A removed provider has no recorded meanings: its words stay unmapped.
    expect(classifyProviderStatus("complyance", "delivery_success").state).toBe("unmapped");
  });

  it("never maps a reporting outcome from a provider word", () => {
    const tracks = Object.values(ACUBE_DOCUMENTED_STATUS_MEANINGS).map((m) => m.track);
    expect(tracks).not.toContain("reporting");
    expect(tracks).not.toContain("validation");
  });

  it("agrees with the adapter's legacy delivery mapping for every documented word", () => {
    expect(mapAcubeDeliveryStatus("processed")).toBe("sending");
    expect(mapAcubeDeliveryStatus("delivered")).toBe("delivered");
    expect(mapAcubeDeliveryStatus("accepted")).toBe("delivered");
    expect(mapAcubeDeliveryStatus("rejected")).toBe("rejected");
  });
});

describe("observation ordering", () => {
  const base = {
    track: "buyer_delivery" as const,
    currentObservedAt: null,
    nextObservedAt: null,
    fromProvider: true,
  };
  it("refuses an older provider timestamp", () => {
    expect(
      observationIsStale({
        ...base,
        currentState: "received",
        nextState: "accepted",
        currentObservedAt: new Date("2027-01-02T00:00:00Z"),
        nextObservedAt: new Date("2027-01-01T00:00:00Z"),
      })
    ).toBe(true);
  });
  it("lets a decision stand against a late receipt notification", () => {
    expect(observationIsStale({ ...base, currentState: "accepted", nextState: "received" })).toBe(
      true
    );
    expect(observationIsStale({ ...base, currentState: "received", nextState: "accepted" })).toBe(
      false
    );
  });
  it("does not let an unmapped word hide a mapped state, but records it first", () => {
    expect(observationIsStale({ ...base, currentState: "received", nextState: "unmapped" })).toBe(
      true
    );
    expect(observationIsStale({ ...base, currentState: "pending", nextState: "unmapped" })).toBe(
      false
    );
  });
  it("does not rank-guard local decisions (a resend moves failed back to queued)", () => {
    expect(
      observationIsStale({
        track: "dispatch",
        currentState: "failed",
        currentObservedAt: null,
        nextState: "queued",
        nextObservedAt: null,
        fromProvider: false,
      })
    ).toBe(false);
  });
});

describe("participant ids", () => {
  it("accepts a UAE TIN and other four digit schemes", () => {
    expect(checkParticipantId("0235", "1001234567").valid).toBe(true);
    expect(checkParticipantId("9930", "DE123456789").valid).toBe(true);
  });
  it("refuses missing, malformed and non-TIN values", () => {
    expect(checkParticipantId(null, "1001234567")).toEqual({ valid: false, reason: "missing" });
    expect(checkParticipantId("0235", "")).toEqual({ valid: false, reason: "missing" });
    expect(checkParticipantId("AB12", "x")).toEqual({ valid: false, reason: "bad_scheme" });
    expect(checkParticipantId("0235", "NOT-A-TIN")).toEqual({ valid: false, reason: "bad_tin" });
    expect(checkParticipantId("0235", "100123456")).toEqual({ valid: false, reason: "bad_tin" });
    expect(checkParticipantId("9930", "has space")).toEqual({ valid: false, reason: "bad_value" });
  });
});

describe("lifecycle steps", () => {
  it("the client-safe validator list matches the schema list", () => {
    expect([...LIFECYCLE_STATE_VALUES]).toEqual([...EINVOICE_LIFECYCLE_STATES]);
  });
  it("offers only the next step, or suspension, from each state", () => {
    expect(allowedTransitions({ state: null, resumeTo: null })).toEqual(["onboarding_requested"]);
    expect(allowedTransitions({ state: "onboarding_requested", resumeTo: null })).toEqual([
      "identity_checked",
      "suspended",
    ]);
    expect(allowedTransitions({ state: "sandbox_verified", resumeTo: null })).toEqual([
      "production_enabled",
      "suspended",
    ]);
    expect(allowedTransitions({ state: "production_enabled", resumeTo: null })).toEqual([
      "suspended",
    ]);
  });
  it("resumes a suspended entity only to where it was", () => {
    expect(allowedTransitions({ state: "suspended", resumeTo: "partner_linked" })).toEqual([
      "partner_linked",
    ]);
  });
});

describe("credential rotation", () => {
  const now = new Date("2027-03-01T12:00:00Z");
  const previous = { token: "old", until: new Date("2027-03-01T13:00:00Z") };
  it("accepts the retired token only inside its window", () => {
    expect(webhookTokenVerdict("new", "new", previous, now)).toBe("current");
    expect(webhookTokenVerdict("old", "new", previous, now)).toBe("previous");
    expect(webhookTokenVerdict("old", "new", previous, new Date("2027-03-01T13:00:01Z"))).toBe(
      "refused"
    );
    expect(webhookTokenVerdict("old", "new", null, now)).toBe("refused");
    expect(webhookTokenVerdict(undefined, "new", previous, now)).toBe("refused");
  });
  it("returns a retired pinned signature key only inside its window", () => {
    const pem = crypto
      .generateKeyPairSync("ed25519")
      .publicKey.export({ type: "spki", format: "pem" });
    const env = {
      ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS: pem.toString(),
      ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS_UNTIL: "2027-03-01T13:00:00Z",
    } as NodeJS.ProcessEnv;
    expect(previousPinnedSignatureKeys(env, now)).toHaveLength(1);
    expect(previousPinnedSignatureKeys(env, new Date("2027-03-01T13:00:00Z"))).toEqual([]);
    expect(previousPinnedSignatureKeys({} as NodeJS.ProcessEnv, now)).toEqual([]);
    expect(
      previousPinnedSignatureKeys(
        { ...env, ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS: "not a key" } as NodeJS.ProcessEnv,
        now
      )
    ).toEqual([]);
  });
});

describe("supplier participant classification", () => {
  const TRN = "100123456700003";
  it("accepts a valid id and tolerates a missing endpoint or a TRN form, flagged", () => {
    expect(classifySupplierParticipant("0235", "1001234567", TRN)).toEqual({ outcome: "ok" });
    expect(classifySupplierParticipant(null, null, TRN)).toEqual({
      outcome: "flag",
      flag: "supplier_endpoint_missing",
    });
    expect(classifySupplierParticipant("0235", TRN, null)).toEqual({
      outcome: "flag",
      flag: "supplier_endpoint_trn_form",
    });
    expect(classifySupplierParticipant("0235", "NOT-A-TIN", TRN)).toEqual({
      outcome: "flag",
      flag: "supplier_endpoint_unrecognised",
    });
  });
  it("refuses only a malformed endpoint that is another party's tax id", () => {
    expect(classifySupplierParticipant("ABC", "1999999999", TRN).outcome).toBe("refuse");
    // The same shape that carries the supplier's own TIN is its own TRN-equivalent form.
    expect(classifySupplierParticipant("ABC", "1001234567", TRN)).toEqual({
      outcome: "flag",
      flag: "supplier_endpoint_trn_form",
    });
    // With no supplier TRN to compare against nothing can be called another party.
    expect(classifySupplierParticipant("ABC", "1999999999", null).outcome).toBe("flag");
  });
});

describe("buyer decisions are sticky", () => {
  const t = (iso: string) => new Date(iso);
  const decide = (
    currentState: string,
    currentAt: Date | null,
    nextState: string,
    nextAt: Date | null,
    fromProvider = true
  ) =>
    observationIsStale({
      track: "buyer_delivery",
      currentState,
      currentObservedAt: currentAt,
      nextState,
      nextObservedAt: nextAt,
      fromProvider,
    });
  it("does not flip on an older or equal time, but does on a strictly newer one", () => {
    const t1 = t("2026-11-20T10:00:00Z");
    expect(decide("accepted", t1, "rejected", t("2026-11-20T09:00:00Z"))).toBe(true);
    expect(decide("accepted", t1, "rejected", t1)).toBe(true);
    expect(decide("accepted", t1, "rejected", t("2026-11-20T11:00:00Z"))).toBe(false);
    // A receipt never replaces a decision, however new.
    expect(decide("accepted", t1, "received", t("2026-11-20T11:00:00Z"))).toBe(true);
    expect(decide("accepted", t1, "received", null)).toBe(true);
  });
  it("applies a different decision received later when either provider time is missing", () => {
    const t1 = t("2026-11-20T10:00:00Z");
    expect(decide("accepted", t1, "rejected", null)).toBe(false);
    expect(decide("accepted", null, "rejected", t1)).toBe(false);
    expect(decide("accepted", null, "rejected", null)).toBe(false);
    expect(decide("rejected", t1, "accepted", null, false)).toBe(false);
  });
});

describe("lifecycle enforcement flag", () => {
  it("is off unless EINVOICE_LIFECYCLE_ENFORCE is switched on", () => {
    expect(lifecycleEnforced({} as NodeJS.ProcessEnv)).toBe(false);
    expect(
      lifecycleEnforced({ EINVOICE_LIFECYCLE_ENFORCE: "false" } as unknown as NodeJS.ProcessEnv)
    ).toBe(false);
    expect(
      lifecycleEnforced({ EINVOICE_LIFECYCLE_ENFORCE: "true" } as unknown as NodeJS.ProcessEnv)
    ).toBe(true);
    expect(
      lifecycleEnforced({ EINVOICE_LIFECYCLE_ENFORCE: "1" } as unknown as NodeJS.ProcessEnv)
    ).toBe(true);
  });
});
