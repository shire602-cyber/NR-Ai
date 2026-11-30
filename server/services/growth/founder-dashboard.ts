// C4 founder growth dashboard: DB loaders, plan versions, channel attribution, drilldown, month
// snapshots and CSV. The arithmetic is in founder-plan.ts (pure). No prices, no AED amounts.

import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db, rowsFromResult } from "../../db";
import {
  growthBaselineEntities,
  growthCompanyClassifications,
  growthEntityChannels,
  growthEntityEvents,
  growthMonthSnapshots,
  growthPlanCapacity,
  growthPlanTargets,
  growthPlanVersions,
} from "../../../shared/schema";
import { csvCell } from "../../../shared/csv";
import { DomainError } from "../../errors";
import { dubaiMonthRange, reduceEntityTimeline, type TimelineEvent } from "./activation-timeline";
import {
  CHANNEL_BUCKETS,
  FOUNDER_ORIGIN_MONTH,
  actualsFromItems,
  buildFounderRows,
  diffFounderActuals,
  itemMatchesMetric,
  monthRange,
  planMonthsFromRows,
  seedToTargetRows,
  unavailableActuals,
  type ActualItem,
  type ChannelBucket,
  type DriftEntry,
  type DrilldownMetric,
  type FounderChannel,
  type FounderRow,
  type PlanLabel,
  type PlanTargetRow,
} from "./founder-plan";

/** Hard cap on the months computed for one request (cumulative origin included). */
const MAX_MONTHS = 60;

const REDUCER_TYPES = [
  "payment_cleared",
  "first_eligible_action",
  "payment_refunded",
  "entity_lost",
  "correction",
] as const;

const toIso = (v: Date | string | null | undefined): string | null => {
  if (v === null || v === undefined) return null;
  return (v instanceof Date ? v : new Date(`${String(v).replace(" ", "T")}Z`)).toISOString();
};

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// ─── Entity channel attribution ────────────────────────────────────────────────────────────────

export async function getEntityChannel(companyId: string) {
  const [row] = await db
    .select()
    .from(growthEntityChannels)
    .where(eq(growthEntityChannels.companyId, companyId))
    .limit(1);
  return {
    channel: (row?.channel as FounderChannel | undefined) ?? null,
    bucket: (row?.channel as ChannelBucket | undefined) ?? ("unattributed" as ChannelBucket),
    sourceRef: row?.sourceRef ?? null,
    setBy: row?.setBy ?? null,
    setAt: toIso(row?.setAt),
  };
}

/** Set (or change) the channel of one entity. Counts for past months re-attribute on the next read. */
export async function setEntityChannel(input: {
  companyId: string;
  channel: FounderChannel;
  sourceRef?: string | null;
  setBy: string | null;
}): Promise<{ previousChannel: FounderChannel | null }> {
  const previous = await getEntityChannel(input.companyId);
  await db
    .insert(growthEntityChannels)
    .values({
      companyId: input.companyId,
      channel: input.channel,
      sourceRef: input.sourceRef ?? null,
      setBy: input.setBy,
    })
    .onConflictDoUpdate({
      target: growthEntityChannels.companyId,
      set: {
        channel: input.channel,
        sourceRef: input.sourceRef ?? null,
        setBy: input.setBy,
        setAt: new Date(),
      },
    });
  return { previousChannel: previous.channel };
}

// ─── Plan versions ─────────────────────────────────────────────────────────────────────────────

export interface PlanVersionInfo {
  id: string;
  label: PlanLabel;
  version: number;
  note: string | null;
  createdAt: string;
}

const versionInfo = (v: typeof growthPlanVersions.$inferSelect): PlanVersionInfo => ({
  id: v.id,
  label: v.label as PlanLabel,
  version: v.version,
  note: v.note,
  createdAt: v.createdAt.toISOString(),
});

export async function listPlanVersions(): Promise<
  Array<PlanVersionInfo & { months: number; grossTotal: number; lossBudgetTotal: number }>
