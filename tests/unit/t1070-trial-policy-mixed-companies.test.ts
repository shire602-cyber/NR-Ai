import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  companies: [] as Array<{ id: string }>,
  states: {} as Record<string, string>,
}));

vi.mock("../../server/storage", () => ({
  storage: {
    getCompaniesByUserId: async () => m.companies,
    hasCompanyAccess: async () => true,
  },
}));
vi.mock("../../server/middleware/auth", () => ({
  authenticateRequest: async () => ({ user: { id: "u1", isAdmin: false, firmRole: null } }),
}));
vi.mock("../../server/middleware/companyRolePolicy", () => ({
  isSignedProviderCallback: () => false,
  resolveRequestCompany: async (_req: unknown, path: string) => path.split("/")[2] ?? null,
}));
vi.mock("../../server/middleware/featureGate", () => ({
  billingEnforced: () => true,
  companyEntitlement: async (id: string) => ({ state: m.states[id] }),
  refuseExpiredTrial: (res: { status: (n: number) => { json: (b: unknown) => void } }) =>
    res.status(402).json({ code: "PLAN_REQUIRED" }),
  TRIAL_LOCK_MESSAGE: "locked",
}));

import { trialAccessPolicy } from "../../server/middleware/trialAccessPolicy";

async function run(method: string, path: string) {
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  const next = vi.fn();
  await trialAccessPolicy({ method, path } as never, res as never, next);
  return { res, next };
}

describe("expired company next to a paid one (T-1070)", () => {
  beforeEach(() => {
    m.companies = [{ id: "paid" }, { id: "lapsed" }];
    m.states = { paid: "active", lapsed: "expired" };
  });

  it("does not refuse an account-wide write because another company expired", async () => {
    const { res, next } = await run("PATCH", "/notifications/abc/read");
    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith();
  });

  it("still refuses a write inside the expired company", async () => {
    const { res } = await run("POST", "/companies/lapsed/invoices");
    expect(res.status).toHaveBeenCalledWith(402);
  });

  it("still refuses an account-wide write when every company is expired", async () => {
    m.states = { paid: "expired", lapsed: "expired" };
    const { res } = await run("PATCH", "/notifications/abc/read");
    expect(res.status).toHaveBeenCalledWith(402);
  });

  it("lets the paid company write", async () => {
    const { next } = await run("POST", "/companies/paid/invoices");
    expect(next).toHaveBeenCalledWith();
  });
});
