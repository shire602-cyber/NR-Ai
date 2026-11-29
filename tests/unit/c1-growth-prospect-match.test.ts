/**
 * C1: pure normalisation and dedupe classification for NR prospects (no database).
 */
import { describe, expect, it } from "vitest";
import {
  backoffSeconds,
  canonicalJson,
  classifyMatch,
  furtherStage,
  nameSimilarity,
  normalizeEmail,
  normalizeJurisdiction,
  normalizeLegalName,
  normalizeLicenceId,
  normalizePhone,
  normalizeTrn,
  orderedPair,
  payloadHash,
  SYNC_MAX_ATTEMPTS,
  type MatchCandidate,
  type MatchKeys,
} from "../../server/services/growth/prospect-match";
import { csvCell } from "../../shared/csv";
import { mapProspectPayload, SyncMappingError } from "../../server/services/growth/prospect-sync";

const keys = (over: Partial<MatchKeys> = {}): MatchKeys => ({
  legalNameNormalized: "al noor trading",
  jurisdictionNormalized: "dubai",
  licenceIdNormalized: null,
  trn: null,
  ...over,
});
const cand = (id: string, over: Partial<MatchCandidate> = {}): MatchCandidate => ({
  id,
  ...keys(),
  ...over,
});

describe("[C1] normalisation", () => {
  it("folds legal-form suffixes, punctuation and case in legal names", () => {
    const a = normalizeLegalName("Al Noor Trading L.L.C.");
    expect(a).toBe("al noor trading");
    expect(normalizeLegalName("AL NOOR TRADING LLC")).toBe(a);
    expect(normalizeLegalName("  Al-Noor   Trading, Ltd ")).toBe("alnoor trading");
    expect(normalizeLegalName("")).toBe("");
  });

  it("folds Arabic letter variants, marks and Arabic-Indic digits", () => {
    expect(normalizeLegalName("شركة أبوظبي للتجارة ذ.م.م")).toBe(
      normalizeLegalName("ابوظبي للتجاره")
    );
    expect(normalizeLegalName("مؤسسة النور ١٢٣")).toBe("النور 123");
  });

  it("normalises jurisdictions through aliases", () => {
    expect(normalizeJurisdiction("DXB")).toBe("dubai");
    expect(normalizeJurisdiction("Dubai Mainland")).toBe("dubai");
    expect(normalizeJurisdiction("دبي")).toBe("dubai");
    expect(normalizeJurisdiction("  ")).toBeNull();
  });

  it("licence ids compare as upper-case alphanumerics", () => {
    expect(normalizeLicenceId("cn-123 4567")).toBe("CN1234567");
    expect(normalizeLicenceId("١٢٣٤٥")).toBe("12345");
    expect(normalizeLicenceId("a1")).toBeNull();
  });

  it("TRN is 15 digits, absent, or invalid", () => {
    expect(normalizeTrn("100 3000-0000-0003")).toBe("100300000000003");
    expect(normalizeTrn(null)).toBeNull();
    expect(normalizeTrn("   ")).toBeNull();
    expect(normalizeTrn("12345")).toBe("invalid");
  });

  it("emails and phones normalise without becoming identity", () => {
    expect(normalizeEmail("  Sara@Example.COM ")).toBe("sara@example.com");
    expect(normalizePhone("050 123 4567")).toBe("+971501234567");
    expect(normalizePhone("00971 50 123 4567")).toBe("+971501234567");
    expect(normalizePhone("abc")).toBeNull();
  });
});

