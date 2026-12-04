import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// T-233. Source-inspection test: Railway reads its healthcheck from the dashboard, so the checked-in
// record (deploy/railway-service-settings.json) and server/app.ts are the only artefacts there is to
// assert on; there is no Railway runtime to exercise in a unit test.
const root = join(__dirname, "..", "..");

describe("T-233 Railway healthcheck", () => {
  const settings = JSON.parse(
    readFileSync(join(root, "deploy", "railway-service-settings.json"), "utf8")
  );

  it("records /health/ready with a bounded timeout and on-failure restarts", () => {
    expect(settings.shared.healthcheckPath).toBe("/health/ready");
    expect(settings.shared.healthcheckTimeout).toBeGreaterThanOrEqual(60);
    expect(settings.shared.healthcheckTimeout).toBeLessThanOrEqual(120);
    expect(settings.shared.restartPolicyType).toBe("ON_FAILURE");
    expect(settings.shared.restartPolicyMaxRetries).toBeGreaterThan(0);
  });

  it("serves that route from server/app.ts", () => {
    const app = readFileSync(join(root, "server", "app.ts"), "utf8");
    expect(app).toContain('"/health/ready"');
  });
});
