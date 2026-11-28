import { describe, expect, it } from "vitest";
import {
  reduceEntityTimeline,
  rollForwardWindow,
  type TimelineEvent,
} from "../../server/services/growth/activation-timeline";
import { validateGrowthEvent } from "../../server/services/growth/activation-ledger";

let n = 0;
const ev = (
  eventType: string,
  at: string,
  sourceRef: string | null = null,
  source = "stripe"
): TimelineEvent => ({
  id: `e${String(++n).padStart(3, "0")}`,
  eventType,
  companyId: "c1",
  firmId: null,
  occurredAt: new Date(at),
  source,
  sourceRef,
});
const kinds = (events: TimelineEvent[]) =>
  reduceEntityTimeline(events).transitions.map((t) => t.kind);

describe("C2 activation timeline reducer", () => {
  it("activates once, at the later of payment and action, in either order", () => {
    const p = ev("payment_cleared", "2027-01-02T00:00:00Z", "in_1");
    const a = ev("first_eligible_action", "2027-01-05T00:00:00Z");
    for (const events of [
      [p, a],
      [a, p],
    ]) {
      const t = reduceEntityTimeline(events);
      expect(t.transitions.map((x) => x.kind)).toEqual(["new"]);
      expect(t.firstActivation?.activatedAt.toISOString()).toBe("2027-01-05T00:00:00.000Z");
      expect(t.firstActivation?.paymentEventId).toBe(p.id);
      expect(t.state).toBe("active");
    }
  });

  it("needs both a payment and an action; ignores excluded and derived marker types", () => {
    expect(kinds([ev("payment_cleared", "2027-01-02T00:00:00Z", "in_1")])).toEqual([]);
    expect(
      kinds([
        ev("sandbox_activity", "2027-01-02T00:00:00Z"),
        ev("entity_reactivated", "2027-01-02T00:00:00Z"),
        ev("payment_cleared", "2027-01-02T00:00:00Z", "in_1"),
      ])
    ).toEqual([]);
  });

  it("a full refund of the only payment is a correction; refunding one of two is not", () => {
    const base = [
      ev("payment_cleared", "2027-01-02T00:00:00Z", "in_1"),
      ev("first_eligible_action", "2027-01-03T00:00:00Z"),
    ];
    const only = reduceEntityTimeline([
      ...base,
      ev("payment_refunded", "2027-02-01T00:00:00Z", "in_1"),
    ]);
    expect(only.transitions.map((x) => [x.kind, x.cause])).toEqual([
      ["new", "activation"],
      ["corrected", "refund"],
    ]);
    expect(only.state).toBe("reversed");
    const two = reduceEntityTimeline([
      ...base,
      ev("payment_cleared", "2027-01-10T00:00:00Z", "in_2"),
      ev("payment_refunded", "2027-02-01T00:00:00Z", "in_1"),
    ]);
    expect(two.transitions.map((x) => x.kind)).toEqual(["new"]);
    expect(two.state).toBe("active");
  });

  it("a refund of an unknown payment changes nothing; a refund that precedes its payment keeps it dead", () => {
    expect(
      kinds([
        ev("payment_cleared", "2027-01-02T00:00:00Z", "in_1"),
        ev("first_eligible_action", "2027-01-03T00:00:00Z"),
        ev("payment_refunded", "2027-01-04T00:00:00Z", "in_other"),
      ])
    ).toEqual(["new"]);
    expect(
      kinds([
        ev("payment_refunded", "2027-01-01T00:00:00Z", "in_1"),
        ev("payment_cleared", "2027-01-02T00:00:00Z", "in_1"),
        ev("first_eligible_action", "2027-01-03T00:00:00Z"),
      ])
    ).toEqual([]);
  });

  it("lost then paid again is a reactivation, never a second new; losing again is a second loss", () => {
    const t = reduceEntityTimeline([
      ev("payment_cleared", "2027-01-02T00:00:00Z", "in_1"),
      ev("first_eligible_action", "2027-01-03T00:00:00Z"),
      ev("entity_lost", "2027-02-01T00:00:00Z", "sub_1"),
      ev("entity_lost", "2027-02-02T00:00:00Z", "sub_1b"), // not active: no second loss
      ev("payment_cleared", "2027-03-01T00:00:00Z", "in_2"),
      ev("entity_lost", "2027-04-01T00:00:00Z", "sub_2"),
      ev("payment_cleared", "2027-05-01T00:00:00Z", "in_3"),
    ]);
    expect(t.transitions.map((x) => x.kind)).toEqual([
      "new",
      "lost",
      "reactivated",
      "lost",
      "reactivated",
    ]);
    expect(t.transitions.filter((x) => x.kind === "new")).toHaveLength(1);
    expect(t.state).toBe("active");
  });

  it("the loss consumes earlier payments: only a payment after the loss reactivates", () => {
    const t = reduceEntityTimeline([
      ev("payment_cleared", "2027-01-02T00:00:00Z", "in_1"),
      ev("first_eligible_action", "2027-01-03T00:00:00Z"),
      ev("entity_lost", "2027-02-01T00:00:00Z", "sub_1"),
    ]);
    expect(t.state).toBe("lost");
    expect(t.transitions.map((x) => x.kind)).toEqual(["new", "lost"]);
  });

  it("an admin correction reverses an active entity and a later payment reactivates it", () => {
    const t = reduceEntityTimeline([
      ev("payment_cleared", "2027-01-02T00:00:00Z", "in_1"),
      ev("first_eligible_action", "2027-01-03T00:00:00Z"),
      ev("correction", "2027-02-01T00:00:00Z", "C-1", "admin"),
      ev("payment_cleared", "2027-03-01T00:00:00Z", "in_2"),
    ]);
    expect(t.transitions.map((x) => [x.kind, x.cause])).toEqual([
      ["new", "activation"],
      ["corrected", "admin_correction"],
      ["reactivated", "activation"],
    ]);
  });

  it("is order independent for events with different timestamps", () => {
    const list = [
      ev("payment_cleared", "2027-01-02T00:00:00Z", "in_1"),
      ev("first_eligible_action", "2027-01-03T00:00:00Z"),
      ev("entity_lost", "2027-02-01T00:00:00Z", "sub_1"),
      ev("payment_cleared", "2027-03-01T00:00:00Z", "in_2"),
    ];
    const forward = reduceEntityTimeline(list).transitions.map((x) => x.kind);
    const reversed = reduceEntityTimeline([...list].reverse()).transitions.map((x) => x.kind);
    expect(reversed).toEqual(forward);
  });
});

