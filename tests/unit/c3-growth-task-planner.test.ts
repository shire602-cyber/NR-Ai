import { describe, expect, it } from "vitest";
import {
  addUaeBusinessDays,
  dubaiDateString,
  dubaiDayRange,
  isUaeWeekend,
} from "../../server/services/growth/dubai-time";
import {
  followupKey,
  lifecycleKey,
  planFollowup,
  planLifecycleTasks,
  type ExistingTask,
} from "../../server/services/growth/task-planner";
import { nextAttemptDelayMs } from "../../server/services/growth/task-generator";
import type { TimelineEvent } from "../../server/services/growth/activation-timeline";

const CO = "00000000-0000-4000-8000-000000000001";
let n = 0;
const ev = (eventType: string, iso: string, ref = "in_1"): TimelineEvent => ({
  id: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
  eventType,
  companyId: CO,
  firmId: null,
  occurredAt: new Date(iso),
  source: "stripe",
  sourceRef: ref,
});
const pay = (iso: string, ref = "in_1") => ev("payment_cleared", iso, ref);
const act = (iso: string) => ev("first_eligible_action", iso, "inv-1");

const plan = (
  events: TimelineEvent[],
  now: string,
  existing: ExistingTask[] = [],
  cls = "production"
) => planLifecycleTasks({ companyId: CO, classification: cls, events, existing }, new Date(now));
const kinds = (p: ReturnType<typeof plan>) => p.create.map((t) => `${t.kind}:${t.status}`);
const iso = (s: string) => new Date(s).toISOString();

describe("[C3] Dubai time and UAE business days", () => {
  it("treats Saturday and Sunday in Dubai as the weekend (Friday is a working day)", () => {
    expect(isUaeWeekend(new Date("2027-03-12T10:00:00+04:00"))).toBe(false); // Friday
    expect(isUaeWeekend(new Date("2027-03-13T10:00:00+04:00"))).toBe(true); // Saturday
    expect(isUaeWeekend(new Date("2027-03-14T10:00:00+04:00"))).toBe(true); // Sunday
    expect(isUaeWeekend(new Date("2027-03-15T10:00:00+04:00"))).toBe(false); // Monday
  });

  it("uses the Dubai date, not UTC (23:30 UTC Friday is already Saturday in Dubai)", () => {
    expect(dubaiDateString(new Date("2027-03-12T23:30:00Z"))).toBe("2027-03-13");
    expect(isUaeWeekend(new Date("2027-03-12T23:30:00Z"))).toBe(true);
    const { start, end } = dubaiDayRange(new Date("2027-03-12T23:30:00Z"));
    expect(start.toISOString()).toBe("2027-03-12T20:00:00.000Z");
    expect(end.toISOString()).toBe("2027-03-13T20:00:00.000Z");
  });

  it("adds one business day across a weekend and keeps the Dubai wall-clock time", () => {
    // Thursday -> Friday
    expect(addUaeBusinessDays(new Date("2027-03-11T15:00:00+04:00"), 1).toISOString()).toBe(
      iso("2027-03-12T15:00:00+04:00")
    );
    // Friday -> Monday
    expect(addUaeBusinessDays(new Date("2027-03-12T15:00:00+04:00"), 1).toISOString()).toBe(
      iso("2027-03-15T15:00:00+04:00")
    );
    // Saturday and Sunday -> Monday
    expect(addUaeBusinessDays(new Date("2027-03-13T10:00:00+04:00"), 1).toISOString()).toBe(
      iso("2027-03-15T10:00:00+04:00")
    );
    expect(addUaeBusinessDays(new Date("2027-03-14T10:00:00+04:00"), 1).toISOString()).toBe(
      iso("2027-03-15T10:00:00+04:00")
    );
  });

  it("crosses a month and year boundary", () => {
    expect(addUaeBusinessDays(new Date("2027-07-30T09:00:00+04:00"), 1).toISOString()).toBe(
      iso("2027-08-02T09:00:00+04:00") // Fri 30 Jul -> Mon 2 Aug
    );
    expect(addUaeBusinessDays(new Date("2027-04-29T09:00:00+04:00"), 1).toISOString()).toBe(
      iso("2027-04-30T09:00:00+04:00")
    );
    expect(addUaeBusinessDays(new Date("2027-12-31T22:30:00+04:00"), 1).toISOString()).toBe(
      iso("2028-01-03T22:30:00+04:00") // Fri 31 Dec 2027 -> Mon 3 Jan 2028
    );
  });

  it("handles a touch just after midnight Dubai (UTC is still the previous day)", () => {
    // 2027-03-11T21:00Z is Fri 12 Mar 01:00 Dubai -> due Mon 15 Mar 01:00 Dubai.
    expect(addUaeBusinessDays(new Date("2027-03-11T21:00:00Z"), 1).toISOString()).toBe(
      "2027-03-14T21:00:00.000Z"
    );
  });
});

