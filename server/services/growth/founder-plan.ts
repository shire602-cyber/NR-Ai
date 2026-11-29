// C4 founder growth dashboard: pure plan / actual / net / capacity reducer and the plan seed.
//
// No database access. Inputs are plain per-month plan and actual numbers (loaded by
// founder-dashboard.ts); outputs are the dashboard rows. No prices or AED amounts anywhere: only
// counts of legal entities (company ids) and delivery hours.

import { dubaiMonthRange } from "./activation-timeline";

export const FOUNDER_CHANNELS = ["partner", "abc_nr", "direct", "inbound"] as const;
export type FounderChannel = (typeof FOUNDER_CHANNELS)[number];
/** Actuals are never silently assigned: an unmapped entity lands in `unattributed`. */
export const CHANNEL_BUCKETS = [...FOUNDER_CHANNELS, "unattributed"] as const;
export type ChannelBucket = (typeof CHANNEL_BUCKETS)[number];
export type ChannelCounts = Record<ChannelBucket, number>;

export const PLAN_LABELS = ["original_budget", "revised_forecast"] as const;
export type PlanLabel = (typeof PLAN_LABELS)[number];

/** Delivery effort per gross activation: 2 hours x 1.3 overhead. */
export const DELIVERY_HOURS_PER_ACTIVATION = 2;
export const DELIVERY_OVERHEAD_FACTOR = 1.3;

/** Required delivery hours for a number of gross activations, exact to one decimal (n x 2.6). */
export function requiredDeliveryHours(grossActivations: number): number {
  return Math.round(grossActivations * 26) / 10;
}

export const emptyChannelCounts = (): ChannelCounts => ({
  partner: 0,
  abc_nr: 0,
  direct: 0,
  inbound: 0,
  unattributed: 0,
});

// ─── Original budget seed (Dec 2026 - Nov 2027) ────────────────────────────────────────────────
// Columns are partner / abc_nr / direct / inbound gross targets and the month's loss budget.
// Cumulative net is derived (running sum of gross - loss), never stored. The opening universe of
// 70 entities is illustrative and is deliberately not part of any count here.

export interface SeedMonth {
  month: string;
  partner: number;
  abc_nr: number;
  direct: number;
  inbound: number;
  loss: number;
}

export const ORIGINAL_BUDGET_SEED: readonly SeedMonth[] = [
  { month: "2026-12", partner: 0, abc_nr: 5, direct: 1, inbound: 1, loss: 0 },
  { month: "2027-01", partner: 2, abc_nr: 6, direct: 2, inbound: 2, loss: 0 },
  { month: "2027-02", partner: 4, abc_nr: 8, direct: 4, inbound: 3, loss: 1 },
  { month: "2027-03", partner: 8, abc_nr: 9, direct: 5, inbound: 4, loss: 1 },
  { month: "2027-04", partner: 12, abc_nr: 10, direct: 7, inbound: 5, loss: 2 },
  { month: "2027-05", partner: 16, abc_nr: 11, direct: 8, inbound: 7, loss: 3 },
  { month: "2027-06", partner: 22, abc_nr: 12, direct: 9, inbound: 8, loss: 4 },
  { month: "2027-07", partner: 28, abc_nr: 13, direct: 10, inbound: 9, loss: 5 },
  { month: "2027-08", partner: 32, abc_nr: 13, direct: 12, inbound: 10, loss: 6 },
  { month: "2027-09", partner: 36, abc_nr: 14, direct: 13, inbound: 12, loss: 7 },
  { month: "2027-10", partner: 42, abc_nr: 14, direct: 14, inbound: 13, loss: 8 },
  { month: "2027-11", partner: 48, abc_nr: 15, direct: 15, inbound: 16, loss: 8 },
];

export interface PlanTargetRow {
  month: string;
  /** A founder channel, or `all` for a loss budget that is not split by channel. */
  channel: FounderChannel | "all";
  grossTarget: number;
  lossBudget: number;
}

