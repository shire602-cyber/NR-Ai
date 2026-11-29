/**
 * T-089: when the VAT engine refuses a period with a DomainError 422 the Evidence Center VAT
 * figure is null and the engine's issue code is returned beside it; other errors propagate.
 * The VAT workpaper is chosen for the same period as the engine figures.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DomainError } from "../../server/errors";

const computeVat201 = vi.fn();
vi.mock("../../server/tax/vat-engine", () => ({
  computeVat201: (...args: unknown[]) => computeVat201(...args),
  loadVatCompany: vi.fn(),
}));

import {
  engineVat201,
  proofWorkpaperFor,
  workpaperForPeriod,
} from "../../server/services/evidence-center.service";

describe("evidence center engineVat201 issue code", () => {
  beforeEach(() => {
    computeVat201.mockReset();
  });

  it("returns the figure and no issue code when the engine computes", async () => {
    const vat201 = { boxesFils: { box14PayableTax: 500 } };
    computeVat201.mockResolvedValue(vat201);
    await expect(engineVat201("c1", "2026-10-01", "2026-12-31")).resolves.toEqual({
      vat201,
      issueCode: null,
    });
  });

  it.each(["EMIRATE_MISSING", "NO_EXCHANGE_RATE", "INVALID_TRN"])(
    "returns null with code %s for a 422",
    async (code) => {
      computeVat201.mockImplementation(async () => {
        throw new DomainError(code, 422);
      });
      await expect(engineVat201("c1", "2026-10-01", "2026-12-31")).resolves.toEqual({
        vat201: null,
        issueCode: code,
      });
    }
  );

  it("propagates errors that are not a 422", async () => {
    computeVat201.mockImplementation(async () => {
      throw new DomainError("COMPANY_NOT_FOUND", 404);
    });
    await expect(engineVat201("c1", "2026-10-01", "2026-12-31")).rejects.toThrow();
  });
});

describe("workpaperForPeriod", () => {
  const wp = (id: string, from: string, to: string) => ({
    id,
    periodStart: new Date(`${from}T00:00:00.000Z`),
    periodEnd: new Date(`${to}T00:00:00.000Z`),
  });

  it("picks the workpaper for the engine period, not just the newest", () => {
    const list = [wp("newer", "2027-01-01", "2027-03-31"), wp("match", "2026-10-01", "2026-12-31")];
    expect(workpaperForPeriod(list, "2026-10-01", "2026-12-31")?.id).toBe("match");
  });

  it("returns null when no workpaper covers that period", () => {
    expect(
      workpaperForPeriod([wp("a", "2026-07-01", "2026-09-30")], "2026-10-01", "2026-12-31")
    ).toBeNull();
  });
});

describe("proofWorkpaperFor", () => {
  const wp = (id: string, from: string, to: string) => ({
    id,
    periodStart: new Date(`${from}T00:00:00.000Z`),
    periodEnd: new Date(`${to}T00:00:00.000Z`),
  });

  it("falls back to the newest workpaper (not exact) when none matches the period", () => {
    const r = proofWorkpaperFor(
      [wp("prev", "2026-10-01", "2026-12-31")],
      "2027-01-01",
      "2027-03-31"
    );
    expect(r.workpaper?.id).toBe("prev");
    expect(r.exact).toBe(false);
  });

  it("is exact when the period matches and null when there are none", () => {
    const list = [wp("cur", "2027-01-01", "2027-03-31"), wp("prev", "2026-10-01", "2026-12-31")];
    expect(proofWorkpaperFor(list, "2027-01-01", "2027-03-31")).toMatchObject({ exact: true });
    expect(proofWorkpaperFor([], "2027-01-01", "2027-03-31")).toEqual({
      workpaper: null,
      exact: false,
    });
  });
});