describe("C2 roll-forward window", () => {
  const T = (iso: string) => new Date(iso);
  const entity = (
    cohort: "new" | "adoption",
    ...ts: Array<
      [import("../../server/services/growth/activation-timeline").TransitionKind, string]
    >
  ) => ({
    cohort,
    transitions: ts.map(([kind, at], i) => ({
      kind,
      at: T(at),
      eventId: `x${i}`,
      cause: "activation" as const,
    })),
  });

  it("opening + new + reactivated - lost - corrections = closing, per cohort", () => {
    const start = T("2027-03-01T00:00:00Z");
    const end = T("2027-04-01T00:00:00Z");
    const rf = rollForwardWindow(
      "2027-03",
      [
        entity("new", ["new", "2027-01-05T00:00:00Z"]), // active at opening, still active
        entity("new", ["new", "2027-01-06T00:00:00Z"], ["lost", "2027-03-10T00:00:00Z"]),
        entity(
          "new",
          ["new", "2027-01-07T00:00:00Z"],
          ["lost", "2027-02-10T00:00:00Z"],
          ["reactivated", "2027-03-15T00:00:00Z"]
        ),
        entity("new", ["new", "2027-03-02T00:00:00Z"]),
        entity("adoption", ["new", "2027-03-03T00:00:00Z"], ["corrected", "2027-03-20T00:00:00Z"]),
        entity("adoption", ["new", "2027-04-02T00:00:00Z"]), // after the window
      ],
      start,
      end
    );
    expect(rf.new).toEqual({
      opening: 2,
      newActivations: 1,
      reactivated: 1,
      lost: 1,
      corrections: 0,
      closing: 3,
    });
    expect(rf.adoption).toEqual({
      opening: 0,
      newActivations: 1,
      reactivated: 0,
      lost: 0,
      corrections: 1,
      closing: 0,
    });
    expect(rf.total.closing).toBe(3);
    expect(
      rf.total.opening +
        rf.total.newActivations +
        rf.total.reactivated -
        rf.total.lost -
        rf.total.corrections
    ).toBe(rf.total.closing);
  });

  it("uses a half-open window: an event at the start counts, one at the end does not", () => {
    const start = T("2027-03-01T00:00:00Z");
    const end = T("2027-04-01T00:00:00Z");
    const rf = rollForwardWindow(
      "2027-03",
      [
        entity("new", ["new", "2027-03-01T00:00:00Z"]),
        entity("new", ["new", "2027-04-01T00:00:00Z"]),
      ],
      start,
      end
    );
    expect(rf.new.newActivations).toBe(1);
    expect(rf.new.closing).toBe(1);
  });
});

describe("C2 lifecycle event validation", () => {
  const base = { idempotencyKey: "k", companyId: "c1", occurredAt: new Date() };
  it("requires a reason on corrections and a payment reference on refunds", () => {
    expect(() =>
      validateGrowthEvent({ ...base, eventType: "correction", source: "admin" })
    ).toThrow();
    expect(() =>
      validateGrowthEvent({ ...base, eventType: "correction", source: "admin", reason: "dup" })
    ).not.toThrow();
    expect(() =>
      validateGrowthEvent({ ...base, eventType: "payment_refunded", source: "stripe" })
    ).toThrow();
    expect(() =>
      validateGrowthEvent({
        ...base,
        eventType: "payment_refunded",
        source: "stripe",
        sourceRef: "in_1",
      })
    ).not.toThrow();
  });
  it("amounts are integer fils", () => {
    const evt = { ...base, eventType: "payment_cleared" as const, source: "offline_nr" };
    expect(() => validateGrowthEvent({ ...evt, amountFils: 49_000 })).not.toThrow();
    expect(() => validateGrowthEvent({ ...evt, amountFils: 490.5 })).toThrow();
    expect(() => validateGrowthEvent({ ...evt, amountFils: -1 })).toThrow();
  });
});