/** Seed as plan target rows: four channel rows per month (gross) plus one `all` row (loss budget). */
export function seedToTargetRows(
  seed: readonly SeedMonth[] = ORIGINAL_BUDGET_SEED
): PlanTargetRow[] {
  const rows: PlanTargetRow[] = [];
  for (const m of seed) {
    for (const channel of FOUNDER_CHANNELS) {
      rows.push({ month: m.month, channel, grossTarget: m[channel], lossBudget: 0 });
    }
    rows.push({ month: m.month, channel: "all", grossTarget: 0, lossBudget: m.loss });
  }
  return rows;
}

// ─── Inputs ────────────────────────────────────────────────────────────────────────────────────

export interface PlanMonthInput {
  grossByChannel: Record<FounderChannel, number>;
  lossBudget: number;
  availableStaffHours: number | null;
}

/** Fold plan target rows (one version) into per-month plan inputs. */
export function planMonthsFromRows(
  rows: readonly PlanTargetRow[],
  availableStaffHours: Readonly<Record<string, number | null>> = {}
): Record<string, PlanMonthInput> {
  const out: Record<string, PlanMonthInput> = {};
  const touch = (month: string): PlanMonthInput =>
    (out[month] ??= {
      grossByChannel: { partner: 0, abc_nr: 0, direct: 0, inbound: 0 },
      lossBudget: 0,
      availableStaffHours: null,
    });
  for (const r of rows) {
    const m = touch(r.month);
    if (r.channel !== "all") m.grossByChannel[r.channel] += r.grossTarget;
    m.lossBudget += r.lossBudget;
  }
  for (const [month, hours] of Object.entries(availableStaffHours)) {
    if (out[month]) out[month].availableStaffHours = hours;
  }
  return out;
}

export interface Movement {
  byChannel: ChannelCounts;
  /** Latest received_at (ISO) of the events that contribute to this count, or null when none. */
  lastSourceSync: string | null;
}

export type ActualsMonthInput =
  | { state: "unavailable" }
  | {
      state: "ok";
      /** Acquisition (cohort `new`) first activations. */
      newActivations: Movement;
      /** Legacy NR customers (cohort `adoption`) activating: never acquisition. */
      adoption: Movement;
      reactivated: Movement;
      lost: Movement;
      corrections: Movement;
      /** Lifecycle movements of adoption-cohort entities, reported separately (never in net). */
      adoptionMovements: { reactivated: number; lost: number; corrections: number };
    };

// ─── Output ────────────────────────────────────────────────────────────────────────────────────

export interface MonthWindow {
  start: string;
  end: string;
  timezone: "Asia/Dubai";
}

export type Val = { state: "ok"; value: number } | { state: "unavailable" };

export type Metric = (
  | { state: "ok"; value: number; byChannel?: ChannelCounts }
  | { state: "unavailable" }
) & {
  definition: string;
  window: MonthWindow;
  lastSourceSync: string | null;
  movements?: { reactivated: number; lost: number; corrections: number };
};

export const METRIC_KEYS = [
  "newActivations",
  "adoption",
  "reactivated",
  "lost",
  "corrections",
  "net",
] as const;
export type MetricKey = (typeof METRIC_KEYS)[number];

export const METRIC_DEFINITIONS: Record<MetricKey, string> = {
  newActivations:
    "Acquisition gross: legal entities (company ids, cohort new) whose first activation falls in the Dubai month. " +
    "Activation = cleared payment AND first eligible accounting action, dated at the later of the two. " +
    "A later reversal is a correction in its own month and never rewrites this one. Non-production companies are excluded. " +
    "Channel comes from growth_entity_channels; an entity with no mapping is counted under unattributed.",
  adoption:
    "NR legacy customers (baseline cohort adoption) that activate in the Dubai month. Reported separately; " +
    "never part of acquisition gross or net.",
  reactivated:
    "Acquisition-cohort entities returning to active after a loss or reversal, by Dubai month of the new payment or action.",
  lost: "Acquisition-cohort active entities marked lost (for example Stripe subscription deleted) in the Dubai month.",
  corrections:
    "Acquisition-cohort activations reversed in the Dubai month by a full refund of the last live payment or an admin correction.",
  net: "newActivations + reactivated - lost - corrections (acquisition cohort only; adoption excluded).",
};

