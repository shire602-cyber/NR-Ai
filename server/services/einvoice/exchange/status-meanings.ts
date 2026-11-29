/**
 * A2: what a provider status word means, and how much we know about it.
 *
 * An exchange document has four independent tracks. A provider's status word is mapped to a
 * track state only when its meaning is documented by the partner in material kept in this
 * repository (docs/einvoicing-acube.md cites the partner's lifecycle page). Every other word is
 * stored raw and shown as `unmapped`; nothing here guesses. No word is partner-confirmed from a
 * live exchange yet (no sandbox access exists), so the strongest level is `partner_documented`.
 */

export const EXCHANGE_TRACKS = ["validation", "dispatch", "buyer_delivery", "reporting"] as const;
export type ExchangeTrack = (typeof EXCHANGE_TRACKS)[number];

export const TRACK_STATES: Record<ExchangeTrack, readonly string[]> = {
  validation: ["pending", "passed", "failed", "unmapped"],
  dispatch: ["not_sent", "queued", "handed_over", "unknown", "failed", "unmapped"],
  buyer_delivery: ["pending", "received", "accepted", "rejected", "failed", "unmapped"],
  reporting: ["not_required", "pending", "unknown", "reported", "failed", "unmapped"],
};

export const TRACK_INITIAL_STATE: Record<ExchangeTrack, string> = {
  validation: "pending",
  dispatch: "not_sent",
  buyer_delivery: "pending",
  reporting: "pending",
};

/**
 * partner_documented: stated in the partner documentation cited in docs/einvoicing-acube.md.
 * unconfirmed: the word appears in our code but no partner document in the repo defines it.
 * local: a state this application itself decided (not a provider word).
 */
export type MeaningConfirmation = "partner_documented" | "unconfirmed" | "local";

export interface ProviderStatusMeaning {
  track: ExchangeTrack;
  state: string;
  confirmation: "partner_documented";
  /** Where the meaning comes from. */
  source: string;
}

const ACUBE_LIFECYCLE =
  "docs/einvoicing-acube.md (A-Cube invoice lifecycle, docs.acubeapi.com/documentation/gov-ae/documents/lifecycle)";

/** The only A-Cube status words with a partner-documented meaning. */
export const ACUBE_DOCUMENTED_STATUS_MEANINGS: Readonly<Record<string, ProviderStatusMeaning>> = {
  processed: {
    track: "dispatch",
    state: "handed_over",
    confirmation: "partner_documented",
    source: `${ACUBE_LIFECYCLE}: Peppol handover`,
  },
  delivered: {
    track: "buyer_delivery",
    state: "received",
    confirmation: "partner_documented",
    source: `${ACUBE_LIFECYCLE}: the recipient's provider confirmed receipt`,
  },
  accepted: {
    track: "buyer_delivery",
    state: "accepted",
    confirmation: "partner_documented",
    source: `${ACUBE_LIFECYCLE}: the recipient's final Message Level Status (accepted)`,
  },
  rejected: {
    track: "buyer_delivery",
    state: "rejected",
    confirmation: "partner_documented",
    source: `${ACUBE_LIFECYCLE}: the recipient's final Message Level Status (rejected)`,
  },
};

/**
 * Words the adapter code already maps (tracks.ts knownAcubeDeliveryStatus) with no definition in
 * the partner material kept in the repository. They are stored raw and shown as unmapped.
 */
export const ACUBE_UNCONFIRMED_STATUS_WORDS: readonly string[] = [
  "new",
  "valid",
  "sending_queued",
  "sending_started",
  "sending_failed",
  "sending_error",
  "delivery_failed",
  "delivery_error",
  "action_required",
  "withdrawn",
];

export interface StatusClassification {
  track: ExchangeTrack | null;
  state: string;
  confirmation: MeaningConfirmation;
  source: string | null;
}

