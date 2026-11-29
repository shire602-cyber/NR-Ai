// C4 founder dashboard: pure plan / actual / net / capacity reducer (no database).
import { describe, expect, it } from "vitest";
import {
  ORIGINAL_BUDGET_SEED,
  actualsFromItems,
  buildFounderRows,
  diffFounderActuals,
  emptyChannelCounts,
  monthRange,
  planMonthsFromRows,
  requiredDeliveryHours,
  seedToTargetRows,
  unavailableActuals,
  type ActualItem,
} from "../../server/services/growth/founder-plan";

const CUM_NET = [7, 19, 37, 62, 94, 133, 180, 235, 296, 364, 439, 525];
const MONTHS = monthRange("2026-12", "2027-11");

function seededPlan() {
  return planMonthsFromRows(seedToTargetRows());
}

const item = (over: Partial<ActualItem> & Pick<ActualItem, "kind" | "month">): ActualItem => ({
  cohort: "new",
  companyId: "c-" + Math.random().toString(36).slice(2),
  channel: "partner",
  at: `${over.month}-10T00:00:00.000Z`,
  receivedAt: `${over.month}-11T00:00:00.000Z`,
  activationId: null,
  eventIds: ["e"],
  ...over,
});

describe("C4 founder plan reducer: seeded original budget", () => {
  const rows = buildFounderRows({
    months: MONTHS,
    plan: seededPlan(),
    actuals: actualsFromItems(MONTHS, []),
  });

  it("[C4] reproduces the yearly totals exactly: 570 gross, 45 loss, 525 net", () => {
    const gross = rows.reduce((s, r) => s + (r.plan?.grossTotal ?? 0), 0);
    const loss = rows.reduce((s, r) => s + (r.plan?.lossBudget ?? 0), 0);
    expect(gross).toBe(570);
    expect(loss).toBe(45);
    expect(gross - loss).toBe(525);
    const byChannel = (c: "partner" | "abc_nr" | "direct" | "inbound") =>
      rows.reduce((s, r) => s + (r.plan?.grossByChannel[c] ?? 0), 0);
    expect([
      byChannel("partner"),
      byChannel("abc_nr"),
      byChannel("direct"),
      byChannel("inbound"),
    ]).toEqual([250, 130, 100, 90]);
  });

  it("[C4] every monthly cumulative net matches the table and Nov is 525", () => {
    expect(rows.map((r) => r.cumulative.planNet)).toEqual(CUM_NET);
    expect(rows[rows.length - 1].cumulative.planNet).toBe(525);
    expect(rows.map((r) => r.plan?.grossTotal)).toEqual([
      7, 12, 19, 26, 34, 42, 51, 60, 67, 75, 83, 94,
    ]);
    expect(rows.map((r) => r.plan?.lossBudget)).toEqual([0, 0, 1, 1, 2, 3, 4, 5, 6, 7, 8, 8]);
  });

  it("[C4] seed table has no opening-universe figure baked in", () => {
    expect(ORIGINAL_BUDGET_SEED).toHaveLength(12);
    const numbers = ORIGINAL_BUDGET_SEED.flatMap((m) => [
      m.partner,
      m.abc_nr,
      m.direct,
      m.inbound,
      m.loss,
    ]);
    expect(numbers).not.toContain(70);
  });

  it("[C4] capacity: 94 x 2 x 1.3 = 244.4 h; shortfall only when available is provided and lower", () => {
    expect(requiredDeliveryHours(94)).toBe(244.4);
    const nov = rows[rows.length - 1];
    expect(nov.capacity.plan?.requiredHours).toEqual({ state: "ok", value: 244.4 });
    expect(nov.capacity.plan?.capacityShortfall).toBeNull();

    const plan = seededPlan();
    plan["2027-11"].availableStaffHours = 200;
    plan["2027-10"].availableStaffHours = 500;
    const withHours = buildFounderRows({
      months: MONTHS,
      plan,
      actuals: actualsFromItems(MONTHS, []),
    });
    expect(withHours[11].capacity.plan?.capacityShortfall).toBe(true);
    expect(withHours[10].capacity.plan?.capacityShortfall).toBe(false);
    // Zero actual activations need 0 hours: no shortfall against 200 available.
    expect(withHours[11].capacity.actual.requiredHours).toEqual({ state: "ok", value: 0 });
    expect(withHours[11].capacity.actual.capacityShortfall).toBe(false);
  });
});