> {
  const versions = await db
    .select()
    .from(growthPlanVersions)
    .orderBy(growthPlanVersions.label, desc(growthPlanVersions.version));
  const totals = await db
    .select({
      planVersionId: growthPlanTargets.planVersionId,
      months: sql<number>`count(distinct ${growthPlanTargets.month})::int`,
      gross: sql<number>`coalesce(sum(${growthPlanTargets.grossTarget}), 0)::int`,
      loss: sql<number>`coalesce(sum(${growthPlanTargets.lossBudget}), 0)::int`,
    })
    .from(growthPlanTargets)
    .groupBy(growthPlanTargets.planVersionId);
  return versions.map((v) => {
    const t = totals.find((x) => x.planVersionId === v.id);
    return {
      ...versionInfo(v),
      months: Number(t?.months ?? 0),
      grossTotal: Number(t?.gross ?? 0),
      lossBudgetTotal: Number(t?.loss ?? 0),
    };
  });
}

/** Latest version of a plan label with its target rows and capacity inputs, or null. */
export async function loadPlanVersion(label: PlanLabel) {
  const [version] = await db
    .select()
    .from(growthPlanVersions)
    .where(eq(growthPlanVersions.label, label))
    .orderBy(desc(growthPlanVersions.version))
    .limit(1);
  if (!version) return null;
  const targets = await db
    .select()
    .from(growthPlanTargets)
    .where(eq(growthPlanTargets.planVersionId, version.id));
  const capacity = await db
    .select()
    .from(growthPlanCapacity)
    .where(eq(growthPlanCapacity.planVersionId, version.id));
  const rows: PlanTargetRow[] = targets.map((t) => ({
    month: t.month,
    channel: t.channel as PlanTargetRow["channel"],
    grossTarget: t.grossTarget,
    lossBudget: t.lossBudget,
  }));
  const hours: Record<string, number | null> = {};
  for (const c of capacity) hours[c.month] = c.availableStaffHours;
  return { version: versionInfo(version), rows, hours, plan: planMonthsFromRows(rows, hours) };
}

export interface CreatePlanVersionInput {
  label: PlanLabel;
  note?: string | null;
  targets: PlanTargetRow[];
  availableStaffHours?: Array<{ month: string; hours: number | null }>;
  createdBy: string | null;
}

/**
 * Create the next immutable version of a plan label. The original budget is frozen: it can only be
 * created once (version 1, via the seed or this call); every later change is a revised_forecast
 * version. Existing versions are never touched.
 */