export interface PlanMonthOutput {
  grossByChannel: Record<FounderChannel, number>;
  grossTotal: number;
  lossBudget: number;
  /** grossTotal - lossBudget. */
  net: number;
}

export interface CapacitySide {
  grossActivations: Val;
  requiredHours: Val;
  /** required > available; null while availableStaffHours is not provided (unknown, not false). */
  capacityShortfall: boolean | null;
}

export interface FounderRow {
  month: string;
  window: MonthWindow;
  plan: PlanMonthOutput | null;
  actual: Record<MetricKey, Metric>;
  cumulative: {
    planGross: number;
    planNet: number;
    actualNet: Val;
    /** actualNet - planNet. */
    variance: Val;
  };
  variance: { newGross: Val | null; net: Val | null };
  capacity: {
    definition: string;
    availableStaffHours: number | null;
    plan: CapacitySide | null;
    actual: CapacitySide;
  };
}

const sum = (c: ChannelCounts): number =>
  c.partner + c.abc_nr + c.direct + c.inbound + c.unattributed;

export function monthWindow(month: string): MonthWindow {
  const { start, end } = dubaiMonthRange(month);
  return { start: start.toISOString(), end: end.toISOString(), timezone: "Asia/Dubai" };
}

/** YYYY-MM list from `from` to `to` inclusive. */
export function monthRange(from: string, to: string): string[] {
  dubaiMonthRange(from);
  dubaiMonthRange(to);
  if (from > to) return [];
  const out: string[] = [];
  let [y, m] = from.split("-").map(Number);
  for (;;) {
    const key = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}`;
    out.push(key);
    if (key === to) break;
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

function latest(...values: Array<string | null>): string | null {
  let best: string | null = null;
  for (const v of values) if (v && (!best || v > best)) best = v;
  return best;
}

/**
 * Pure: one row per month, in the given (ordered) order. Cumulative figures run from the first
 * month supplied, so pass the plan origin as the first month and slice the result for display.
 * A month whose actuals are unavailable makes its own and every later cumulative actual unavailable
 * (a gap cannot be summed); a zero-activity month is `ok` with value 0.
 */
export function buildFounderRows(args: {
  months: string[];
  plan: Readonly<Record<string, PlanMonthInput>> | null;
  actuals: Readonly<Record<string, ActualsMonthInput>>;
}): FounderRow[] {
  const rows: FounderRow[] = [];
  let cumPlanGross = 0;
  let cumPlanNet = 0;
  let cumActual: number | null = 0;

  for (const month of args.months) {
    const window = monthWindow(month);
    const planIn = args.plan?.[month] ?? null;
    const act: ActualsMonthInput = args.actuals[month] ?? { state: "unavailable" };

    let plan: PlanMonthOutput | null = null;
    if (planIn) {
      const grossTotal = FOUNDER_CHANNELS.reduce((s, c) => s + planIn.grossByChannel[c], 0);
      plan = {
        grossByChannel: { ...planIn.grossByChannel },
        grossTotal,
        lossBudget: planIn.lossBudget,
        net: grossTotal - planIn.lossBudget,
      };
      cumPlanGross += grossTotal;
      cumPlanNet += plan.net;
    }

    const unavailableMetric = (key: MetricKey): Metric => ({
      state: "unavailable",
      definition: METRIC_DEFINITIONS[key],
      window,
      lastSourceSync: null,
    });
    const okMetric = (key: MetricKey, mv: Movement, withChannels = true): Metric => ({
      state: "ok",
      value: sum(mv.byChannel),
      ...(withChannels ? { byChannel: { ...mv.byChannel } } : {}),
      definition: METRIC_DEFINITIONS[key],
      window,
      lastSourceSync: mv.lastSourceSync,
    });

    let actual: Record<MetricKey, Metric>;
    let netValue: number | null = null;
    if (act.state === "ok") {
      const newTotal = sum(act.newActivations.byChannel);
      netValue =
        newTotal +
        sum(act.reactivated.byChannel) -
        sum(act.lost.byChannel) -
        sum(act.corrections.byChannel);
      actual = {
        newActivations: okMetric("newActivations", act.newActivations),
        adoption: {
          ...okMetric("adoption", act.adoption, false),
          movements: { ...act.adoptionMovements },
        },
        reactivated: okMetric("reactivated", act.reactivated),
        lost: okMetric("lost", act.lost),
        corrections: okMetric("corrections", act.corrections),
        net: {
          state: "ok",
          value: netValue,
          definition: METRIC_DEFINITIONS.net,
          window,
          lastSourceSync: latest(
            act.newActivations.lastSourceSync,
            act.reactivated.lastSourceSync,
            act.lost.lastSourceSync,
            act.corrections.lastSourceSync
          ),
        },
      };
    } else {
      actual = Object.fromEntries(METRIC_KEYS.map((k) => [k, unavailableMetric(k)])) as Record<
        MetricKey,
        Metric
      >;
    }

    if (netValue === null || cumActual === null) cumActual = null;
    else cumActual += netValue;
    const actualNet: Val =
      cumActual === null ? { state: "unavailable" } : { state: "ok", value: cumActual };

    const newGrossActual: Val =
      act.state === "ok"
        ? { state: "ok", value: sum(act.newActivations.byChannel) }
        : { state: "unavailable" };

    const side = (gross: Val): CapacitySide => {
      const available = planIn?.availableStaffHours ?? null;
      if (gross.state !== "ok") {
        return {
          grossActivations: gross,
          requiredHours: { state: "unavailable" },
          capacityShortfall: null,
        };
      }
      const required = requiredDeliveryHours(gross.value);
      return {
        grossActivations: gross,
        requiredHours: { state: "ok", value: required },
        capacityShortfall: available === null ? null : required > available,
      };
    };

    rows.push({
      month,
      window,
      plan,
      actual,
      cumulative: {
        planGross: cumPlanGross,
        planNet: cumPlanNet,
        actualNet,
        variance:
          actualNet.state === "ok"
            ? { state: "ok", value: actualNet.value - cumPlanNet }
            : { state: "unavailable" },
      },
      variance: {
        newGross:
          plan === null
            ? null
            : newGrossActual.state === "ok"
              ? { state: "ok", value: newGrossActual.value - plan.grossTotal }
              : { state: "unavailable" },
        net:
          plan === null
            ? null
            : netValue === null
              ? { state: "unavailable" }
              : { state: "ok", value: netValue - plan.net },
      },
      capacity: {
        definition: `Required delivery hours = gross activations x ${DELIVERY_HOURS_PER_ACTIVATION} h x ${DELIVERY_OVERHEAD_FACTOR}. availableStaffHours is a plan input; capacityShortfall is true when required exceeds it and null while it is not provided.`,
        availableStaffHours: planIn?.availableStaffHours ?? null,
        plan: plan ? side({ state: "ok", value: plan.grossTotal }) : null,
        actual: side(newGrossActual),
      },
    });
  }
  return rows;
}

// ─── Snapshot drift ────────────────────────────────────────────────────────────────────────────

export interface DriftEntry {
  path: string;
  snapshot: number | string | null;
  live: number | string | null;
}

function flattenActuals(row: FounderRow): Record<string, number | string> {
  const out: Record<string, number | string> = {};
  for (const key of METRIC_KEYS) {
    const m = row.actual[key];
    out[`actual.${key}.state`] = m.state;
    if (m.state !== "ok") continue;
    out[`actual.${key}.value`] = m.value;
    if (m.byChannel) {
      for (const b of CHANNEL_BUCKETS) out[`actual.${key}.byChannel.${b}`] = m.byChannel[b];
    }
    if (m.movements) {
      for (const [k, v] of Object.entries(m.movements)) out[`actual.${key}.movements.${k}`] = v;
    }
  }
  const cum = row.cumulative.actualNet;
  out["cumulative.actualNet.state"] = cum.state;
  if (cum.state === "ok") out["cumulative.actualNet.value"] = cum.value;
  return out;
}

/**
 * Pure: differences between the numbers a snapshot froze and the live numbers (actuals only: a
 * plan revision is a new version, not drift). Null when nothing differs.
 */
export function diffFounderActuals(snapshot: FounderRow, live: FounderRow): DriftEntry[] | null {
  const a = flattenActuals(snapshot);
  const b = flattenActuals(live);
  const diffs: DriftEntry[] = [];
  for (const path of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (a[path] !== b[path]) diffs.push({ path, snapshot: a[path] ?? null, live: b[path] ?? null });
  }
  return diffs.length ? diffs.sort((x, y) => (x.path < y.path ? -1 : 1)) : null;
}

// ─── Items -> monthly actuals ──────────────────────────────────────────────────────────────────

/** First month the founder cumulative series starts from (Dec 2026, the original budget's start). */
export const FOUNDER_ORIGIN_MONTH = "2026-12";

export type ItemKind = "new" | "reactivated" | "lost" | "corrected";

/** One entity-level fact behind a count (the drilldown and CSV rows are these). */
export interface ActualItem {
  kind: ItemKind;
  cohort: "new" | "adoption";
  month: string;
  companyId: string;
  channel: ChannelBucket;
  /** ISO instant of the activation / transition. */
  at: string;
  /** Latest received_at (ISO) among the contributing events. */
  receivedAt: string | null;
  activationId: string | null;
  eventIds: string[];
}

export const DRILLDOWN_METRICS = [
  "newActivations",
  "adoption",
  "reactivated",
  "lost",
  "corrections",
] as const;
export type DrilldownMetric = (typeof DRILLDOWN_METRICS)[number];

/** Which items feed a metric (acquisition metrics are cohort `new`; `adoption` is its own cohort). */
export function itemMatchesMetric(item: ActualItem, metric: DrilldownMetric): boolean {
  switch (metric) {
    case "newActivations":
      return item.kind === "new" && item.cohort === "new";
    case "adoption":
      return item.kind === "new" && item.cohort === "adoption";
    case "reactivated":
      return item.kind === "reactivated" && item.cohort === "new";
    case "lost":
      return item.kind === "lost" && item.cohort === "new";
    case "corrections":
      return item.kind === "corrected" && item.cohort === "new";
  }
}

/** Pure: bucket items into per-month actuals. Every requested month is `ok` (a zero month stays 0). */
export function actualsFromItems(
  months: readonly string[],
  items: readonly ActualItem[]
): Record<string, ActualsMonthInput> {
  const out: Record<string, ActualsMonthInput> = {};
  for (const month of months) {
    const mk = (): Movement => ({ byChannel: emptyChannelCounts(), lastSourceSync: null });
    const acc = {
      newActivations: mk(),
      adoption: mk(),
      reactivated: mk(),
      lost: mk(),
      corrections: mk(),
    };
    const adoptionMovements = { reactivated: 0, lost: 0, corrections: 0 };
    for (const it of items) {
      if (it.month !== month) continue;
      if (it.cohort === "adoption" && it.kind !== "new") {
        if (it.kind === "reactivated") adoptionMovements.reactivated += 1;
        else if (it.kind === "lost") adoptionMovements.lost += 1;
        else adoptionMovements.corrections += 1;
        continue;
      }
      const target =
        it.kind === "new"
          ? it.cohort === "new"
            ? acc.newActivations
            : acc.adoption
          : it.kind === "reactivated"
            ? acc.reactivated
            : it.kind === "lost"
              ? acc.lost
              : acc.corrections;
      target.byChannel[it.channel] += 1;
      target.lastSourceSync = latest(target.lastSourceSync, it.receivedAt);
    }
    out[month] = { state: "ok", ...acc, adoptionMovements };
  }
  return out;
}

export function unavailableActuals(months: readonly string[]): Record<string, ActualsMonthInput> {
  return Object.fromEntries(months.map((m) => [m, { state: "unavailable" } as ActualsMonthInput]));
}