describe("C4 founder plan reducer: actuals", () => {
  it("[C4] net = new + reactivated - lost - corrections; adoption is separate and never in gross or net", () => {
    const items: ActualItem[] = [
      item({ kind: "new", month: "2026-12", channel: "partner" }),
      item({ kind: "new", month: "2026-12", channel: "direct" }),
      item({ kind: "new", month: "2026-12", channel: "unattributed" }),
      item({ kind: "new", month: "2026-12", cohort: "adoption", channel: "unattributed" }),
      item({ kind: "reactivated", month: "2026-12" }),
      item({ kind: "lost", month: "2026-12" }),
      item({ kind: "corrected", month: "2026-12" }),
      item({ kind: "lost", month: "2026-12", cohort: "adoption" }),
    ];
    const months = monthRange("2026-12", "2027-01");
    const rows = buildFounderRows({
      months,
      plan: seededPlan(),
      actuals: actualsFromItems(months, items),
    });
    const dec = rows[0];
    expect(dec.actual.newActivations).toMatchObject({
      state: "ok",
      value: 3,
      byChannel: { partner: 1, direct: 1, unattributed: 1, abc_nr: 0, inbound: 0 },
    });
    expect(dec.actual.adoption).toMatchObject({
      state: "ok",
      value: 1,
      movements: { lost: 1, reactivated: 0, corrections: 0 },
    });
    expect(dec.actual.net).toMatchObject({ state: "ok", value: 3 + 1 - 1 - 1 });
    expect(dec.variance.newGross).toEqual({ state: "ok", value: 3 - 7 });
    expect(dec.cumulative.actualNet).toEqual({ state: "ok", value: 2 });
    expect(dec.cumulative.variance).toEqual({ state: "ok", value: 2 - 7 });
    // Jan has no activity: zero, but still ok, and the cumulative carries over.
    expect(rows[1].actual.newActivations).toMatchObject({ state: "ok", value: 0 });
    expect(rows[1].cumulative.actualNet).toEqual({ state: "ok", value: 2 });
  });

  it("[C4] lastSourceSync is the latest received_at of the contributing items, null when none", () => {
    const months = ["2026-12"];
    const rows = buildFounderRows({
      months,
      plan: null,
      actuals: actualsFromItems(months, [
        item({ kind: "new", month: "2026-12", receivedAt: "2026-12-05T00:00:00.000Z" }),
        item({ kind: "new", month: "2026-12", receivedAt: "2026-12-20T00:00:00.000Z" }),
      ]),
    });
    expect(rows[0].actual.newActivations.lastSourceSync).toBe("2026-12-20T00:00:00.000Z");
    expect(rows[0].actual.lost.lastSourceSync).toBeNull();
    expect(rows[0].plan).toBeNull();
    expect(rows[0].variance.newGross).toBeNull();
  });

  it("[C4] an unavailable month is distinct from zero and poisons later cumulative actuals", () => {
    const months = monthRange("2026-12", "2027-02");
    const actuals = {
      ...actualsFromItems(months, [item({ kind: "new", month: "2026-12" })]),
      "2027-01": { state: "unavailable" } as const,
    };
    const rows = buildFounderRows({ months, plan: seededPlan(), actuals });
    expect(rows[0].actual.newActivations.state).toBe("ok");
    expect(rows[1].actual.newActivations).toMatchObject({
      state: "unavailable",
      lastSourceSync: null,
    });
    expect(rows[1].actual.net.state).toBe("unavailable");
    expect(rows[1].capacity.actual.requiredHours).toEqual({ state: "unavailable" });
    // Feb itself has data (zero) but the cumulative cannot be known.
    expect(rows[2].actual.newActivations).toMatchObject({ state: "ok", value: 0 });
    expect(rows[2].cumulative.actualNet).toEqual({ state: "unavailable" });
    // Plan side is unaffected.
    expect(rows[2].cumulative.planNet).toBe(37);
    const all = buildFounderRows({
      months,
      plan: seededPlan(),
      actuals: unavailableActuals(months),
    });
    expect(all.every((r) => r.actual.newActivations.state === "unavailable")).toBe(true);
  });

  it("[C4] drift lists changed actual fields only, null when identical", () => {
    const months = ["2026-12"];
    const a = buildFounderRows({
      months,
      plan: seededPlan(),
      actuals: actualsFromItems(months, [item({ kind: "new", month: "2026-12" })]),
    })[0];
    expect(diffFounderActuals(a, a)).toBeNull();
    const b = buildFounderRows({
      months,
      plan: seededPlan(),
      actuals: actualsFromItems(months, [
        item({ kind: "new", month: "2026-12" }),
        item({ kind: "corrected", month: "2026-12" }),
      ]),
    })[0];
    const drift = diffFounderActuals(a, b);
    expect(drift?.map((d) => d.path)).toEqual(
      expect.arrayContaining([
        "actual.corrections.value",
        "actual.net.value",
        "cumulative.actualNet.value",
      ])
    );
    expect(drift?.find((d) => d.path === "actual.net.value")).toMatchObject({
      snapshot: 1,
      live: 0,
    });
    expect(emptyChannelCounts().unattributed).toBe(0);
  });

  it("[C4] monthRange is inclusive and rejects a bad month", () => {
    expect(monthRange("2026-11", "2027-02")).toEqual(["2026-11", "2026-12", "2027-01", "2027-02"]);
    expect(monthRange("2027-02", "2027-01")).toEqual([]);
    expect(() => monthRange("2027-13", "2027-14")).toThrow();
  });
});
