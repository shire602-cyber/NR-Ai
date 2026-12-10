/**
 * T-1088 round 2: the copy that tells a user to act in EmaraTax (blocked sends, rejected sends,
 * the approver request e-mail) resolves to Settings-based wording outside production. Production
 * keeps the original keys, and the approver e-mail is sent only for production.
 */
import { describe, expect, it } from "vitest";
import {
  appointmentCopyKey,
  appointmentMode,
  EMARATAX_ACTION_COPY_KEYS,
} from "../../shared/einvoice-appointment-mode";
import en from "../../client/src/locales/en/einvoicing.json";
import ar from "../../client/src/locales/ar/einvoicing.json";

const ACTION_KEYS = [...EMARATAX_ACTION_COPY_KEYS];

describe("appointment mode", () => {
  it("maps production, sandbox, and everything else to the three modes", () => {
    expect(appointmentMode("production")).toBe("production");
    expect(appointmentMode("sandbox")).toBe("sandbox");
    expect(appointmentMode(null)).toBe("unknown");
    expect(appointmentMode(undefined)).toBe("unknown");
    expect(appointmentMode("staging")).toBe("unknown");
  });
});

describe("EmaraTax action copy keys", () => {
  it("keeps the original key in production", () => {
    for (const key of ACTION_KEYS) {
      expect(appointmentCopyKey(key, "production")).toBe(key);
    }
  });

  it("uses the Settings-based sibling in sandbox and when the environment is unknown", () => {
    for (const key of ACTION_KEYS) {
      expect(appointmentCopyKey(key, "sandbox")).toBe(`${key}_neutral`);
      expect(appointmentCopyKey(key, null)).toBe(`${key}_neutral`);
      expect(appointmentCopyKey(key, undefined)).toBe(`${key}_neutral`);
    }
  });

  it("leaves unrelated keys alone in every environment", () => {
    const other = "einvoicing.err_unknown";
    for (const env of ["production", "sandbox", null]) {
      expect(appointmentCopyKey(other, env)).toBe(other);
    }
  });

  it("has a neutral sibling in both English and Arabic for every action key", () => {
    const catalogs = { en: en as Record<string, string>, ar: ar as Record<string, string> };
    for (const key of ACTION_KEYS) {
      for (const catalog of Object.values(catalogs)) {
        const neutral = catalog[`${key}_neutral`];
        expect(typeof neutral).toBe("string");
        expect(neutral.length).toBeGreaterThan(0);
        // The neutral wording must not send the user to EmaraTax.
        expect(neutral).not.toMatch(/EmaraTax|إمارات تاكس/);
      }
    }
  });

  it("keeps the production wording in both catalogs unchanged for every action key", () => {
    for (const key of ACTION_KEYS) {
      expect(en[key as keyof typeof en]).toBeTruthy();
      expect(ar[key as keyof typeof ar]).toBeTruthy();
    }
  });
});

describe("provider environment fallback", () => {
  const key = "einvoicing.block_legal_entity_not_active";
  it("uses the document's pinned environment first", () => {
    expect(appointmentCopyKey(key, "sandbox", "production")).toBe(`${key}_neutral`);
    expect(appointmentCopyKey(key, "production", "sandbox")).toBe(key);
  });

  it("keeps production wording when nothing is pinned but the provider is production", () => {
    expect(appointmentCopyKey(key, null, "production")).toBe(key);
    expect(appointmentCopyKey(key, undefined, "production")).toBe(key);
  });

  it("uses neutral wording when neither the document nor the provider says production", () => {
    expect(appointmentCopyKey(key, null, null)).toBe(`${key}_neutral`);
    expect(appointmentCopyKey(key, null)).toBe(`${key}_neutral`);
  });

  it("has the Arabic delinked wording the reviewer asked for", () => {
    expect(
      ar["einvoicing.err_EINVOICE_LEGAL_ENTITY_DELINKED_neutral" as keyof typeof ar]
    ).toContain("أُلغي ربط هذه الشركة بمزود خدمة الفوترة الإلكترونية");
    expect(ar["einvoicing.block_legal_entity_delinked_neutral" as keyof typeof ar]).toContain(
      "أُلغي ربط هذه الشركة بمزود خدمة الفوترة الإلكترونية"
    );
  });
});