export async function createPlanVersion(input: CreatePlanVersionInput): Promise<PlanVersionInfo> {
  const seen = new Set<string>();
  for (const t of input.targets) {
    const key = `${t.month}|${t.channel}`;
    if (seen.has(key)) {
      throw new DomainError("DUPLICATE_PLAN_CELL", 422, { cell: key }, "Duplicate month/channel");
    }
    seen.add(key);
    if (t.channel === "all" && t.grossTarget !== 0) {
      throw new DomainError(
        "INVALID_PLAN_CELL",
        422,
        { cell: key },
        'channel "all" carries a loss budget only (grossTarget must be 0)'
      );
    }
  }
  return db.transaction(async (tx: Tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"growth_plan:" + input.label}))`);
    const [latest] = await tx
      .select({ version: growthPlanVersions.version })
      .from(growthPlanVersions)
      .where(eq(growthPlanVersions.label, input.label))
      .orderBy(desc(growthPlanVersions.version))
      .limit(1);
    if (input.label === "original_budget" && latest) {
      throw new DomainError(
        "ORIGINAL_BUDGET_FROZEN",
        409,
        { version: latest.version },
        "The original budget is preserved as version 1; record changes as a revised_forecast version"
      );
    }
    const [version] = await tx
      .insert(growthPlanVersions)
      .values({
        label: input.label,
        version: (latest?.version ?? 0) + 1,
        note: input.note ?? null,
        createdBy: input.createdBy,
      })
      .returning();
    await tx.insert(growthPlanTargets).values(
      input.targets.map((t) => ({
        planVersionId: version.id,
        planLabel: input.label,
        month: t.month,
        channel: t.channel,
        grossTarget: t.grossTarget,
        lossBudget: t.lossBudget,
        createdBy: input.createdBy,
      }))
    );
    if (input.availableStaffHours?.length) {
      const byMonth = new Map(input.availableStaffHours.map((h) => [h.month, h.hours]));
      await tx.insert(growthPlanCapacity).values(
        [...byMonth].map(([month, hours]) => ({
          planVersionId: version.id,
          month,
          availableStaffHours: hours,
          createdBy: input.createdBy,
        }))
      );
    }
    return versionInfo(version);
  });
}

/** Idempotent admin "load seed": creates original_budget v1 once; never overwrites. */
export async function loadOriginalBudgetSeed(
  createdBy: string | null
): Promise<{ created: boolean; version: PlanVersionInfo }> {
  const existing = await loadPlanVersion("original_budget");
  if (existing) return { created: false, version: existing.version };
  try {
    const version = await createPlanVersion({
      label: "original_budget",
      note: "Original budget Dec 2026 - Nov 2027 (seed)",
      targets: seedToTargetRows(),
      createdBy,
    });
    return { created: true, version };
  } catch (err) {
    // A concurrent seed call won the race: the budget now exists, report it.
    if (err instanceof DomainError && err.code === "ORIGINAL_BUDGET_FROZEN") {
      const again = await loadPlanVersion("original_budget");
      if (again) return { created: false, version: again.version };
    }
    throw err;
  }
}

// ─── Actual items ──────────────────────────────────────────────────────────────────────────────

/** Entity-level facts (activations and lifecycle transitions) dated inside [fromMonth, toMonth]. */
export async function loadActualItems(fromMonth: string, toMonth: string): Promise<ActualItem[]> {
  const start = dubaiMonthRange(fromMonth).start;
  const end = dubaiMonthRange(toMonth).end;
  const items: ActualItem[] = [];
  const monthOf = (d: Date): string => {
    const shifted = new Date(d.getTime() + 4 * 3_600_000);
    return shifted.toISOString().slice(0, 7);
  };

  // New / adoption: the activation rows (same source as countMonthlyActivations).
  const act = await db.execute(sql`
    SELECT a.id, a.company_id, a.cohort, a.activated_at,
           a.payment_event_id, a.action_event_id,
           GREATEST(p.received_at, x.received_at) AS received_at,
           ch.channel
      FROM growth_entity_activations a
      JOIN growth_entity_events p ON p.id = a.payment_event_id
      JOIN growth_entity_events x ON x.id = a.action_event_id
      LEFT JOIN growth_entity_channels ch ON ch.company_id = a.company_id
     WHERE a.activated_at >= ${start.toISOString()}::timestamp
       AND a.activated_at < ${end.toISOString()}::timestamp
       AND a.status <> 'excluded'
     ORDER BY a.activated_at, a.company_id`);
  for (const r of rowsFromResult<Record<string, unknown>>(act)) {
    const at = new Date(toIso(r.activated_at as Date | string) as string);
    items.push({
      kind: "new",
      cohort: r.cohort === "adoption" ? "adoption" : "new",
      month: monthOf(at),
      companyId: r.company_id as string,
      channel: (r.channel as ChannelBucket | null) ?? "unattributed",
      at: at.toISOString(),
      receivedAt: toIso(r.received_at as Date | string | null),
      activationId: r.id as string,
      eventIds: [r.payment_event_id as string, r.action_event_id as string],
    });
  }

  // Lifecycle: derived from the event ledger for production companies (as computeRollForward).
  const rows = await db
    .select({
      id: growthEntityEvents.id,
      eventType: growthEntityEvents.eventType,
      companyId: growthEntityEvents.companyId,
      firmId: growthEntityEvents.firmId,
      occurredAt: growthEntityEvents.occurredAt,
      receivedAt: growthEntityEvents.receivedAt,
      source: growthEntityEvents.source,
      sourceRef: growthEntityEvents.sourceRef,
      baselineId: growthBaselineEntities.companyId,
      channel: growthEntityChannels.channel,
    })
    .from(growthEntityEvents)
    .leftJoin(
      growthCompanyClassifications,
      eq(growthCompanyClassifications.companyId, growthEntityEvents.companyId)
    )
    .leftJoin(
      growthBaselineEntities,
      eq(growthBaselineEntities.companyId, growthEntityEvents.companyId)
    )
    .leftJoin(
      growthEntityChannels,
      eq(growthEntityChannels.companyId, growthEntityEvents.companyId)
    )
    .where(
      and(
        inArray(growthEntityEvents.eventType, [...REDUCER_TYPES]),
        or(
          isNull(growthCompanyClassifications.classification),
          eq(growthCompanyClassifications.classification, "production")
        )
      )
    );
  const byCompany = new Map<string, typeof rows>();
  for (const r of rows) {
    const list = byCompany.get(r.companyId) ?? [];
    list.push(r);
    byCompany.set(r.companyId, list);
  }
  for (const [companyId, evs] of byCompany) {
    const receivedById = new Map(evs.map((e) => [e.id, e.receivedAt]));
    const timeline = reduceEntityTimeline(evs as TimelineEvent[]);
    for (const t of timeline.transitions) {
      if (t.kind === "new") continue;
      const at = t.at.getTime();
      if (at < start.getTime() || at >= end.getTime()) continue;
      items.push({
        kind: t.kind,
        cohort: evs[0].baselineId !== null ? "adoption" : "new",
        month: monthOf(t.at),
        companyId,
        channel: (evs[0].channel as ChannelBucket | null) ?? "unattributed",
        at: t.at.toISOString(),
        receivedAt: toIso(receivedById.get(t.eventId) ?? null),
        activationId: null,
        eventIds: [t.eventId],
      });
    }
  }
  return items;
}

// ─── Founder view ──────────────────────────────────────────────────────────────────────────────

export interface SnapshotInfo {
  revision: number;
  createdAt: string;
  createdBy: string | null;
  reason: string | null;
  planLabel: string | null;
}

export type FounderRowWithSnapshot = FounderRow & {
  snapshot: SnapshotInfo | null;
  driftFromSnapshot: DriftEntry[] | null;
};

export interface FounderView {
  from: string;
  to: string;
  plan: PlanVersionInfo;
  rows: FounderRowWithSnapshot[];
  items: ActualItem[];
}

function assertRange(from: string, to: string): string {
  if (from > to)
    throw new DomainError("INVALID_RANGE", 400, undefined, "from must not be after to");
  const origin = from < FOUNDER_ORIGIN_MONTH ? from : FOUNDER_ORIGIN_MONTH;
  if (monthRange(origin, to).length > MAX_MONTHS) {
    throw new DomainError("RANGE_TOO_LARGE", 400, undefined, `At most ${MAX_MONTHS} months`);
  }
  return origin;
}

async function latestSnapshots(from: string, to: string) {
  const rows = await db
    .select()
    .from(growthMonthSnapshots)
    .where(sql`${growthMonthSnapshots.month} >= ${from} AND ${growthMonthSnapshots.month} <= ${to}`)
    .orderBy(growthMonthSnapshots.month, desc(growthMonthSnapshots.revision));
  const latest = new Map<string, (typeof rows)[number]>();
  for (const r of rows) if (!latest.has(r.month)) latest.set(r.month, r);
  return latest;
}

export async function computeFounderView(input: {
  from: string;
  to: string;
  plan: PlanLabel;
  unavailableSources?: string[];
  withSnapshots?: boolean;
}): Promise<FounderView> {
  const origin = assertRange(input.from, input.to);
  const planData = await loadPlanVersion(input.plan);
  if (!planData) {
    throw new DomainError(
      "PLAN_NOT_FOUND",
      404,
      { plan: input.plan },
      "No plan version loaded for this label"
    );
  }
  const allMonths = monthRange(origin, input.to);
  const unavailable = (input.unavailableSources ?? []).length > 0;
  const items = unavailable ? [] : await loadActualItems(origin, input.to);
  const actuals = unavailable ? unavailableActuals(allMonths) : actualsFromItems(allMonths, items);
  const all = buildFounderRows({ months: allMonths, plan: planData.plan, actuals });
  const shown = all.filter((r) => r.month >= input.from);

  const snaps =
    input.withSnapshots === false ? new Map() : await latestSnapshots(input.from, input.to);
  const rows: FounderRowWithSnapshot[] = shown.map((row) => {
    const snap = snaps.get(row.month);
    if (!snap) return { ...row, snapshot: null, driftFromSnapshot: null };
    const frozen = snap.payload as FounderRow;
    return {
      ...row,
      snapshot: {
        revision: snap.revision,
        createdAt: snap.createdAt.toISOString(),
        createdBy: snap.createdBy,
        reason: snap.reason,
        planLabel: (frozen as unknown as { planLabel?: string }).planLabel ?? null,
      },
      driftFromSnapshot: diffFounderActuals(frozen, row),
    };
  });
  return {
    from: input.from,
    to: input.to,
    plan: planData.version,
    rows,
    items: items.filter((i) => i.month >= input.from),
  };
}

// ─── Drilldown ─────────────────────────────────────────────────────────────────────────────────

export async function drilldown(input: {
  month: string;
  metric: DrilldownMetric;
  channel?: ChannelBucket;
  unavailableSources?: string[];
}) {
  const window = {
    start: dubaiMonthRange(input.month).start.toISOString(),
    end: dubaiMonthRange(input.month).end.toISOString(),
    timezone: "Asia/Dubai",
  };
  if ((input.unavailableSources ?? []).length) {
    return {
      month: input.month,
      metric: input.metric,
      channel: input.channel ?? null,
      window,
      state: "unavailable" as const,
      count: 0,
      items: [],
    };
  }
  const items = (await loadActualItems(input.month, input.month)).filter(
    (i) =>
      i.month === input.month &&
      itemMatchesMetric(i, input.metric) &&
      (!input.channel || i.channel === input.channel)
  );
  return {
    month: input.month,
    metric: input.metric,
    channel: input.channel ?? null,
    window,
    state: "ok" as const,
    count: items.length,
    items,
  };
}

// ─── Snapshots ─────────────────────────────────────────────────────────────────────────────────

/** Freeze the current computed row of a month as the next revision (append-only). */
export async function createMonthSnapshot(input: {
  month: string;
  reason: string;
  plan: PlanLabel;
  createdBy: string | null;
  unavailableSources?: string[];
}) {
  const view = await computeFounderView({
    from: input.month,
    to: input.month,
    plan: input.plan,
    unavailableSources: input.unavailableSources,
    withSnapshots: false,
  });
  const row = view.rows[0];
  const payload = { ...row, planLabel: input.plan, planVersion: view.plan };
  const {
    snapshot: _s,
    driftFromSnapshot: _d,
    ...frozen
  } = payload as typeof payload & {
    snapshot?: unknown;
    driftFromSnapshot?: unknown;
  };
  return db.transaction(async (tx: Tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${"growth_snapshot:" + input.month}))`
    );
    const [last] = await tx
      .select({ revision: growthMonthSnapshots.revision })
      .from(growthMonthSnapshots)
      .where(eq(growthMonthSnapshots.month, input.month))
      .orderBy(desc(growthMonthSnapshots.revision))
      .limit(1);
    const [created] = await tx
      .insert(growthMonthSnapshots)
      .values({
        month: input.month,
        revision: (last?.revision ?? 0) + 1,
        payload: frozen,
        createdBy: input.createdBy,
        reason: input.reason,
      })
      .returning();
    return {
      id: created.id,
      month: created.month,
      revision: created.revision,
      createdAt: created.createdAt.toISOString(),
      createdBy: created.createdBy,
      reason: created.reason,
      planLabel: input.plan,
    };
  });
}