describe("[C1] dedupe classification", () => {
  it("an exact licence id in the same jurisdiction is a strong match", () => {
    const r = classifyMatch(
      keys({ legalNameNormalized: "different name", licenceIdNormalized: "CN100" }),
      [cand("a", { licenceIdNormalized: "CN100" })]
    );
    expect(r.strong).toEqual([{ id: "a", key: "licence" }]);
    expect(r.review).toEqual([]);
  });

  it("the same licence id in another jurisdiction is not a match", () => {
    const r = classifyMatch(
      keys({
        legalNameNormalized: "zzz",
        licenceIdNormalized: "CN100",
        jurisdictionNormalized: "dubai",
      }),
      [
        cand("a", {
          legalNameNormalized: "qqq",
          licenceIdNormalized: "CN100",
          jurisdictionNormalized: "sharjah",
        }),
      ]
    );
    expect(r.strong).toEqual([]);
    expect(r.review).toEqual([]);
  });

  it("a TRN is a strong match whatever the name", () => {
    const r = classifyMatch(keys({ legalNameNormalized: "x co", trn: "100300000000003" }), [
      cand("a", { legalNameNormalized: "other", trn: "100300000000003" }),
    ]);
    expect(r.strong).toEqual([{ id: "a", key: "trn" }]);
  });

  it("the same name in the same known jurisdiction is a strong match", () => {
    const r = classifyMatch(keys(), [cand("a")]);
    expect(r.strong).toEqual([{ id: "a", key: "name_jurisdiction" }]);
  });

  it("the same name with a missing or different jurisdiction goes to review, never merged", () => {
    const missing = classifyMatch(keys({ jurisdictionNormalized: null }), [cand("a")]);
    expect(missing.strong).toEqual([]);
    expect(missing.review).toEqual([{ id: "a", kind: "name_only", score: 100 }]);
    const different = classifyMatch(keys({ jurisdictionNormalized: "sharjah" }), [cand("a")]);
    expect(different.strong).toEqual([]);
    expect(different.review[0]?.kind).toBe("name_only");
  });

  it("a similar name in the same jurisdiction is fuzzy review; in another jurisdiction it is ignored", () => {
    const near = classifyMatch(keys({ legalNameNormalized: "al noor tradin" }), [cand("a")]);
    expect(near.strong).toEqual([]);
    expect(near.review[0]).toMatchObject({ id: "a", kind: "fuzzy" });
    const far = classifyMatch(
      keys({ legalNameNormalized: "al noor tradin", jurisdictionNormalized: "sharjah" }),
      [cand("a")]
    );
    expect(far.review).toEqual([]);
    const unrelated = classifyMatch(keys({ legalNameNormalized: "green palm farms" }), [cand("a")]);
    expect(unrelated.review).toEqual([]);
  });

  it("a name match whose licence contradicts is a key mismatch for review, not a merge", () => {
    const r = classifyMatch(keys({ licenceIdNormalized: "CN999" }), [
      cand("a", { licenceIdNormalized: "CN100" }),
    ]);
    expect(r.strong).toEqual([]);
    expect(r.review[0]).toMatchObject({ id: "a", kind: "key_mismatch" });
  });

  it("a licence match carrying a different TRN is a key mismatch", () => {
    const r = classifyMatch(keys({ licenceIdNormalized: "CN100", trn: "100300000000003" }), [
      cand("a", { licenceIdNormalized: "CN100", trn: "100300000000999" }),
    ]);
    expect(r.strong).toEqual([]);
    expect(r.review[0]?.kind).toBe("key_mismatch");
  });

  it("several strong hits are ambiguous: all returned plus conflict review items", () => {
    const r = classifyMatch(keys({ licenceIdNormalized: "CN100", trn: "100300000000003" }), [
      cand("a", { legalNameNormalized: "p", licenceIdNormalized: "CN100" }),
      cand("b", { legalNameNormalized: "q", trn: "100300000000003" }),
    ]);
    expect(r.strong.map((s) => s.id)).toEqual(["a", "b"]);
    expect(r.review.map((x) => x.kind)).toEqual(["strong_key_conflict", "strong_key_conflict"]);
  });

  it("an email never matches (it is not part of the identity keys)", () => {
    // Keys carry no email: two companies sharing a mailbox stay separate.
    const r = classifyMatch(keys({ legalNameNormalized: "alpha holdings" }), [
      cand("a", { legalNameNormalized: "beta logistics" }),
    ]);
    expect(r.strong).toEqual([]);
    expect(r.review).toEqual([]);
  });

  it("name similarity is symmetric and bounded", () => {
    expect(nameSimilarity("al noor", "al noor")).toBe(1);
    expect(nameSimilarity("", "al noor")).toBe(0);
    expect(nameSimilarity("al noor trading", "noor trading al")).toBeGreaterThanOrEqual(0.99);
  });
});

describe("[C1] helpers", () => {
  it("orders a pair stably and hashes payloads canonically", () => {
    expect(orderedPair("b", "a")).toEqual(["a", "b"]);
    expect(payloadHash({ a: 1, b: [1, 2] })).toBe(payloadHash({ b: [1, 2], a: 1, c: undefined }));
    expect(canonicalJson({ z: 1, a: null })).toBe('{"a":null,"z":1}');
  });

  it("picks the further-along stage when prospects merge; lost loses to a live stage", () => {
    expect(furtherStage("qualified", "scoped")).toBe("scoped");
    expect(furtherStage("accepted", "demo_held")).toBe("accepted");
    expect(furtherStage("lost", "qualified")).toBe("qualified");
    expect(furtherStage("lost", "lost")).toBe("lost");
  });

  it("failed-sync backoff doubles from 60s and is capped at one hour", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 12].map(backoffSeconds)).toEqual([
      60, 120, 240, 480, 960, 1920, 3600, 3600, 3600,
    ]);
    expect(SYNC_MAX_ATTEMPTS).toBe(5);
  });

  it("CSV cells starting with formula characters are neutralised", () => {
    expect(csvCell('=HYPERLINK("http://x")')).toBe('"\'=HYPERLINK(""http://x"")"');
    expect(csvCell("+1 call")).toBe("'+1 call");
    expect(csvCell("@sum")).toBe("'@sum");
    expect(csvCell("Al Noor")).toBe("Al Noor");
  });

  it("object mapping rejects bad TRN, email and language", () => {
    const ok = mapProspectPayload("csv_import", "x1", {
      legal_name: "Al Noor",
      language: "AR",
      contact_email: "a@b.co",
      marketing_consent: "yes",
    });
    expect(ok.language).toBe("ar");
    expect(ok.contact?.marketingConsent).toBe(true);
    expect(() => mapProspectPayload("csv_import", "x", { legal_name: "A", trn: "12" })).toThrow(
      SyncMappingError
    );
    expect(() =>
      mapProspectPayload("csv_import", "x", { legal_name: "A", contact_email: "nope" })
    ).toThrow(SyncMappingError);
    expect(() =>
      mapProspectPayload("csv_import", "x", { legal_name: "A", language: "fr" })
    ).toThrow(SyncMappingError);
    expect(() => mapProspectPayload("csv_import", "x", { company: "" })).toThrow(SyncMappingError);
  });
});
