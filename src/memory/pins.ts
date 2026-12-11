/**
 * Pinned constraint scoping, expiry extraction, rendering visibility, and salience ranking.
 */
import type {
  EpisodeStatus,
  PinnedConstraint,
} from "../types.js";

const GLOBAL_SAFETY_PIN_RE =
  /\b(credential|secret|tokens?|password|api[_-]?key|privacy|private (?:message|conversation|text)|no message text|message text leaves|never (?:push|force|amend|rebase|commit|print|touch|leak|flash|share|run)|do not (?:push|leak|print|share|echo|copy)|force-push|amend|rebase|forbidden|safety constraint|never flash)\b/i;

/**
 * M2 pin scoping helper: a pin is a durable `global` owner/privacy/safety rule when it carries
 * generic safety vocabulary; otherwise it is `episode`-scoped (approval cards, subagent briefs,
 * task-local gates) and must not be presented as a global active constraint once its episode closes.
 */
export function isGlobalSafetyPinText(text: string): boolean {
  return GLOBAL_SAFETY_PIN_RE.test(text);
}

const PIN_EXPIRY_RE =
  /\b(?:expire[sd]?(?:\s+\w+)?|valid (?:until|through)|until)\s*:?\s+(\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?(?:\s*(?:UTC|GMT|Z))?)\b/i;

/**
 * M2 pin scoping helper: extract an explicit time bound (e.g. a question-card expiry) so a
 * time-bounded approval is never mistaken for a permanent constraint. Returns the matched
 * date text, or `undefined` when the pin carries no expiry marker.
 */
export function extractPinExpiry(text: string): string | undefined {
  const m = PIN_EXPIRY_RE.exec(text);
  const raw = m?.[1]?.trim();
  return raw && raw.length > 0 ? raw : undefined;
}

function parseExpiryMs(expiresAt: string): number | undefined {
  const normalized = expiresAt.replace(" ", "T").replace(/\s+(UTC|GMT)$/, "Z").replace(/\s+Z$/, "Z");
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : undefined;
}

export interface PinScopingInput {
  pins: readonly PinnedConstraint[];
  /** Card id -> episode id routing from Stage 1B. */
  cardEpisode: (cardId: string) => string | undefined;
  /** Current episode status after `mergeEpisodes`. */
  episodeStatus: (episodeId: string) => EpisodeStatus | undefined;
  /** Compaction clock, used to demote pins whose explicit expiry has passed. */
  nowMs: number;
}

export interface PinScopingResult {
  pins: PinnedConstraint[];
  stats: { global: number; episodeOpen: number; episodeClosedDemoted: number; expiredDemoted: number };
}

/**
 * M2: annotate every pin with `scope` / `episodeId` / `expiresAt`. Durable owner/privacy/safety
 * rules stay `global` (rendered verbatim, immutable). Task-scoped pins (approval cards, subagent
 * briefs) are `episode`-scoped: rendered while the episode is open, demoted to manifest-only audit
 * once the episode closes or their explicit expiry has passed. Immutability accounting is unchanged
 * (every pin stays in `manifest.pinnedConstraints`).
 */
export function scopePinnedConstraints(input: PinScopingInput): PinScopingResult {
  const stats = { global: 0, episodeOpen: 0, episodeClosedDemoted: 0, expiredDemoted: 0 };
  const pins = input.pins.map((pin) => {
    const out: PinnedConstraint = { ...pin };
    const episodeId = pin.episodeId ?? input.cardEpisode(pin.cardId);
    if (episodeId) out.episodeId = episodeId;
    const expiresAt = pin.expiresAt ?? extractPinExpiry(pin.text);
    if (expiresAt) out.expiresAt = expiresAt;

    const episodeStatus = episodeId ? input.episodeStatus(episodeId) : undefined;
    const expired =
      expiresAt !== undefined && (parseExpiryMs(expiresAt) ?? Number.POSITIVE_INFINITY) < input.nowMs;
    const durableSafety = isGlobalSafetyPinText(pin.text);

    if (durableSafety && !expired) {
      out.scope = "global";
      stats.global++;
    } else if (episodeId) {
      out.scope = "episode";
      if (expired) {
        stats.expiredDemoted++;
      } else if (episodeStatus === "closed") {
        stats.episodeClosedDemoted++;
      } else {
        stats.episodeOpen++;
      }
    } else {
      // Unknown provenance: keep visible (safe default) but never claim time-bounded pins are global.
      out.scope = expired ? "episode" : "global";
      if (expired) stats.expiredDemoted++;
      else stats.global++;
    }
    return out;
  });
  return { pins, stats };
}

/** Whether a pin should be rendered in the model-visible body given current episode statuses. */
export function isPinRendered(
  pin: PinnedConstraint,
  episodeStatus: (episodeId: string) => EpisodeStatus | undefined,
): boolean {
  if (pin.text.trim().length === 0) return false;
  if ((pin.scope ?? "global") === "global") return true;
  if (!pin.episodeId) return true;
  return episodeStatus(pin.episodeId) !== "closed";
}

// ---------------------------------------------------------------------------
// Unified Tiered Salience Rankers (design/16 §2)
// ---------------------------------------------------------------------------

type EpisodeStatusLookup =
  | ((episodeId: string) => EpisodeStatus | undefined)
  | ReadonlyMap<string, EpisodeStatus>;

function lookupEpisodeStatus(
  episodeStatus: EpisodeStatusLookup,
  episodeId: string,
): EpisodeStatus | undefined {
  return typeof episodeStatus === "function"
    ? episodeStatus(episodeId)
    : episodeStatus.get(episodeId);
}

/**
 * Tier 0 pin salience ranker (design/16 §2, Rule J1):
 *   1. active `global` pins (not expired)
 *   2. active `episode` pins (not expired, episode open or unknown)
 *   3. `episode` closed or expired pins
 * Within the same tier, chronological order (`seq` asc, then input index) is preserved.
 * Raw cross-window / cross-compaction JEV `probability` is NEVER used as a sort key.
 */
export function rankPinsBySalience(
  pins: readonly PinnedConstraint[],
  episodeStatus: EpisodeStatusLookup,
  nowMs: number = Date.now(),
): PinnedConstraint[] {
  const pinTier = (pin: PinnedConstraint): number => {
    const expired =
      pin.expiresAt !== undefined &&
      (parseExpiryMs(pin.expiresAt) ?? Number.POSITIVE_INFINITY) < nowMs;
    if (expired) return 1;
    if ((pin.scope ?? "global") === "global") return 3;
    if (pin.episodeId && lookupEpisodeStatus(episodeStatus, pin.episodeId) === "closed") {
      return 1;
    }
    return 2;
  };
  return pins
    .map((pin, idx) => ({ pin, idx, tier: pinTier(pin) }))
    .sort((a, b) => b.tier - a.tier || a.pin.seq - b.pin.seq || a.idx - b.idx)
    .map((entry) => entry.pin);
}