describe("[C3] lifecycle planner: due times and anchors", () => {
  const paid = "2027-03-01T10:00:00Z";

  it("setup_24h is due exactly 24h after the payment, and not before", () => {
    expect(kinds(plan([pay(paid)], "2027-03-02T09:59:59Z"))).toEqual([]);
    const p = plan([pay(paid)], "2027-03-02T10:00:00Z");
    expect(kinds(p)).toEqual(["setup_24h:open"]);
    expect(p.create[0].dueAt.toISOString()).toBe("2027-03-02T10:00:00.000Z");
    expect(p.create[0].businessKey).toBe(lifecycleKey("setup_24h", CO));
  });

  it("migration_escalation_d7 is due payment + 7 days while there is still no first action", () => {
    const p = plan([pay(paid)], "2027-03-08T10:00:00Z");
    expect(p.create.map((t) => [t.kind, t.dueAt.toISOString()])).toEqual([
      ["setup_24h", "2027-03-02T10:00:00.000Z"],
      ["migration_escalation_d7", "2027-03-08T10:00:00.000Z"],
    ]);
  });

  it("records skipped_not_applicable (not an open task) when the first action already exists", () => {
    const p = plan([pay(paid), act("2027-03-01T12:00:00Z")], "2027-03-08T10:00:00Z");
    const byKind = Object.fromEntries(p.create.map((t) => [t.kind, t.status]));
    expect(byKind.setup_24h).toBe("skipped_not_applicable");
    expect(byKind.migration_escalation_d7).toBe("skipped_not_applicable");
    expect(p.create.find((t) => t.kind === "setup_24h")!.reason).toMatch(/first action/);
  });

  it("anchors d14, d30 and d45 on the ACTIVATION (the later of payment and first action)", () => {
    const events = [pay(paid), act("2027-03-05T08:00:00Z")]; // activated 5 Mar, not at payment
    const p = plan(events, "2027-04-25T00:00:00Z");
    const due = Object.fromEntries(p.create.map((t) => [t.kind, t.dueAt.toISOString()]));
    expect(due.support_check_d14).toBe("2027-03-19T08:00:00.000Z");
    expect(due.close_referral_d30).toBe("2027-04-04T08:00:00.000Z");
    expect(due.renewal_review_d45).toBe("2027-04-19T08:00:00.000Z");
  });

  it("creates the post-activation checkpoints only when each is reached", () => {
    const events = [pay(paid), act("2027-03-01T12:00:00Z")];
    expect(kinds(plan(events, "2027-03-15T11:59:59Z")).filter((k) => k.includes("d14"))).toEqual(
      []
    );
    expect(kinds(plan(events, "2027-03-15T12:00:00Z"))).toContain("support_check_d14:open");
    expect(kinds(plan(events, "2027-03-31T12:00:00Z"))).toContain("close_referral_d30:open");
    expect(kinds(plan(events, "2027-04-15T12:00:00Z"))).toContain("renewal_review_d45:open");
  });

  it("never plans d14/d30/d45 without an activation (a payment alone is not an activation)", () => {
    const p = plan([pay(paid)], "2027-06-01T00:00:00Z");
    expect(p.create.map((t) => t.kind).filter((k) => /d14|d30|d45/.test(k))).toEqual([]);
  });

  it("does not backfill checkpoints that are more than 90 days past", () => {
    const events = [pay("2026-01-01T00:00:00Z"), act("2026-01-01T00:00:00Z")];
    expect(plan(events, "2027-03-01T00:00:00Z").create).toEqual([]);
  });

  it("is idempotent against existing tasks: a task that exists is never planned again", () => {
    const existing: ExistingTask[] = [
      { businessKey: lifecycleKey("setup_24h", CO), status: "open" },
    ];
    expect(kinds(plan([pay(paid)], "2027-03-02T10:00:00Z", existing))).toEqual([]);
  });
});

