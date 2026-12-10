import { describe, expect, it } from "vitest";

import {
  eInvoicePartner,
  appointmentGate,
  appointmentState,
  sandboxSendExempt,
} from "../../server/services/einvoice-appointment.service";
import {
  acceptPartnerTermsBody,
  confirmEmaraTaxAppointmentBody,
} from "../../shared/validators/einvoice-partner";

const env = {
  EINVOICE_PROVIDER: "acube",
  EINVOICE_ASP_TERMS_URL: "https://partner.example/terms",
  EINVOICE_ASP_TERMS_VERSION: "2026-11",
} as NodeJS.ProcessEnv;

const partner = eInvoicePartner("acube", env);
const accepted = {
  provider: "acube",
  termsVersion: "2026-11",
  emarataxConfirmedAt: null as Date | null,
  revokedAt: null as Date | null,
};

describe("e-invoicing partner (reseller model)", () => {
  it("requires the reviewed provider on both writes and the acceptance revision on confirmation", () => {
    const terms = { accepted: true, termsVersion: "2026-11" };
    expect(acceptPartnerTermsBody.safeParse(terms).success).toBe(false);
    expect(acceptPartnerTermsBody.safeParse({ ...terms, expectedProvider: "acube" }).success).toBe(
      true
    );

    const confirm = { confirmed: true, expectedProvider: "acube" };
    const expectedAcceptanceRevision = new Date("2026-11-26T12:00:00Z").toISOString();
    expect(confirmEmaraTaxAppointmentBody.safeParse(confirm).success).toBe(false);
    expect(
      confirmEmaraTaxAppointmentBody.safeParse({ confirmed: true, expectedAcceptanceRevision })
        .success
    ).toBe(false);
    expect(
      confirmEmaraTaxAppointmentBody.safeParse({ ...confirm, expectedAcceptanceRevision }).success
    ).toBe(true);
  });

  it("describes the active partner from env", () => {
    expect(partner).toMatchObject({
      provider: "acube",
      displayName: "acube",
      termsUrl: "https://partner.example/terms",
      termsVersion: "2026-11",
      requiresAppointment: true,
    });
    expect(eInvoicePartner(undefined, {} as NodeJS.ProcessEnv)).toMatchObject({
      provider: "mock",
      termsUrl: null,
      requiresAppointment: false,
    });
  });

  it("uses the resolved provider's terms even when the environment selects another partner", () => {
    expect(
      eInvoicePartner("acube", {
        ...env,
        EINVOICE_PROVIDER: "mock",
        EINVOICE_ASP_ACUBE_TERMS_VERSION: "acube-v1",
      })
    ).toMatchObject({
      provider: "acube",
      termsUrl: null,
      termsVersion: "acube-v1",
      requiresAppointment: true,
    });
  });

  it("walks not_started → awaiting_emaratax → active", () => {
    expect(appointmentState(null, partner)).toBe("not_started");
    expect(appointmentState(accepted, partner)).toBe("awaiting_emaratax");
    expect(appointmentState({ ...accepted, emarataxConfirmedAt: new Date() }, partner)).toBe(
      "active"
    );
  });

  it("asks for re-acceptance when the terms version changes, and blocks revoked or other-partner rows", () => {
    const active = { ...accepted, emarataxConfirmedAt: new Date() };
    expect(appointmentState({ ...active, termsVersion: "2026-01" }, partner)).toBe(
      "terms_outdated"
    );
    expect(appointmentState({ ...active, revokedAt: new Date() }, partner)).toBe("revoked");
    expect(appointmentState({ ...active, provider: "mock" }, partner)).toBe("not_started");
  });

  it("gates submission until the appointment is active", () => {
    expect(appointmentGate(null, partner)).toMatchObject({
      code: "EINVOICE_APPOINTMENT_REQUIRED",
      state: "not_started",
    });
    expect(appointmentGate(accepted, partner)?.state).toBe("awaiting_emaratax");
    expect(appointmentGate({ ...accepted, emarataxConfirmedAt: new Date() }, partner)).toBeNull();
  });

  it("does not gate the mock provider, which transmits nothing", () => {
    expect(appointmentGate(null, eInvoicePartner(undefined, {} as NodeJS.ProcessEnv))).toBeNull();
  });
});

describe("T-1082 sandbox send exemption", () => {
  const sandboxAcube = { name: "acube", environment: "sandbox", sandboxEndpoint: true };
  const sandboxPin = { provider: "acube", environment: "sandbox" };

  it("exempts only A-Cube sandbox sends on a proven sandbox endpoint", () => {
    expect(sandboxSendExempt(sandboxAcube)).toBe(true);
    expect(sandboxSendExempt(sandboxAcube, undefined)).toBe(true);
    expect(sandboxSendExempt(sandboxAcube, sandboxPin)).toBe(true);
  });

  it("never exempts production, unknown environments, or a missing or false sandboxEndpoint", () => {
    expect(sandboxSendExempt({ ...sandboxAcube, environment: "production" })).toBe(false);
    expect(sandboxSendExempt({ ...sandboxAcube, environment: "mock" })).toBe(false);
    expect(sandboxSendExempt({ ...sandboxAcube, environment: "" })).toBe(false);
    expect(sandboxSendExempt({ ...sandboxAcube, sandboxEndpoint: undefined })).toBe(false);
    expect(sandboxSendExempt({ ...sandboxAcube, sandboxEndpoint: false })).toBe(false);
  });

  it("never exempts other providers, even when sandboxed", () => {
    expect(sandboxSendExempt({ ...sandboxAcube, name: "http" })).toBe(false);
    expect(sandboxSendExempt({ ...sandboxAcube, name: "mock" })).toBe(false);
    expect(sandboxSendExempt({ ...sandboxAcube, name: "ACUBE" })).toBe(false);
  });

  it("requires a pinned document, if any, to be an A-Cube sandbox document", () => {
    expect(sandboxSendExempt(sandboxAcube, null)).toBe(false);
    expect(sandboxSendExempt(sandboxAcube, { provider: "acube", environment: null })).toBe(false);
    expect(sandboxSendExempt(sandboxAcube, { provider: "acube", environment: "production" })).toBe(
      false
    );
    expect(sandboxSendExempt(sandboxAcube, { provider: "http", environment: "sandbox" })).toBe(
      false
    );
    expect(sandboxSendExempt(sandboxAcube, {})).toBe(false);
  });
});