/** Map a provider's status word. Only documented meanings produce a mapped state. */
export function classifyProviderStatus(
  provider: string | null | undefined,
  raw: string | null | undefined
): StatusClassification {
  const word = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (provider === "acube") {
    const documented = ACUBE_DOCUMENTED_STATUS_MEANINGS[word];
    if (documented) {
      return {
        track: documented.track,
        state: documented.state,
        confirmation: "partner_documented",
        source: documented.source,
      };
    }
    return {
      track: null,
      state: "unmapped",
      confirmation: "unconfirmed",
      source: ACUBE_UNCONFIRMED_STATUS_WORDS.includes(word)
        ? "in adapter code only; not defined in the partner material kept in the repository"
        : null,
    };
  }
  // No other provider has documented meanings recorded for this slice.
  return { track: null, state: "unmapped", confirmation: "unconfirmed", source: null };
}

/**
 * Order used to refuse a stale provider observation. A buyer decision can arrive before the
 * receipt notification (partner lifecycle page), so `received` never overwrites a decision.
 */
const RANK: Record<ExchangeTrack, Record<string, number>> = {
  validation: { pending: 0, unmapped: 0, passed: 1, failed: 1 },
  dispatch: { not_sent: 0, unmapped: 0, queued: 1, failed: 2, unknown: 2, handed_over: 3 },
  buyer_delivery: { pending: 0, unmapped: 0, failed: 1, received: 2, accepted: 3, rejected: 3 },
  reporting: { not_required: 0, pending: 0, unmapped: 0, unknown: 1, reported: 2, failed: 2 },
};

export function trackRank(track: ExchangeTrack, state: string): number {
  return RANK[track][state] ?? 0;
}

/** A buyer decision: accepted and rejected share a rank, so rank cannot order them. */
const BUYER_DECISIONS = new Set(["accepted", "rejected"]);

/**
 * Whether an observation may replace the current state. Local decisions are not rank-guarded (a
 * resend legitimately moves a failed dispatch back to queued), with one exception: a buyer
 * decision is sticky for every source. It changes only to a different decision: on a strictly
 * newer provider time when both times are known, or on arrival order when either time is missing.
 * A replay with an older or equal time never flips it (an exact replay is deduplicated).
 */
export function observationIsStale(args: {
  track: ExchangeTrack;
  currentState: string;
  currentObservedAt: Date | null;
  nextState: string;
  nextObservedAt: Date | null;
  fromProvider: boolean;
}): boolean {
  if (
    args.nextObservedAt &&
    args.currentObservedAt &&
    args.nextObservedAt.getTime() < args.currentObservedAt.getTime()
  ) {
    return true;
  }
  if (
    args.track === "buyer_delivery" &&
    BUYER_DECISIONS.has(args.currentState) &&
    args.nextState !== args.currentState
  ) {
    // When both provider times are present the next must be strictly newer. When either is
    // missing there is no order to protect, so a different decision received later applies (the
    // legacy track did the same); exact replays are caught by the observation dedupe key.
    const timesKnown = args.nextObservedAt !== null && args.currentObservedAt !== null;
    const supersedes =
      !timesKnown || args.nextObservedAt!.getTime() > args.currentObservedAt!.getTime();
    // Only another decision can supersede a decision.
    return !(supersedes && BUYER_DECISIONS.has(args.nextState));
  }
  if (!args.fromProvider) return false;
  if (args.nextState === "unmapped") return args.currentState !== TRACK_INITIAL_STATE[args.track];
  return trackRank(args.track, args.nextState) < trackRank(args.track, args.currentState);
}

/** Labels shown to people; the locale keys carry the explanations in English and Arabic. */
export const TRACK_LABEL_KEYS: Record<ExchangeTrack, string> = {
  validation: "einvoicing.exchange.track.validation",
  dispatch: "einvoicing.exchange.track.dispatch",
  buyer_delivery: "einvoicing.exchange.track.buyer_delivery",
  reporting: "einvoicing.exchange.track.reporting",
};
