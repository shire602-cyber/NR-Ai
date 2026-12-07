import { describe, expect, it } from "vitest";
import {
  buildChaseRequest,
  completenessRunPath,
  type CompletenessRun,
} from "../../client/src/pages/firm/emailIntakeCompletenessRun";

describe("T-685 completeness chase uses the inputs the result was run for", () => {
  it("builds the chase request from the captured run, not live form values", () => {
    const run: CompletenessRun<{ gaps: number }> = {
      companyId: "client-A",
      periodStart: "2026-01-01",
      periodEnd: "2026-03-31",
      data: { gaps: 3 },
    };
    // The user then changes the form to client B and another period.
    const liveForm = { companyId: "client-B", periodStart: "2026-04-01", periodEnd: "2026-06-30" };

    const req = buildChaseRequest(run);
    expect(req.path).toBe("/api/firm/email-intake/completeness/client-A/chase");
    expect(req.path).not.toContain(liveForm.companyId);
    expect(req.body).toEqual({ periodStart: "2026-01-01", periodEnd: "2026-03-31" });
  });

  it("builds the run path with encoded inputs", () => {
    expect(
      completenessRunPath({ companyId: "c/1", periodStart: "2026-01-01", periodEnd: "2026-03-31" })
    ).toBe(
      "/api/firm/email-intake/completeness/c%2F1?periodStart=2026-01-01&periodEnd=2026-03-31"
    );
  });
});