export async function listMonthSnapshots(opts: { month?: string; includePayload?: boolean }) {
  const rows = await db
    .select()
    .from(growthMonthSnapshots)
    .where(opts.month ? eq(growthMonthSnapshots.month, opts.month) : undefined)
    .orderBy(growthMonthSnapshots.month, desc(growthMonthSnapshots.revision))
    .limit(500);
  return rows.map((r) => ({
    id: r.id,
    month: r.month,
    revision: r.revision,
    createdAt: r.createdAt.toISOString(),
    createdBy: r.createdBy,
    reason: r.reason,
    planLabel: (r.payload as { planLabel?: string }).planLabel ?? null,
    ...(opts.includePayload ? { payload: r.payload } : {}),
  }));
}

// ─── CSV ───────────────────────────────────────────────────────────────────────────────────────

const CSV_HEADER = [
  "month",
  "metric",
  "channel",
  "plan",
  "actual",
  "variance",
  "state",
  "last_source_sync",
  "window_start",
  "window_end",
  "entity_ids",
  "plan_note",
  "definition",
] as const;

/** One row per month x metric (x channel for gross new). Every cell goes through csvCell (S05). */
export function founderCsv(view: FounderView): string {
  const lines: string[] = [CSV_HEADER.map(csvCell).join(",")];
  const note = view.plan.note ?? "";
  const ids = (month: string, metric: DrilldownMetric, channel?: ChannelBucket) =>
    view.items
      .filter(
        (i) =>
          i.month === month && itemMatchesMetric(i, metric) && (!channel || i.channel === channel)
      )
      .map((i) => i.companyId)
      .sort()
      .join(";");
  const push = (
    row: FounderRow,
    metric: string,
    channel: string,
    plan: number | null,
    actual: number | null,
    variance: number | null,
    state: string,
    lastSync: string | null,
    entityIds: string,
    definition: string
  ) =>
    lines.push(
      [
        row.month,
        metric,
        channel,
        plan,
        actual,
        variance,
        state,
        lastSync,
        row.window.start,
        row.window.end,
        entityIds,
        note,
        definition,
      ]
        .map(csvCell)
        .join(",")
    );

  for (const row of view.rows) {
    const a = row.actual;
    const valueOf = (m: (typeof a)[keyof typeof a]): number | null =>
      m.state === "ok" ? m.value : null;
    const diff = (actual: number | null, plan: number | null) =>
      actual === null || plan === null ? null : actual - plan;

    const nm = a.newActivations;
    for (const bucket of CHANNEL_BUCKETS) {
      const planV = bucket === "unattributed" ? null : (row.plan?.grossByChannel[bucket] ?? null);
      const actualV = nm.state === "ok" && nm.byChannel ? nm.byChannel[bucket] : null;
      push(
        row,
        "newActivations",
        bucket,
        planV,
        actualV,
        diff(actualV, planV),
        nm.state,
        nm.lastSourceSync,
        ids(row.month, "newActivations", bucket),
        nm.definition
      );
    }
    push(
      row,
      "newActivations",
      "all",
      row.plan?.grossTotal ?? null,
      valueOf(nm),
      diff(valueOf(nm), row.plan?.grossTotal ?? null),
      nm.state,
      nm.lastSourceSync,
      ids(row.month, "newActivations"),
      nm.definition
    );
    push(
      row,
      "adoption",
      "all",
      null,
      valueOf(a.adoption),
      null,
      a.adoption.state,
      a.adoption.lastSourceSync,
      ids(row.month, "adoption"),
      a.adoption.definition
    );
    push(
      row,
      "reactivated",
      "all",
      null,
      valueOf(a.reactivated),
      null,
      a.reactivated.state,
      a.reactivated.lastSourceSync,
      ids(row.month, "reactivated"),
      a.reactivated.definition
    );
    push(
      row,
      "lost",
      "all",
      row.plan?.lossBudget ?? null,
      valueOf(a.lost),
      diff(valueOf(a.lost), row.plan?.lossBudget ?? null),
      a.lost.state,
      a.lost.lastSourceSync,
      ids(row.month, "lost"),
      a.lost.definition
    );
    push(
      row,
      "corrections",
      "all",
      null,
      valueOf(a.corrections),
      null,
      a.corrections.state,
      a.corrections.lastSourceSync,
      ids(row.month, "corrections"),
      a.corrections.definition
    );
    push(
      row,
      "net",
      "all",
      row.plan?.net ?? null,
      valueOf(a.net),
      row.variance.net?.state === "ok" ? row.variance.net.value : null,
      a.net.state,
      a.net.lastSourceSync,
      "",
      a.net.definition
    );
    const cum = row.cumulative;
    push(
      row,
      "cumulative_net",
      "all",
      cum.planNet,
      cum.actualNet.state === "ok" ? cum.actualNet.value : null,
      cum.variance.state === "ok" ? cum.variance.value : null,
      cum.actualNet.state,
      a.net.lastSourceSync,
      "",
      "Running sum of net from December 2026 (plan: gross target - loss budget)."
    );
    const cap = row.capacity;
    const reqVal = (s: typeof cap.actual | null) =>
      s && s.requiredHours.state === "ok" ? s.requiredHours.value : null;
    push(
      row,
      "required_delivery_hours",
      "all",
      reqVal(cap.plan),
      reqVal(cap.actual),
      null,
      cap.actual.requiredHours.state,
      a.newActivations.lastSourceSync,
      "",
      cap.definition
    );
    push(
      row,
      "available_staff_hours",
      "all",
      cap.availableStaffHours,
      null,
      null,
      cap.availableStaffHours === null ? "not_provided" : "ok",
      null,
      "",
      cap.definition
    );
    push(
      row,
      "capacity_shortfall",
      "all",
      cap.plan?.capacityShortfall === null || !cap.plan ? null : Number(cap.plan.capacityShortfall),
      cap.actual.capacityShortfall === null ? null : Number(cap.actual.capacityShortfall),
      null,
      cap.availableStaffHours === null ? "not_provided" : "ok",
      null,
      "",
      cap.definition
    );
  }
  return lines.join("\r\n") + "\r\n";
}
