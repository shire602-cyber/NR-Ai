import type { Request, Response } from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  capturedInArrayIds: null as string[] | null,
  dbSelect: vi.fn(),
  getAccessibleCompanyIds: vi.fn(),
  getClientCompanies: vi.fn(),
}));

vi.mock("drizzle-orm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("drizzle-orm")>();
  return {
    ...actual,
    inArray: vi.fn((column: unknown, values: unknown) => {
      if (Array.isArray(values)) {
        mocks.capturedInArrayIds = values.map(String);
      }
      return actual.inArray(column as Parameters<typeof actual.inArray>[0], values as never);
    }),
  };
});

vi.mock("../../server/db", () => ({
  db: { select: mocks.dbSelect },
  pool: { query: vi.fn(), on: vi.fn() },
  rowsFromResult: (r: unknown) => {
    if (Array.isArray(r)) return r;
    const rows = (r as { rows?: unknown[] } | null)?.rows;
    return Array.isArray(rows) ? rows : [];
  },
}));

vi.mock("../../server/storage", () => ({
  storage: {
    getClientCompanies: mocks.getClientCompanies,
  },
}));

vi.mock("../../server/middleware/rbac", () => ({
  firmContextOf: vi.fn(),
  getAccessibleCompanyIds: mocks.getAccessibleCompanyIds,
}));

import { handleGetFirmClients } from "../../server/routes/firm/clients";

const ALL_COMPANIES = [
  {
    id: "comp-zeta",
    name: "Zeta Trading LLC",
    legalName: "Zeta Trading Legal LLC",
    emirate: "dubai",
    trnVatNumber: "100100100100101",
    contactEmail: "zeta@example.test",
    createdAt: new Date("2026-03-10T09:00:00.000Z"),
  },
  {
    id: "comp-alpha",
    name: "Alpha Consulting LLC",
    legalName: "Alpha Consulting Legal LLC",
    emirate: "abu_dhabi",
    trnVatNumber: "100100100100102",
    contactEmail: "alpha@example.test",
    createdAt: new Date("2026-01-05T08:00:00.000Z"),
  },
  {
    id: "comp-beta",
    name: "Beta Logistics LLC",
    legalName: "Beta Logistics Legal LLC",
    emirate: "sharjah",
    trnVatNumber: "100100100100103",
    contactEmail: "beta@example.test",
    createdAt: new Date("2026-02-20T12:00:00.000Z"),
  },
];

async function invokeNamesView(user: { id: string; firmRole: string | null; isAdmin: boolean }) {
  const headers = new Map<string, string>();
  let statusCode = 200;
  let body: unknown;

  const req = {
    query: { view: "names" },
    user,
  } as unknown as Request;

  const res = {
    setHeader(name: string, value: string) {
      headers.set(name, value);
      return this;
    },
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
  } as unknown as Response;

  await handleGetFirmClients(req, res);
  return { statusCode, headers, body };
}

describe("GET /api/firm/clients?view=names", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.capturedInArrayIds = null;
    mocks.getClientCompanies.mockResolvedValue(ALL_COMPANIES);
    mocks.dbSelect.mockImplementation(() => ({
      from: () => ({
        where: async () => {
          const ids = mocks.capturedInArrayIds ?? [];
          return ALL_COMPANIES.filter((company) => ids.includes(company.id));
        },
      }),
    }));
  });

  it("returns id, name and createdAt sorted by name with X-Total-Count", async () => {
    mocks.getAccessibleCompanyIds.mockResolvedValue(null);

    const { statusCode, headers, body } = await invokeNamesView({
      id: "admin-1",
      firmRole: null,
      isAdmin: true,
    });

    expect(statusCode).toBe(200);
    expect(mocks.getAccessibleCompanyIds).toHaveBeenCalledWith("admin-1", "", true);
    expect(mocks.getClientCompanies).toHaveBeenCalledTimes(1);
    expect(headers.get("X-Total-Count")).toBe("3");

    const rows = body as Array<Record<string, unknown>>;
    expect(rows).toEqual([
      {
        id: "comp-alpha",
        name: "Alpha Consulting LLC",
        createdAt: new Date("2026-01-05T08:00:00.000Z"),
      },
      {
        id: "comp-beta",
        name: "Beta Logistics LLC",
        createdAt: new Date("2026-02-20T12:00:00.000Z"),
      },
      {
        id: "comp-zeta",
        name: "Zeta Trading LLC",
        createdAt: new Date("2026-03-10T09:00:00.000Z"),
      },
    ]);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(["createdAt", "id", "name"]);
    }
  });

  it("restricts rows to accessible company ids for non-admin staff", async () => {
    mocks.getAccessibleCompanyIds.mockResolvedValue(["comp-zeta", "comp-alpha"]);

    const { statusCode, headers, body } = await invokeNamesView({
      id: "staff-1",
      firmRole: "preparer",
      isAdmin: false,
    });

    expect(statusCode).toBe(200);
    expect(mocks.getAccessibleCompanyIds).toHaveBeenCalledWith("staff-1", "preparer", false);
    expect(mocks.getClientCompanies).not.toHaveBeenCalled();
    expect(mocks.capturedInArrayIds).toEqual(["comp-zeta", "comp-alpha"]);
    expect(headers.get("X-Total-Count")).toBe("2");

    const rows = body as Array<Record<string, unknown>>;
    expect(rows).toEqual([
      {
        id: "comp-alpha",
        name: "Alpha Consulting LLC",
        createdAt: new Date("2026-01-05T08:00:00.000Z"),
      },
      {
        id: "comp-zeta",
        name: "Zeta Trading LLC",
        createdAt: new Date("2026-03-10T09:00:00.000Z"),
      },
    ]);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(["createdAt", "id", "name"]);
    }
  });

  it("returns an empty list and zero X-Total-Count for empty scope", async () => {
    mocks.getAccessibleCompanyIds.mockResolvedValue([]);

    const { statusCode, headers, body } = await invokeNamesView({
      id: "staff-2",
      firmRole: "viewer",
      isAdmin: false,
    });

    expect(statusCode).toBe(200);
    expect(mocks.getClientCompanies).not.toHaveBeenCalled();
    expect(mocks.dbSelect).not.toHaveBeenCalled();
    expect(body).toEqual([]);
    expect(headers.get("X-Total-Count")).toBe("0");
  });
});
