/**
 * T-469: model output of the AI anomaly scan is validated before alerts are saved. A bad
 * confidence used to make Postgres throw on the `real` column after earlier alerts were saved.
 * The model provider is stubbed; nothing here calls a real model.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const INV = "11111111-1111-4111-8111-111111111111";
const stored = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("../../server/storage", () => ({
  storage: {
    hasCompanyAccess: vi.fn(async () => true),
    getInvoicesForAnomalyScan: vi.fn(async () => []),
    getReceiptsForAnomalyScan: vi.fn(async () => []),
    getInvoice: vi.fn(async () => ({ id: "11111111-1111-4111-8111-111111111111" })),
    getReceipt: vi.fn(async () => undefined),
    getJournalEntry: vi.fn(async () => undefined),
    createAnomalyAlertIfNew: vi.fn(async (data: Record<string, unknown>) => {
      stored.push(data);
      return { id: "alert", ...data };
    }),
  },
}));
vi.mock("../../server/db", () => ({ pool: { query: vi.fn(async () => ({ rows: [] })) } }));

import {
  handlePostAiDetectAnomalies,
  normalizeAnomalyFinding,
  parseAnomalyCompletion,
} from "../../server/routes/ai/anomalies";

const finding = (over: Record<string, unknown>) => ({
  type: "unusual_amount",
  severity: "high",
  title: "Title",
  description: "Description",
  entityType: "invoice",
  confidence: 0.5,
  ...over,
});

async function run(content: string) {
  const create = vi.fn(async (_a: unknown) => ({ choices: [{ message: { content } }] }));
  const handler = handlePostAiDetectAnomalies({
    getAI: (() => ({ chat: { completions: { create } } })) as never,
  });
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  await handler(
    { body: { companyId: "co-1" }, user: { id: "u1" } } as never,
    { json, status } as never
  );
  return { json, status };
}

describe("normalizeAnomalyFinding", () => {
  it("maps a percent confidence, numeric strings and rejects the rest to null", () => {
    const c = (confidence: unknown) => normalizeAnomalyFinding(finding({ confidence }))!.confidence;
    expect(c(0.85)).toBe(0.85);
    expect(c(85)).toBeCloseTo(0.85);
    expect(c("85%")).toBeCloseTo(0.85);
    expect(c("0.7")).toBe(0.7);
    expect(c(250)).toBe(1);
    expect(c("high")).toBeNull();
    expect(c(-1)).toBeNull();
    expect(c(Number.NaN)).toBeNull();
    expect(c(null)).toBeNull();
    expect(c(undefined)).toBeNull();
  });

  it("defaults a bad severity to medium and keeps the four valid ones", () => {
    const s = (severity: unknown) => normalizeAnomalyFinding(finding({ severity }))!.severity;
    expect(s("URGENT")).toBe("medium");
    expect(s(3)).toBe("medium");
    expect(s(undefined)).toBe("medium");
    expect(s(" Critical ")).toBe("critical");
    expect(s("low")).toBe("low");
  });

  it("drops an unknown entityType and keeps the allowed ones", () => {
    const e = (entityType: unknown) => normalizeAnomalyFinding(finding({ entityType }))!.entityType;
    expect(e("vendor")).toBeUndefined();
    expect(e(7)).toBeUndefined();
    expect(e("Invoice")).toBe("invoice");
    expect(e("journal_entry")).toBe("journal_entry");
    expect(e("receipt")).toBe("receipt");
  });

  it("maps the prompt's type names to the stored vocabulary and rejects unknown types", () => {
    const t = (type: unknown) => normalizeAnomalyFinding(finding({ type }))?.type ?? null;
    expect(t("timing")).toBe("unusual_timing");
    expect(t("category_mismatch")).toBe("unusual_category");
    expect(t("duplicate")).toBe("duplicate");
    expect(t("potential_fraud")).toBe("potential_fraud");
    expect(t("something else")).toBeNull();
    expect(t(undefined)).toBeNull();
    expect(normalizeAnomalyFinding("nope")).toBeNull();
    expect(normalizeAnomalyFinding(null)).toBeNull();
    expect(normalizeAnomalyFinding([])).toBeNull();
  });
});

describe("parseAnomalyCompletion", () => {
  it("returns an empty object for malformed or non-object JSON", () => {
    expect(parseAnomalyCompletion("{not json")).toEqual({});
    expect(parseAnomalyCompletion("[1,2]")).toEqual({});
    expect(parseAnomalyCompletion("null")).toEqual({});
    expect(parseAnomalyCompletion(null)).toEqual({});
    expect(parseAnomalyCompletion('{"anomalies":[]}')).toEqual({ anomalies: [] });
  });
});

describe("POST /api/ai/detect-anomalies output validation", () => {
  beforeEach(() => {
    stored.length = 0;
  });

  it("answers 200 and saves the good items with the bad fields normalised", async () => {
    const { json, status } = await run(
      JSON.stringify({
        anomalies: [
          finding({ title: "A", confidence: "high", severity: "urgent", entityType: "vendor" }),
          finding({ title: "B", type: "timing", confidence: "85%", entityId: INV }),
          finding({ title: "C", type: "category_mismatch", confidence: 90 }),
          null,
          "garbage",
          finding({ title: "D", type: "made_up_type" }),
          finding({ title: "E", description: undefined }),
        ],
      })
    );
    expect(status).not.toHaveBeenCalled();
    expect(stored.map((s) => s.title)).toEqual(["A", "B", "C"]);
    expect(stored[0]).toMatchObject({
      severity: "medium",
      aiConfidence: null,
      relatedEntityType: undefined,
    });
    expect(stored[1]).toMatchObject({
      type: "unusual_timing",
      severity: "high",
      relatedEntityType: "invoice",
      relatedEntityId: INV,
    });
    expect(stored[1].aiConfidence).toBeCloseTo(0.85);
    expect(stored[2]).toMatchObject({ type: "unusual_category" });
    expect(stored[2].aiConfidence).toBeCloseTo(0.9);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ alertsCreated: 3 }));
  });

  it("returns 200 with no alerts for malformed JSON", async () => {
    const { json, status } = await run("this is not json");
    expect(status).not.toHaveBeenCalled();
    expect(stored).toHaveLength(0);
    expect(json).toHaveBeenCalledWith({ anomalies: [], alertsCreated: 0 });
  });
});
