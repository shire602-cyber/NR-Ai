// C2 pure reducers: per-entity activation timeline and the monthly roll-forward.
//
// No database access here. The event ledger is the only input; everything below is a deterministic
// function of it, so a count can always be re-derived and audited.
//
// Per entity (company id) the state machine is:
//   inactive --(live payment AND first action)--> active   [new the first time, reactivated after]
//   active   --entity_lost--------------------------> lost  [lost]
//   active   --full refund of the last live payment--> reversed [corrected: counted in the refund month]
//   active   --admin correction---------------------> reversed [corrected]
//   lost | reversed --(new payment)-----------------> active [reactivated, never a second "new"]
// A payment is "live" until it is fully refunded; entity_lost and a reversal consume all payments, so
// returning requires a payment cleared after the loss.

export interface TimelineEvent {
  id: string;
  eventType: string;
  companyId: string;
  firmId: string | null;
  occurredAt: Date;
  source?: string | null;
  sourceRef?: string | null;
}

export type TransitionKind = "new" | "reactivated" | "lost" | "corrected";
export type TransitionCause = "activation" | "subscription_lost" | "refund" | "admin_correction";

export interface Transition {
  kind: TransitionKind;
  at: Date;
  /** The event that caused the transition. */
  eventId: string;
  cause: TransitionCause;
}

export type EntityState = "inactive" | "active" | "lost" | "reversed";

export interface FirstActivation {
  paymentEventId: string;
  actionEventId: string;
  activatedAt: Date;
  firmId: string | null;
}

export interface EntityTimeline {
  transitions: Transition[];
  state: EntityState;
  /** Evidence of the first (the only "new") activation, null while the entity never activated. */
  firstActivation: FirstActivation | null;
  /** Earliest payment still live (not refunded, not consumed by a loss or reversal); null if none. */
  livePaymentAt: Date | null;
  /** Earliest first_eligible_action; null while there is none. */
  firstActionAt: Date | null;
}

const TYPE_RANK: Record<string, number> = {
  payment_cleared: 0,
  first_eligible_action: 1,
  payment_refunded: 2,
  entity_lost: 3,
  correction: 4,
};

function sortEvents(events: TimelineEvent[]): TimelineEvent[] {
  return events
    .filter((e) => e.eventType in TYPE_RANK)
    .slice()
    .sort(
      (a, b) =>
        a.occurredAt.getTime() - b.occurredAt.getTime() ||
        TYPE_RANK[a.eventType] - TYPE_RANK[b.eventType] ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    );
}

/** A payment is identified by its source and reference (e.g. the Stripe invoice id). */
function paymentKey(e: TimelineEvent): string {
  return `${e.source ?? ""}:${e.sourceRef ?? e.id}`;
}

