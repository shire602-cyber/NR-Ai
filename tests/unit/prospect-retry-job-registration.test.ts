import { beforeEach, describe, expect, it, vi } from "vitest";

// Only the db client is mocked (it needs DATABASE_URL); the job registry is the real module so a
// missing import in registerProspectRetryJob (a boot-only path) fails here instead of at boot.
vi.mock("../../server/db", () => ({
  db: {},
  pool: { query: vi.fn(async () => ({ rows: [] })) },
  rowsFromResult: (r: unknown) => r,
}));

import { listJobs, resetJobs } from "../../server/platform/job-registry";
import { registerProspectRetryJob } from "../../server/services/growth/prospect-sync";

describe("registerProspectRetryJob", () => {
  beforeEach(() => resetJobs());

  it("registers growth.prospectSyncRetry exactly once, even when called twice", () => {
    expect(() => {
      registerProspectRetryJob();
      registerProspectRetryJob();
    }).not.toThrow();
    const matches = listJobs().filter((j) => j.name === "growth.prospectSyncRetry");
    expect(matches).toHaveLength(1);
    expect(matches[0].cron).toBe("*/5 * * * *");
  });
});
