/** L1 calibration contracts. Tri-state `null` means unlabeled and is excluded from that metric. */

export const PREDICATE_KEYS = [
  "userCorrectionOrPushback",
  "expectationViolationOrTrap",
  "conditionalTradeoffHeuristic",
  "collaborationOrTasteSignal",
] as const;

export type PredicateKey = (typeof PREDICATE_KEYS)[number];
export type TriState = boolean | null;

export interface SourceEvidence {
  cardId: string;
  seq: number;
  /** Field of the projected card dump that contains the quote. */
  field: "user" | "assistant" | "tools" | "ptc" | "outs";
  /** Verbatim substring of that field. Never checkpoint prose. */
  quote: string;
}

export interface StratifiedLabel {
  cardId: string;
  seqRange: { start: number; end: number };
  stratum: "instinct" | "routine" | "housekeeping" | "pin" | "episode" | "banner" | "mixed";
  evidence: SourceEvidence[];
  /** Durable operational instinct, owner gate, or reusable trap. */
  instinct: TriState;
  /** Routine read-only inspection with no decision, artifact, or rule. */
  routine: TriState;
  /** Passive inbox banner or dismissed regenerable-file reminder that Stage 1A should drop. */
  housekeeping: TriState;
  /** Explicit owner/reviewer hard constraint that should pin verbatim. */
  hardPin: TriState;
  /** The card's user text is only a passive notification envelope. */
  passiveBanner: TriState;
  predicates: Record<PredicateKey, TriState>;
  /** Frozen episode id. `null` when the route is not uniquely supported by the quote. */
  episodeId: string | null;
  note: string;
}

export interface LabelFile {
  schemaVersion: 1;
  corpus: "ac193334";
  cardDump: string;
  ontology: string;
  labelingRule: string;
  labels: StratifiedLabel[];
}

export interface MenuOrder {
  name: "identity" | "reversed" | "left-shifted";
  episodeIds: string[];
}

export interface GateFraction {
  numerator: number;
  denominator: number;
  value: number | null;
  threshold: number;
  comparator: ">=" | "<=";
  passed: boolean | null;
}

export interface Confusion {
  tp: number;
  fp: number;
  tn: number;
  fn: number;
  labeled: number;
  unlabeledExcluded: number;
}

export interface QuantileSummary {
  n: number;
  p10: number | null;
  p50: number | null;
  p90: number | null;
}

export interface ThresholdBands {
  n: number;
  lt_0_35: number;
  b_0_35_0_70: number;
  b_0_70_0_85: number;
  gte_0_85: number;
}

export interface ClassSlice {
  trueClass: { quantiles: QuantileSummary; bands: ThresholdBands };
  falseClass: { quantiles: QuantileSummary; bands: ThresholdBands };
}

export interface TransportAccounting {
  attempted: number;
  succeeded: number;
  failed: number;
  failures: Array<{ stage: string; cardIds: string[]; sanitizedReason: string }>;
  /** Failures are never counted as classifier mistakes. */
  excludedFromClassifierDenominators: number;
}

export type LiveGateStatus = "MEASURED" | "NOT_MEASURED";

export interface L1Results {
  schemaVersion: 1;
  mode: "offline-heuristic" | "live-jev";
  generatedAt: string;
  snapshotFingerprint: string;
  corpus: { cards: number; seqStart: number; seqEnd: number };
  labels: {
    includedCards: number;
    unlabeledCards: number;
    coverageByMetric: Record<string, { labeled: number; excluded: number }>;
  };
  menuOrders: MenuOrder[];
  heuristic: {
    disclaimer: string;
    gates: Record<string, GateFraction>;
    confusion: Record<string, Confusion>;
    menuFlip: {
      reversed: GateFraction;
      leftShifted: GateFraction;
      comparableCards: number;
    };
    calibration: {
      predicates: Record<string, ClassSlice>;
      choose: {
        correct: { margin: QuantileSummary; entropy: QuantileSummary };
        incorrect: { margin: QuantileSummary; entropy: QuantileSummary };
      };
    };
    recommendations: string[];
  };
  live: {
    status: LiveGateStatus;
    transport: TransportAccounting;
    deferredCommand: string | null;
    reason: string | null;
  };
  supersessionFixtures: {
    cases: number;
    passed: number;
    failed: string[];
  };
}