describe("[C3] lifecycle planner: auto-close and cancel", () => {
  const paid = "2027-03-01T10:00:00Z";
  const open = (kind: Parameters<typeof lifecycleKey>[0]): ExistingTask => ({
    businessKey: lifecycleKey(kind, CO),
    status: "open",
  });

  it("auto-closes an open setup_24h and d7 when the first action arrives", () => {
    const p = plan([pay(paid), act("2027-03-03T10:00:00Z")], "2027-03-03T11:00:00Z", [
      open("setup_24h"),
      open("migration_escalation_d7"),
    ]);
    expect(p.close.map((c) => [c.businessKey, c.mode])).toEqual([
      [lifecycleKey("setup_24h", CO), "auto_close"],
      [lifecycleKey("migration_escalation_d7", CO), "auto_close"],
    ]);
    expect(p.close[0].reason).toMatch(/first action/);
  });

  it("does not touch a task a person already closed", () => {
    const done: ExistingTask = { businessKey: lifecycleKey("setup_24h", CO), status: "done" };
    const p = plan([pay(paid), act("2027-03-03T10:00:00Z")], "2027-03-04T00:00:00Z", [done]);
    expect(p.close).toEqual([]);
  });

  it("cancels open tasks when the payment is fully refunded", () => {
    const p = plan(
      [pay(paid), ev("payment_refunded", "2027-03-02T00:00:00Z")],
      "2027-03-02T12:00:00Z",
      [open("setup_24h")]
    );
    expect(p.close).toEqual([
      expect.objectContaining({ businessKey: lifecycleKey("setup_24h", CO), mode: "cancel" }),
    ]);
    expect(p.create).toEqual([]);
  });

  it("cancels open post-activation tasks after a correction, a loss or a refund", () => {
    const base = [pay(paid), act("2027-03-01T12:00:00Z")];
    for (const closer of ["correction", "entity_lost", "payment_refunded"]) {
      const p = plan([...base, ev(closer, "2027-03-20T00:00:00Z")], "2027-03-21T00:00:00Z", [
        open("support_check_d14"),
        open("close_referral_d30"),
      ]);
      expect(
        p.close.map((c) => c.mode),
        closer
      ).toEqual(["cancel", "cancel"]);
    }
  });

  it("cancels every open task and plans nothing for a non-production company", () => {
    for (const cls of ["staff_demo", "sandbox", "internal_test"]) {
      const p = plan(
        [pay(paid), act("2027-03-01T12:00:00Z")],
        "2027-05-01T00:00:00Z",
        [open("support_check_d14")],
        cls
      );
      expect(p.create, cls).toEqual([]);
      expect(
        p.close.map((c) => c.mode),
        cls
      ).toEqual(["cancel"]);
    }
  });
});

describe("[C3] referral follow-up planner", () => {
  const base = {
    prospectId: "00000000-0000-4000-8000-0000000000aa",
    touchId: "00000000-0000-4000-8000-0000000000bb",
    touchSource: "abc_crm",
    touchReceivedAt: new Date("2027-03-12T15:00:00+04:00"), // Friday
    stage: "new",
    suppressed: false,
    merged: false,
    existing: null as ExistingTask | null,
  };
  const now = new Date("2027-03-12T16:00:00+04:00");

  it("plans one task per touch due one UAE business day later (Friday -> Monday)", () => {
    const p = planFollowup(base, now);
    expect(p.create).toHaveLength(1);
    expect(p.create[0].businessKey).toBe(followupKey(base.prospectId, base.touchId));
    expect(p.create[0].dueAt.toISOString()).toBe(iso("2027-03-15T15:00:00+04:00"));
  });

  it("covers the three referral sources and ignores the others", () => {
    for (const s of ["abc_crm", "nr_referral", "practice_referral"]) {
      expect(planFollowup({ ...base, touchSource: s }, now).create).toHaveLength(1);
    }
    for (const s of ["funnelloop", "inbound_form", "direct", "csv_import"]) {
      expect(planFollowup({ ...base, touchSource: s }, now).create).toEqual([]);
    }
  });

  it("plans nothing when the prospect already left stage new, opted out or merged", () => {
    expect(planFollowup({ ...base, stage: "qualified" }, now).create).toEqual([]);
    expect(planFollowup({ ...base, suppressed: true }, now).create).toEqual([]);
    expect(planFollowup({ ...base, merged: true }, now).create).toEqual([]);
  });

  it("auto-closes a live task when the prospect leaves stage new, and leaves a done task alone", () => {
    const live: ExistingTask = {
      businessKey: followupKey(base.prospectId, base.touchId),
      status: "open",
    };
    const closed = planFollowup({ ...base, stage: "qualified", existing: live }, now);
    expect(closed.close).toEqual([expect.objectContaining({ mode: "auto_close" })]);
    expect(closed.close[0].reason).toMatch(/qualified/);
    const done = { ...live, status: "done" as const };
    expect(planFollowup({ ...base, stage: "qualified", existing: done }, now).close).toEqual([]);
    expect(planFollowup({ ...base, existing: live }, now)).toEqual({ create: [], close: [] });
  });
});

describe("[C3] generator retry backoff", () => {
  it("doubles from 5 minutes and caps at 6 hours", () => {
    expect([1, 2, 3, 4].map(nextAttemptDelayMs)).toEqual([300_000, 600_000, 1_200_000, 2_400_000]);
    expect(nextAttemptDelayMs(20)).toBe(6 * 3_600_000);
    expect(nextAttemptDelayMs(0)).toBe(300_000);
  });
});