/** Pure: reduce one entity's events (any order) to its lifecycle timeline. */
export function reduceEntityTimeline(events: TimelineEvent[]): EntityTimeline {
  const live = new Map<string, TimelineEvent>();
  const refundedEarly = new Set<string>();
  let firstAction: TimelineEvent | null = null;
  let active = false;
  let everActive = false;
  let state: EntityState = "inactive";
  let firstActivation: FirstActivation | null = null;
  const transitions: Transition[] = [];

  for (const e of sortEvents(events)) {
    switch (e.eventType) {
      case "payment_cleared": {
        const key = paymentKey(e);
        if (!refundedEarly.has(key) && !live.has(key)) live.set(key, e);
        break;
      }
      case "first_eligible_action":
        if (!firstAction) firstAction = e;
        break;
      case "payment_refunded": {
        const key = paymentKey(e);
        if (live.delete(key)) {
          if (active && live.size === 0) {
            active = false;
            state = "reversed";
            transitions.push({
              kind: "corrected",
              at: e.occurredAt,
              eventId: e.id,
              cause: "refund",
            });
          }
        } else {
          refundedEarly.add(key);
        }
        break;
      }
      case "entity_lost": {
        live.clear();
        if (active) {
          active = false;
          state = "lost";
          transitions.push({
            kind: "lost",
            at: e.occurredAt,
            eventId: e.id,
            cause: "subscription_lost",
          });
        }
        break;
      }
      case "correction": {
        if (active) {
          live.clear();
          active = false;
          state = "reversed";
          transitions.push({
            kind: "corrected",
            at: e.occurredAt,
            eventId: e.id,
            cause: "admin_correction",
          });
        }
        break;
      }
    }

    if (!active && live.size > 0 && firstAction) {
      active = true;
      state = "active";
      const kind: TransitionKind = everActive ? "reactivated" : "new";
      everActive = true;
      transitions.push({ kind, at: e.occurredAt, eventId: e.id, cause: "activation" });
      if (kind === "new") {
        let payment: TimelineEvent | null = null;
        for (const p of live.values()) {
          if (
            !payment ||
            p.occurredAt.getTime() < payment.occurredAt.getTime() ||
            (p.occurredAt.getTime() === payment.occurredAt.getTime() && p.id < payment.id)
          ) {
            payment = p;
          }
        }
        const pay = payment as TimelineEvent;
        firstActivation = {
          paymentEventId: pay.id,
          actionEventId: firstAction.id,
          activatedAt: e.occurredAt,
          firmId: pay.firmId ?? firstAction.firmId ?? null,
        };
      }
    }
  }
  let livePaymentAt: Date | null = null;
  for (const p of live.values()) {
    if (!livePaymentAt || p.occurredAt.getTime() < livePaymentAt.getTime()) {
      livePaymentAt = p.occurredAt;
    }
  }
  const firstActionAt = (firstAction as TimelineEvent | null)?.occurredAt ?? null;
  return { transitions, state, firstActivation, livePaymentAt, firstActionAt };
}

export interface RollForwardLine {
  opening: number;
  newActivations: number;
  reactivated: number;
  lost: number;
  /** Reversals of an earlier activation (full refund of the only payment, admin correction). */
  corrections: number;
  /** opening + newActivations + reactivated - lost - corrections. */
  closing: number;
}

export interface RollForward {
  month: string;
  new: RollForwardLine;
  adoption: RollForwardLine;
  total: RollForwardLine;
}

const emptyLine = (): RollForwardLine => ({
  opening: 0,
  newActivations: 0,
  reactivated: 0,
  lost: 0,
  corrections: 0,
  closing: 0,
});

export interface RollForwardEntity {
  cohort: "new" | "adoption";
  transitions: Transition[];
}

/** Pure: opening / movements / closing for the half-open window [start, end), per cohort. */
export function rollForwardWindow(
  month: string,
  entities: RollForwardEntity[],
  start: Date,
  end: Date
): RollForward {
  const lines = { new: emptyLine(), adoption: emptyLine() };
  for (const ent of entities) {
    const line = lines[ent.cohort];
    for (const t of ent.transitions) {
      const at = t.at.getTime();
      const sign = t.kind === "new" || t.kind === "reactivated" ? 1 : -1;
      if (at < start.getTime()) {
        line.opening += sign;
      } else if (at < end.getTime()) {
        if (t.kind === "new") line.newActivations += 1;
        else if (t.kind === "reactivated") line.reactivated += 1;
        else if (t.kind === "lost") line.lost += 1;
        else line.corrections += 1;
      }
    }
  }
  const total = emptyLine();
  for (const l of [lines.new, lines.adoption]) {
    l.closing = l.opening + l.newActivations + l.reactivated - l.lost - l.corrections;
    total.opening += l.opening;
    total.newActivations += l.newActivations;
    total.reactivated += l.reactivated;
    total.lost += l.lost;
    total.corrections += l.corrections;
    total.closing += l.closing;
  }
  return { month, new: lines.new, adoption: lines.adoption, total };
}

// Dubai month boundaries live here (DB-free) so pure reducers can use them.
/** [start, end) of a YYYY-MM month in Asia/Dubai (fixed UTC+4), as UTC instants. */
export function dubaiMonthRange(month: string): { start: Date; end: Date } {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (!m) throw new Error("month must be YYYY-MM");
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const offsetMs = 4 * 3_600_000;
  return {
    start: new Date(Date.UTC(y, mo - 1, 1) - offsetMs),
    end: new Date(Date.UTC(y, mo, 1) - offsetMs),
  };
}
