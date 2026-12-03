/**
 * T-326: pure behaviour of the AI anomaly scan helpers (dedupe key and bounded payload).
 */
import { describe, expect, it } from "vitest";
import {
  ANOMALY_PAYLOAD_MAX_CHARS,
  anomalyDedupeKey,
  buildAnomalyPayload,
} from "../../server/routes/ai/anomalies";

describe("anomalyDedupeKey", () => {
  it("collapses spaces, tabs, newlines and casing in the title fallback", () => {
    const a = anomalyDedupeKey(
      "Unusual_Amount ",
      "invoice",
      undefined,
      "  Unusual \t amount\n\nhere "
    );
    const b = anomalyDedupeKey("unusual_amount", "invoice", undefined, "unusual amount here");
    expect(a).toBe("ai:unusual_amount:title:unusual amount here");
    expect(b).toBe(a);
  });

  it("keys on the entity and is case-insensitive for the id", () => {
    const id = "ABCDEF12-3456-7890-ABCD-EF1234567890";
    const upper = anomalyDedupeKey("duplicate", "Invoice", id, "x");
    const lower = anomalyDedupeKey("duplicate", "invoice", id.toLowerCase(), "y");
    expect(upper).toBe(`ai:duplicate:invoice:${id.toLowerCase()}`);
    expect(lower).toBe(upper);
  });

  it("gives the same key to 'A duplicates B' and 'B duplicates A'", () => {
    const a = "aaaaaaaa-3456-4890-8bcd-ef1234567890";
    const b = "bbbbbbbb-3456-4890-8bcd-ef1234567890";
    const ab = anomalyDedupeKey("duplicate", "invoice", a, "x", b);
    const ba = anomalyDedupeKey("duplicate", "invoice", b, "y", a.toUpperCase());
    expect(ab).toBe(`ai:duplicate:invoice:${a}|${b}`);
    expect(ba).toBe(ab);
    expect(anomalyDedupeKey("unusual_amount", "invoice", a, "x", b)).toBe(
      `ai:unusual_amount:invoice:${a}`
    );
  });

  it("falls back to the title when there is no entity id", () => {
    expect(anomalyDedupeKey("timing", "receipt", undefined, "Late Night")).toBe(
      "ai:timing:title:late night"
    );
    expect(anomalyDedupeKey("timing", undefined, undefined, undefined)).toBe("ai:timing:title:");
  });
});

const inv = (n: number) => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  customerName: `Customer ${n} ${"x".repeat(60)}`,
  total: 1000 + n,
  date: "2026-01-01T00:00:00.000Z",
  number: `INV-${n}`,
});
const rec = (n: number) => ({
  id: `11111111-1111-4111-8111-${String(n).padStart(12, "0")}`,
  merchant: `Merchant ${n} ${"y".repeat(60)}`,
  amount: 50 + n,
  date: "2026-01-01T00:00:00.000Z",
  category: `Category ${n} ${"z".repeat(60)}`,
});

describe("buildAnomalyPayload", () => {
  it("passes an under-budget input through unchanged", () => {
    const invoices = [inv(1), inv(2)];
    const receipts = [rec(1)];
    const out = buildAnomalyPayload(invoices, receipts);
    const parsed = JSON.parse(out.json);
    expect(parsed.invoices).toHaveLength(2);
    expect(parsed.expenses).toHaveLength(1);
    expect(out.invoices).toEqual(invoices);
    expect(out.receipts).toEqual(receipts);
  });

  it("keeps an oversize input valid, bounded and balanced between both kinds", () => {
    const invoices = Array.from({ length: 200 }, (_, i) => inv(i));
    const receipts = Array.from({ length: 200 }, (_, i) => rec(i));
    const out = buildAnomalyPayload(invoices, receipts);
    expect(out.json.length).toBeLessThanOrEqual(55_000);
    expect(out.json.length).toBeLessThanOrEqual(ANOMALY_PAYLOAD_MAX_CHARS);
    const parsed = JSON.parse(out.json);
    const total = parsed.invoices.length + parsed.expenses.length;
    expect(total).toBeGreaterThan(0);
    expect(total).toBeLessThan(400);
    expect(parsed.invoices.length / total).toBeGreaterThanOrEqual(0.4);
    expect(parsed.expenses.length / total).toBeGreaterThanOrEqual(0.4);
    // Whole records, newest kept: the returned rows are a prefix of the input.
    expect(out.invoices).toEqual(invoices.slice(0, parsed.invoices.length));
    expect(out.receipts).toEqual(receipts.slice(0, parsed.expenses.length));
    for (const r of parsed.invoices) expect(typeof r.id).toBe("string");
  });
});
