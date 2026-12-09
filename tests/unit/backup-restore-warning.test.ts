/**
 * T-774: the restore-preview payload no longer carries an English-only `warning` string. The
 * restore dialog explains merge vs replace from its own en/ar copy, so the API returns data only.
 * Drives the real route handler with the service and storage faked.
 */
import { describe, expect, it, vi } from "vitest";

const ID = "11111111-1111-4111-8111-111111111111";
const CO = "22222222-2222-4222-8222-222222222222";

vi.mock("../../server/middleware/auth", () => ({
  authMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../server/http/strict-body", () => ({
  strictBody: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../server/http/parsed-body", () => ({
  parsedBody: (req: { body: unknown }) => req.body,
}));
vi.mock("../../server/middleware/companyRolePolicy", () => ({
  getCompanyRole: async () => "owner",
}));
vi.mock("../../server/storage", () => ({
  storage: { getCompany: async () => ({ id: CO }), hasCompanyAccess: async () => true },
}));
vi.mock("../../server/services/connectors/pq", () => ({
  pq: async () => ({
    rows: [{ id: ID, companyId: CO, name: "Nightly", createdAt: "2026-12-01T00:00:00Z" }],
  }),
}));
vi.mock("../../server/services/firm/scope", () => ({
  canAccessFirmClientOrUnlinkedCustomer: async () => true,
  NR_FIRM_ID: "nr",
}));
vi.mock("../../server/platform/job-registry", () => ({
  listJobs: () => [],
  registerJob: () => undefined,
}));
vi.mock("../../server/services/security/policy", () => ({ hasRecentMfa: () => true }));
vi.mock("../../server/services/backup.service", () => ({
  BACKUP_EXCLUDED_TABLES: [],
  buildBackupManifest: vi.fn(),
  companyScopedTables: vi.fn(),
  createCompanyBackup: vi.fn(),
  exclusionReason: () => null,
  exportBackupSnapshot: vi.fn(),
  restoreBackupIntoCompany: vi.fn(),
  runScheduledBackups: vi.fn(),
  restoreCompanyBackup: async () => ({
    mode: "merge",
    tables: [],
    totals: { insert: 0, update: 0, delete: 0 },
  }),
}));

import { registerBackupRoutes } from "../../server/routes/backups.routes";

describe("T-774 restore-preview payload", () => {
  it.each(["merge", "replace"] as const)("has no warning string in %s mode", async (mode) => {
    const handlers = new Map<string, Array<(...a: unknown[]) => unknown>>();
    const app = {
      get: vi.fn(),
      put: vi.fn(),
      delete: vi.fn(),
      post: (path: string, ...h: Array<(...a: unknown[]) => unknown>) => handlers.set(path, h),
    };
    registerBackupRoutes(app as never);
    const chain = handlers.get("/api/backups/:id/restore-preview")!;
    const handler = chain[chain.length - 1];
    let done!: (b: Record<string, unknown>) => void;
    const sent = new Promise<Record<string, unknown>>((r) => (done = r));
    const req = { params: { id: ID }, body: { mode }, user: { id: "u1" } };
    const res = { json: (b: Record<string, unknown>) => done(b) };
    handler(req, res, (e: unknown) => {
      if (e) throw e;
    });
    const body = await sent;
    expect(body).not.toHaveProperty("warning");
    expect(body).toMatchObject({ backup: { id: ID, name: "Nightly" }, tables: [] });
  });
});
