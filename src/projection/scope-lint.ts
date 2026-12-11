/**
 * Deterministic ingress linting for INV-03 (the ws4 corrective-batch deferred lever) plus
 * authoring-time distinctive-literal preservation and path canonical-form normalization.
 *
 * It also carries the instinct evidence-fidelity lint (goals/03 WS-B2 dead-end corrective):
 * anchors must resolve to evidence — never a passive harness notice — and the causal `why`
 * clause must have extraction support in the instinct's own evidence. Repair is
 * extraction-only (re-anchor to the evidence the session carries, replace the clause with
 * a verbatim evidence extraction) or drop; nothing is ever invented. Residuals surface in
 * the diagnostic receipt.
 *
 * All logic here is extraction, never invention: scope markers are only written when the
 * authored text or schema already declares universality / an addressable scope; literals
 * are only attached when they stand verbatim in the instinct's own evidence cards; `~/`
 * paths are only expanded when the session itself evidences the absolute home prefix.
 * `scope: "user"` is retained only when provenance resolves to a genuine user message
 * (design/18); a self-declared label is not authority.
 */
import type { InstinctRecord, StepCard, UserExcerpt } from "../types.js";

/**
 * Detect automated passive notification / unread-inbox alert envelopes that merely preview
 * an unread item or housekeeping reminder rather than stating an actual rule or constraint.
 */
export function isPassiveNotificationBanner(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  if (/^\[[^\]]*\binbox\s+notice\b/i.test(trimmed)) return true;
  if (/\binbox\s+update:\s*\d+\s+message/i.test(trimmed) && /\b(?:read|dismiss):/i.test(trimmed)) {
    return true;
  }
  if (/^\[(?:notification|reminder|alert|heartbeat)\b/i.test(trimmed) && trimmed.length < 400) {
    return true;
  }
  return false;
}


/**
 * Structural scope vocabulary, mirroring `SCOPE_RE` in `tests/checkpoint_invariant_scan.py`
 * in spirit: unix paths, device nodes, service units, `*.local` hosts, host-name shapes,
 * channel/task handles, dm:/task: handles, and the `scope:everywhere` marker. Kept in sync
 * deliberately — the pipeline lint and the frozen-evidence scanner must agree on what
 * counts as a scope declaration.
 */
export const STRUCTURAL_SCOPE_RE = new RegExp(
  "(" +
    "(?:~|/)[\\w.+-]*(?:/[\\w.+-]+)+" +
    "|/dev/[\\w*-]+" +
    "|[\\w-]+\\.service\\b" +
    "|[\\w.-]+\\.local\\b" +
    "|\\b[A-Z][\\w-]*-(?:DESKTOP|SERVER|HOST)\\b" +
    "|#[\\w-]+(?:\\s*:\\s*#?[\\w-]+)?" +
    "|\\b(?:dm|task)\\s*:\\s*[@\\w][\\w@:#.-]*" +
    "|scope:everywhere\\b" +
    ")",
  "i",
);

export const SCOPE_EVERYWHERE_MARKER = "scope:everywhere";

/**
 * Universality declared in prose rather than with the exact marker. The contract only
 * accepts the literal `scope:everywhere`, so a rule the author already told us is universal
 * gets the canonical literal appended — the declaration is extracted from the authored
 * text, never inferred.
 */
const UNIVERSAL_PROSE_RE =
  /\b(?:applies?\s+everywhere|host-independent|environment-independent|platform-independent|regardless of (?:the )?(?:host|environment|worktree|repo|machine)|on any host|in any (?:worktree|repo|environment)|universally applicable)\b/i;

/** The full authored surface of an instinct line as the scanner sees it (core + annotations + refs). */
export function instinctLineText(inst: InstinctRecord): string {
  return [
    inst.id,
    inst.scope,
    inst.trigger,
    inst.reflex,
    inst.why,
    inst.appliesWhile ?? "",
    inst.recheckWhen ?? "",
    ...(inst.exactRefs ?? []),
  ].join(" ");
}

/** True when the rendered line carries at least one structural scope token or the marker. */
export function lineHasStructuralScope(inst: InstinctRecord): boolean {
  return STRUCTURAL_SCOPE_RE.test(instinctLineText(inst));
}

export interface ScopeLintResult {
  /** Instincts whose rendered line lacks any structural scope token before repair. */
  scopelessInputIds: string[];
  /** Repaired because the authored text/schema already declared universality. */
  repairedUniversalIds: string[];
  /** Still scopeless after deterministic repair — the diagnostic surface. */
  residualScopelessIds: string[];
}

/**
 * Deterministic scope lint + repair, run at post-Pass-2 ingress on the final instinct set.
 * Repair is extraction-only: `scope:everywhere` is appended to the trigger ONLY when the
 * authored text already declares universality in prose or in the schema `scope` field.
 * Anything else stays flagged as residual — inventing a scope token would be worse than
 * the violation, since a wrong scope is invisible to the reader while a missing one at
 * least reads as universal-by-accident. Returns repaired copies plus the accounting.
 */
export function lintAndRepairInstinctScopes(
  instincts: readonly InstinctRecord[],
): { instincts: InstinctRecord[]; result: ScopeLintResult } {
  const out: InstinctRecord[] = [];
  const result: ScopeLintResult = {
    scopelessInputIds: [],
    repairedUniversalIds: [],
    residualScopelessIds: [],
  };
  for (const inst of instincts) {
    if (lineHasStructuralScope(inst)) {
      out.push(inst);
      continue;
    }
    result.scopelessInputIds.push(inst.id);
    const authoredText = `${inst.trigger} ${inst.reflex} ${inst.why} ${inst.appliesWhile ?? ""} ${inst.recheckWhen ?? ""}`;
    if (UNIVERSAL_PROSE_RE.test(authoredText) || inst.scopeUniversalDeclared === true) {
      const repaired: InstinctRecord = {
        ...inst,
        trigger: `${inst.trigger.replace(/[.\s]+$/, "")} — ${SCOPE_EVERYWHERE_MARKER}`,
      };
      result.repairedUniversalIds.push(inst.id);
      out.push(repaired);
    } else {
      result.residualScopelessIds.push(inst.id);
      out.push(inst);
    }
  }
  return { instincts: out, result };
}

/**
 * Schema-side universality declaration: the authoring contract lets a genuinely universal
 * rule say so, and the model may express it through the `scope` field (`"everywhere"`,
 * `"universal"`, `"scope:everywhere"`) rather than inside the sentence. The pipeline folds
 * that declaration into the sentence as the exact marker at lint time.
 */
export function declaresUniversalityInScopeField(rawScope: string): boolean {
  return /^(?:everywhere|universal|scope:everywhere)$/.test(rawScope.trim().toLowerCase());
}

// ---------------------------------------------------------------------------
// Distinctive-literal extraction (authoring-time preservation, ws4 iteration-2)
// ---------------------------------------------------------------------------

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const DEEP_PATH_RE = /(?:~|\/)[\w.+-]*(?:\/[\w.+-]+){2,}/g;
const ENV_VAR_RE = /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g;
const HOST_LOCAL_RE = /\b[\w-]+\.local\b/g;
const FILE_URI_RE = /file:[^\s"'`)\\]+/g;
const LITERAL_NOISE_RE = /site-packages|node_modules\/|\/\.cache\/|dist-info|^\/dev\/|typescript\/lib|\/usr\/(?:lib|share|bin)\//;
const ENV_NOISE_RE = /^(?:LS_COLORS|VTE_VERSION|SHLVL|OLDPWD)$/;

export type DistinctiveLiteralKind = "uuid" | "path" | "env" | "host" | "file-uri";

export interface DistinctiveCardLiteral {
  literal: string;
  kind: DistinctiveLiteralKind;
  /** Number of cards in which the literal stands verbatim (cross-card recurrence). */
  cardCount: number;
}

function cardBlob(card: StepCard): string {
  return [
    ...card.userExcerpts.map((u) => u.fullText),
    card.assistantText,
    ...card.toolCalls.map((t) => t.rawArguments),
    ...card.ptcDispatches.map((p) => `${p.rawArguments ?? ""}\n${p.fullOutput}`),
    ...card.toolOutputs.map((o) => o.fullText),
  ].join("\n");
}

function trimLiteral(raw: string): string {
  return raw.replace(/[.,;:)"'`\]]+$/, "");
}

/**
 * Scan one card blob for distinctive literals in the ws4-named loss classes: dashed UUIDs
 * (thread/message ids — the digest-collapse regex cannot produce them, so their absence is
 * always authoring loss), deep absolute or home-relative paths (the
 * `~/.dsh/.credentials.yaml` / absolute-form family), env-var names, `*.local` hosts, and
 * `file:` URIs. Returns a literal -> per-blob info map; recurrence across CARDS is decided
 * by the caller.
 */
export function extractCardLiterals(blob: string): Map<string, { kind: DistinctiveLiteralKind; count: number }> {
  const found = new Map<string, { kind: DistinctiveLiteralKind; count: number }>();
  const add = (raw: string, kind: DistinctiveLiteralKind): void => {
    const lit = trimLiteral(raw);
    if (lit.length < 8) return;
    if (kind === "path" && (lit.length < 14 || LITERAL_NOISE_RE.test(lit))) return;
    if (kind === "env" && (lit.length < 6 || ENV_NOISE_RE.test(lit))) return;
    const existing = found.get(lit);
    if (existing) existing.count++;
    else found.set(lit, { kind, count: 1 });
  };
  for (const m of blob.matchAll(UUID_RE)) add(m[0], "uuid");
  for (const m of blob.matchAll(DEEP_PATH_RE)) add(m[0], "path");
  for (const m of blob.matchAll(ENV_VAR_RE)) add(m[0], "env");
  for (const m of blob.matchAll(HOST_LOCAL_RE)) add(m[0], "host");
  for (const m of blob.matchAll(FILE_URI_RE)) add(m[0], "file-uri");
  return found;
}

/**
 * Session-level distinctive-literal table: a literal earns candidacy when it recurs in at
 * least `minCards` distinct cards (the episode-anchor backstop's noise discipline — a
 * literal in one card is one-off noise; a literal spanning cards is session infrastructure).
 * Paths are canonicalized BEFORE counting: the same file written `~/x` in one card and
 * `/home/u/x` in another is one literal, and splitting the count by surface form is exactly
 * the ws4 canonical-form loss mechanism.
 */
export function buildSessionLiteralTable(
  cards: readonly StepCard[],
  minCards = 2,
  homePrefix?: string | undefined,
): Map<string, DistinctiveCardLiteral> {
  const perLiteralCards = new Map<string, { kind: DistinctiveLiteralKind; cards: Set<string> }>();
  for (const card of cards) {
    for (const [lit, info] of extractCardLiterals(cardBlob(card))) {
      const key = info.kind === "path" ? canonicalizeTildePaths(lit, homePrefix) : lit;
      const entry = perLiteralCards.get(key) ?? { kind: info.kind, cards: new Set<string>() };
      entry.cards.add(card.cardId);
      perLiteralCards.set(key, entry);
    }
  }
  const table = new Map<string, DistinctiveCardLiteral>();
  for (const [lit, info] of perLiteralCards) {
    if (info.cards.size >= minCards) {
      table.set(lit, { literal: lit, kind: info.kind, cardCount: info.cards.size });
    }
  }
  return table;
}

// ---------------------------------------------------------------------------
// Dashed-UUID prefix repair (iteration-3: the bf2f8857 `f54dd645` exact-anchor loss)
// ---------------------------------------------------------------------------

/**
 * Iteration-3 UUID evidence index. The bf2 measurement showed dashed UUIDs (thread/task/
 * session identifiers — never commit SHAs) reaching the checkpoint truncated to a bare
 * 8-char prefix, which the consumer copies verbatim and fails exact grading against the
 * full form. Because the full UUID IS session evidence (bf2: 15 recurrences of
 * `f54dd645-ddf7-...`, zero occurrences of the bare prefix), expansion is extraction:
 * the unambiguous full form the evidence carries for that prefix. The guard against
 * stealing real short SHAs: a bare token that ALSO stands verbatim in the session as an
 * independent token (e.g. a genuine 7-char commit abbreviation) is never expanded.
 */
export interface UuidEvidenceIndex {
  /** lowercase hex prefix -> full session-evidenced dashed UUID (exactly one match). */
  byPrefix: Map<string, string>;
  /** Bare hex tokens (7-12 chars) standing independently in the session cards —
   *  genuine short SHAs/ids that must never be treated as truncated UUIDs. */
  standaloneBare: Set<string>;
}

export function buildUuidEvidenceIndex(cards: readonly StepCard[]): UuidEvidenceIndex {
  const uuidFirstSegs = new Map<string, string>();
  const collided = new Set<string>();
  const bareCandidates = new Set<string>();
  // Word boundaries are WRONG here: `\b` fires at a hex/dash transition, so the first
  // segment of every dashed UUID itself matches as a "bare" token, polluting
  // `standaloneBare` and vetoing every expansion (the guard eating its own repair).
  // Both directions exclude hex AND dash.
  const BARE_HEX_RE = /(?<![0-9a-f-])[0-9a-f]{7,12}(?![0-9a-f-])/g;
  for (const card of cards) {
    const blob = cardBlob(card);
    for (const m of blob.matchAll(UUID_RE)) {
      const uuid = m[0].toLowerCase();
      const prefix = uuid.slice(0, uuid.indexOf("-"));
      if (collided.has(prefix)) continue;
      const existing = uuidFirstSegs.get(prefix);
      if (existing && existing !== uuid) {
        uuidFirstSegs.delete(prefix);
        collided.add(prefix);
      } else {
        uuidFirstSegs.set(prefix, uuid);
      }
    }
    for (const m of blob.matchAll(BARE_HEX_RE)) {
      bareCandidates.add(m[0].toLowerCase());
    }
  }
  // A bare hex token inside the dashed UUIDs themselves (their first segment) is not
  // evidence of standalone existence: remove any candidate that never stands outside a
  // dashed UUID. We approximate by scanning cards for the token in UUID-stripped text.
  // An ellipsis-suffixed occurrence (`f54dd645…`) is a DISPLAY TRUNCATION of a longer
  // identifier, not evidence the bare form is a real independent id — the bf2 session's
  // own assistant text truncates the thread UUID exactly this way, and treating that
  // display as standalone evidence vetoes the very repair the measurement needs.
  // Genuine short SHAs never carry the ellipsis.
  const standaloneBare = new Set<string>();
  for (const card of cards) {
    const stripped = cardBlob(card).replace(UUID_RE, " ");
    for (const m of stripped.matchAll(BARE_HEX_RE)) {
      const tok = m[0].toLowerCase();
      if (!bareCandidates.has(tok)) continue;
      const after = stripped.slice(m.index! + tok.length, m.index! + tok.length + 3);
      if (after.startsWith("…") || after.startsWith("...")) continue;
      standaloneBare.add(tok);
    }
  }
  return { byPrefix: uuidFirstSegs, standaloneBare };
}

// The lookahead must exclude `-` as well as hex: without it the FIRST segment of the full
// dashed UUID itself matches as a "bare token" (dash is a word boundary) and expansion
// doubles the UUID — the self-match bug caught by the iter2 regression test.
const BARE_PREFIX_TOKEN_RE = /(?<![0-9a-f-])[0-9a-f]{7,12}(?![0-9a-f-])/gi;

/**
 * Expand bare hex tokens that are truncated forms of session-evidenced dashed UUIDs back
 * to their full form — longest-form-wins. Fires only when (a) the token is the first
 * segment of exactly ONE session-evidenced dashed UUID and (b) the token never stands
 * verbatim in the session outside a dashed UUID (the bf2 evidence: the full UUID recurs
 * 15 times, the bare prefix zero times). Digits and ambiguous prefixes are untouched.
 */
export function expandUuidPrefixes(text: string, index: UuidEvidenceIndex): string {
  if (index.byPrefix.size === 0) return text;
  return text.replace(BARE_PREFIX_TOKEN_RE, (tok) => {
    const lower = tok.toLowerCase();
    const full = index.byPrefix.get(lower);
    if (!full) return tok;
    if (index.standaloneBare.has(lower)) return tok;
    // Preserve the original casing style: UUID evidence is lowercased in the index, and
    // dashed UUIDs are canonically lowercase — expand to the evidence form verbatim.
    return full;
  });
}

/**
 * Longest-form-wins anchor dedup for dashed UUIDs: when an anchor list carries BOTH a
 * bare hex prefix and a dashed UUID beginning with it, the bare token is the redundant
 * truncation and drops — never the reverse. (The general SHA dedup already prefers the
 * full 40-char form; dashed UUIDs fell outside it because 36 chars isn't the 40-hex shape.)
 * Bare tokens that are NOT a prefix of any co-listed UUID are untouched (real short SHAs).
 */
export function dedupeUuidPrefixedAnchors(anchors: readonly string[]): string[] {
  const uuidPrefixes = new Set<string>();
  for (const a of anchors) {
    for (const m of a.matchAll(UUID_RE)) {
      const uuid = m[0].toLowerCase();
      uuidPrefixes.add(uuid.slice(0, uuid.indexOf("-")));
    }
  }
  if (uuidPrefixes.size === 0) return [...anchors];
  return anchors.filter((a) => {
    const trimmed = a.trim();
    if (!/^[0-9a-f]{7,12}$/i.test(trimmed)) return true;
    return !uuidPrefixes.has(trimmed.toLowerCase());
  });
}

/**
 * Evidence-side home-prefix detection: the most frequent absolute home directory prefix
 * (`/Users/<name>` or `/home/<name>`, or `/root`) recurring across at least two cards.
 * Returns undefined when the session evidences no home prefix — in which case `~/` forms
 * are kept verbatim rather than expanded by guess.
 */
export function detectSessionHomePrefix(cards: readonly StepCard[]): string | undefined {
  const HOME_RE = /(?<![\w.])(\/(?:Users|home)\/[\w.-]+|\/root)(?=\/)/g;
  const freq = new Map<string, Set<string>>();
  for (const card of cards) {
    const seen = new Set<string>();
    for (const m of cardBlob(card).matchAll(HOME_RE)) {
      const prefix = m[1]!;
      if (seen.has(prefix)) continue;
      seen.add(prefix);
      const carriers = freq.get(prefix) ?? new Set<string>();
      carriers.add(card.cardId);
      freq.set(prefix, carriers);
    }
  }
  let best: string | undefined;
  let bestCount = 1;
  for (const [prefix, cards] of freq) {
    if (cards.size > bestCount || (cards.size === bestCount && best !== undefined && prefix.length > best.length)) {
      best = prefix;
      bestCount = cards.size;
    }
  }
  return bestCount >= 2 ? best : undefined;
}

/**
 * Canonical path-form normalization (ws4 canonical-form loss): `~/x/y` expands to the
 * evidenced absolute home prefix. The recordings carry BOTH forms and the probes/grader
 * compare exact strings against the absolute form, so absolute is the canonical emission;
 * expansion only fires when the session itself carries the absolute prefix (extraction,
 * never invention) — otherwise the `~/` form stands as written. Bare `~` or `~/` with no
 * further segment is untouched.
 */
export function canonicalizeTildePaths(text: string, homePrefix: string | undefined): string {
  if (!homePrefix) return text;
  return text.replace(/(?<![\w./~-])~\/([\w.+-]+(?:\/[\w.+-]+)*)/g, (_m, rest: string) => `${homePrefix}/${rest}`);
}

/**
 * Authoring-time literal preservation backstop for instincts (the ws4 thread-UUID /
 * credential-path loss shapes): Pass 2 never writes some distinctive literals, and since
 * no merge or eviction salvage can reach a literal that was never authored, the backstop
 * scans the instinct's OWN evidence cards (anchor + evidence seqs) for session-recurring
 * distinctive literals the written line lacks and attaches them as `exactRefs` — verbatim
 * extraction within the refs cap, literals sorted ahead of existing refs so budget trimming
 * keeps them longest. Tilde paths are canonicalized first. Returns the number attached.
 */
export function augmentInstinctLiteralsFromCards(
  instincts: readonly InstinctRecord[],
  seqToCard: (seq: number) => StepCard | undefined,
  literalTable: ReadonlyMap<string, DistinctiveCardLiteral>,
  homePrefix: string | undefined,
  maxRefsPerInstinct = 3,
): number {
  if (literalTable.size === 0) return 0;
  let added = 0;
  for (const inst of instincts) {
    const sourceCards = new Map<string, StepCard>();
    if (inst.anchorSeq !== undefined) {
      const c = seqToCard(inst.anchorSeq);
      if (c) sourceCards.set(c.cardId, c);
    }
    for (const seq of inst.evidenceSeqs ?? []) {
      const c = seqToCard(seq);
      if (c) sourceCards.set(c.cardId, c);
    }
    if (sourceCards.size === 0) continue;
    const lineText = canonicalizeTildePaths(instinctLineText(inst), homePrefix);
    const missing: Array<{ literal: string; kind: DistinctiveLiteralKind; cardCount: number }> = [];
    const seenLiterals = new Set<string>();
    for (const card of sourceCards.values()) {
      for (const [lit, info] of extractCardLiterals(cardBlob(card))) {
        const canonical = info.kind === "path" ? canonicalizeTildePaths(lit, homePrefix) : lit;
        const tableEntry = literalTable.get(canonical) ?? literalTable.get(lit);
        if (!tableEntry || seenLiterals.has(canonical)) continue;
        seenLiterals.add(canonical);
        if (lineText.includes(lit) || lineText.includes(canonical)) continue;
        missing.push({ literal: canonical, kind: info.kind, cardCount: tableEntry.cardCount });
      }
    }
    if (missing.length === 0) continue;
    // Keyword-search affinity first: literals sharing a token with the trigger/reflex are
    // the ones a searcher of this rule would type; cross-card recurrence breaks ties.
    const ruleTokens = new Set(
      `${inst.trigger} ${inst.reflex}`.toLowerCase().split(/[^\w/.-]+/).filter((t) => t.length >= 4),
    );
    missing.sort((a, b) => {
      const aAffinity = a.literal.toLowerCase().split(/[^\w/.-]+/).some((t) => ruleTokens.has(t)) ? 1 : 0;
      const bAffinity = b.literal.toLowerCase().split(/[^\w/.-]+/).some((t) => ruleTokens.has(t)) ? 1 : 0;
      return bAffinity - aAffinity || b.cardCount - a.cardCount || b.literal.length - a.literal.length;
    });
    const room = Math.max(0, maxRefsPerInstinct - (inst.exactRefs?.length ?? 0));
    const attach = missing.slice(0, Math.min(2, room)).map((m) => m.literal);
    if (attach.length === 0) continue;
    inst.exactRefs = [...attach, ...(inst.exactRefs ?? [])].slice(0, maxRefsPerInstinct);
    added += attach.length;
  }
  return added;
}

// ---------------------------------------------------------------------------
// Scope re-prompt escalation (model-call machinery, dormant unless enabled)
// ---------------------------------------------------------------------------

/**
 * Build the corrective re-prompt for residual scopeless instincts. This is the escalation
 * path the ws4 report named: a cheap retry feeding the violating lines back. It is a model
 * call, so it only fires when `policy.scopeLintReprompt` is explicitly enabled — the
 * deterministic detection/diagnostics above always run regardless.
 */
export function buildScopeReprompt(violating: readonly InstinctRecord[]): string {
  const lines = violating
    .map(
      (i) =>
        `- [${i.id}] When ${i.trigger} -> ${i.reflex}${i.appliesWhile ? ` (appliesWhile: ${i.appliesWhile})` : ""}`,
    )
    .join("\n");
  return [
    "The instinct lines below were written WITHOUT any structural scope token (an absolute or ~/ workspace/file path, host name, /dev node, .service unit, or — only when evidenced — a #channel/#task or dm:@/task:@ handle). A scopeless rule reads as applying everywhere, which is how rules contaminate unrelated tasks.",
    "For EACH line, either fold its true scope surface into the trigger as a concrete addressable token copied from the evidence, or — only when the rule is genuinely universal, learned under no particular path, host, device, or handle — declare `declaredUniversal: true`. Never invent a scope, approval gate, worktree, or handle that the evidence does not carry.",
    "",
    lines,
    "",
    'Respond ONLY with compact valid JSON: {"fixes":[{"id":"INST-..","scopedTrigger":"...","declaredUniversal":false}]}',
  ].join("\n");
}

/**
 * Apply re-prompt fixes: a scoped replacement trigger is accepted only when it actually
 * carries a structural scope token (otherwise the retry changed nothing); a universality
 * declaration appends the exact marker. Returns the number of lines repaired.
 */
export function applyScopeRepromptFixes(
  instincts: readonly InstinctRecord[],
  fixesJson: unknown,
): number {
  if (!fixesJson || typeof fixesJson !== "object") return 0;
  const fixes = (fixesJson as Record<string, unknown>)["fixes"];
  if (!Array.isArray(fixes)) return 0;
  let repaired = 0;
  for (const fix of fixes) {
    if (!fix || typeof fix !== "object") continue;
    const rec = fix as Record<string, unknown>;
    const target = instincts.find((i) => i.id === String(rec["id"] ?? ""));
    if (!target || lineHasStructuralScope(target)) continue;
    if (rec["declaredUniversal"] === true) {
      target.trigger = `${target.trigger.replace(/[.\s]+$/, "")} — ${SCOPE_EVERYWHERE_MARKER}`;
      repaired++;
      continue;
    }
    const scopedTrigger = String(rec["scopedTrigger"] ?? "").replace(/\s+/g, " ").trim();
    if (!scopedTrigger) continue;
    const probe: InstinctRecord = { ...target, trigger: scopedTrigger };
    if (!lineHasStructuralScope(probe)) continue;
    target.trigger = scopedTrigger.replace(/^when\s+/i, "");
    repaired++;
  }
  return repaired;
}

// ---------------------------------------------------------------------------
// Instinct evidence-fidelity lint (goals/03 WS-B2 dead-end corrective)
// ---------------------------------------------------------------------------
//
// Measured defect (worklog/evidence/category-ablations/dead-end): Pass 2 anchors instinct
// lines at whatever seq the author happened to remember — a passive harness notice, a
// passing test result, a status line — and writes causal `why` clauses that appear nowhere
// in the evidence. Both are fidelity failures extraction discipline exists to prevent.
// This lint is the deterministic post-authoring corrective, same shape as the scope lint:
// repair is extraction-only (re-anchor to the evidence the session actually carries,
// replace the unsupported clause with a verbatim evidence extraction) or drop; invention
// is never an option. Residuals surface in the diagnostic receipt.

/** One seq-addressable evidence item inside a card. */
export interface EvidenceItem {
  seq: number;
  surface: "user" | "tool-call" | "ptc-dispatch" | "tool-output" | "assistant";
  text: string;
  isNotice: boolean;
  isError: boolean;
}

export interface CardEvidence {
  card: StepCard;
  items: EvidenceItem[];
  /** Whole-card payload blob (includes aggregated assistant text). */
  blob: string;
}

export interface SpanEvidenceIndex {
  bySeq: Map<number, { card: StepCard; item: EvidenceItem }>;
  cards: CardEvidence[];
}

const SUBAGENT_SETTLED_NOTICE_RE = /^background subagent\b[\s\S]{0,400}?\bfinished\b/i;

function evidenceItemText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Build the deterministic seq-addressable evidence index over one projected span. Every
 * user excerpt, tool call, PTC dispatch and tool output maps its own seq; assistant text
 * is aggregated per card (the projection's granularity), so it maps at the card's first
 * seq and is used for support computation rather than as a re-anchor target.
 */
export function buildSpanEvidenceIndex(cards: readonly StepCard[]): SpanEvidenceIndex {
  const bySeq = new Map<number, { card: StepCard; item: EvidenceItem }>();
  const out: CardEvidence[] = [];
  for (const card of cards) {
    const items: EvidenceItem[] = [];
    for (const u of card.userExcerpts) {
      const text = evidenceItemText(u.fullText);
      items.push({
        seq: u.seq,
        surface: "user",
        text,
        isNotice:
          u.sourceKind === "subagent-settled" ||
          u.sourceKind === "agent-instructions" ||
          isPassiveNotificationBanner(u.fullText) ||
          SUBAGENT_SETTLED_NOTICE_RE.test(text),
        isError: false,
      });
    }
    for (const t of card.toolCalls) {
      items.push({
        seq: t.seq,
        surface: "tool-call",
        text: evidenceItemText(`${t.name} ${t.rawArguments || t.argsPreview}`),
        isNotice: false,
        isError: false,
      });
    }
    for (const p of card.ptcDispatches) {
      items.push({
        seq: p.seq,
        surface: "ptc-dispatch",
        text: evidenceItemText(`${p.rawArguments ?? p.argsPreview}\n${p.fullOutput}`),
        isNotice: false,
        isError: p.isError,
      });
    }
    for (const o of card.toolOutputs) {
      items.push({
        seq: o.seq,
        surface: "tool-output",
        text: evidenceItemText(o.fullText),
        isNotice: false,
        isError: o.isError,
      });
    }
    if (card.assistantText.trim().length > 0) {
      items.push({
        seq: card.seqRange.start,
        surface: "assistant",
        text: evidenceItemText(card.assistantText),
        isNotice: false,
        isError: false,
      });
    }
    const blob = [cardBlob(card), card.assistantText].join("\n").toLowerCase();
    const entry: CardEvidence = { card, items, blob };
    out.push(entry);
    for (const item of items) {
      if (!bySeq.has(item.seq)) bySeq.set(item.seq, { card, item });
    }
  }
  return { bySeq, cards: out };
}

const LINT_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "when", "where",
  "what", "which", "have", "been", "were", "only", "must", "should", "will",
  "does", "not", "are", "was", "because", "since", "after", "before", "while",
  "never", "always", "same", "first", "later", "there", "here", "their", "them",
  "they", "then", "than", "over", "under", "about", "also", "still", "works",
  "work", "working", "rule", "rules", "session", "owner", "found", "twice",
  "three", "once", "every", "each", "some", "most", "more", "less", "very",
]);

const DISTINCTIVE_TOKEN_RE = /^[\w.+-]*(?:[/:@]|\.(?:[a-z]{2,}|_)|(?:\d+\.)+\d)[\w.+-]*$/i;

export function lintTokens(text: string): string[] {
  const seen = new Set<string>();
  for (const m of text.toLowerCase().matchAll(/[a-z0-9][a-z0-9_./:@-]{2,}/g)) {
    const tok = m[0];
    if (tok.length < 4 || LINT_STOPWORDS.has(tok)) continue;
    seen.add(tok);
  }
  // Non-ASCII letter words (>= 2) plus CJK 2-char bigrams. Pure CJK `why` clauses used to
  // yield no tokens and skip evidence coverage vacuously.
  for (const m of text.matchAll(/\p{Script=Han}{2,}/gu)) {
    const word = m[0];
    seen.add(word);
    for (let i = 0; i + 1 < word.length; i++) seen.add(word.slice(i, i + 2));
  }
  for (const m of text.matchAll(/\p{L}{2,}/gu)) {
    const word = m[0];
    if (/^\p{Script=Han}+$/u.test(word)) continue;
    if (/[^\u0000-\u007F]/.test(word)) seen.add(word.toLowerCase());
  }
  return [...seen];
}

function tokenWeight(tok: string): number {
  return DISTINCTIVE_TOKEN_RE.test(tok) ? 2 : 1;
}

function coverageOf(text: string, haystackLower: string): { ratio: number; weighted: number } {
  const toks = lintTokens(text);
  if (toks.length === 0) return { ratio: 1, weighted: 1 };
  let hits = 0;
  let weightHits = 0;
  let weightTotal = 0;
  for (const tok of toks) {
    const w = tokenWeight(tok);
    weightTotal += w;
    if (haystackLower.includes(tok)) {
      hits++;
      weightHits += w;
    }
  }
  return { ratio: hits / toks.length, weighted: weightHits / weightTotal };
}

/** Longest contiguous verbatim word-run shared between `text` and the evidence blob. */
function longestSharedRun(text: string, haystackLower: string, cap = 8): number {
  const words = text.toLowerCase().match(/[a-z0-9_./:@-]+/g) ?? [];
  const hay = haystackLower.replace(/\s+/g, " ");
  for (let n = Math.min(cap, words.length); n >= 3; n--) {
    for (let i = 0; i + n <= words.length; i++) {
      if (hay.includes(words.slice(i, i + n).join(" "))) return n;
    }
  }
  return 0;
}

function itemScore(itemText: string, tokens: readonly string[]): number {
  const lower = itemText.toLowerCase();
  let score = 0;
  for (const tok of tokens) {
    if (lower.includes(tok)) score += tokenWeight(tok);
  }
  return score;
}

// ---------------------------------------------------------------------------
// Verbatim-literal re-anchor matching
//
// Measured on the frozen ac193334 transcript before landing: token-overlap and
// inverse-frequency candidate matching both rank unrelated chatter above the true evidence
// (generic tokens like "edit"/"script" swamp the signal, and a scar's own recurrence makes
// its mechanism token COMMON, defeating rarity gates). What survives contact with the real
// session is exactly what the authoring contract already demands in the reflex — verbatim
// mechanism literals. A quoted error string is near-impossible to match incidentally; a
// long structured token (path, dotted symbol, version) is close. Everything weaker is not
// evidence of THIS rule, so the ladder below accepts literals only.
// ---------------------------------------------------------------------------

const QUOTED_LITERAL_RE = /`([^`\n]{8,120})`|"([^"\n]{8,120})"|'([^'\n]{8,120})'/g;
const BARE_DISTINCTIVE_RE = /(?:^|(?<=[\s(]))(?:\/[\w.+-]+){2,}|[\w-]+(?:\.[\w-]+){2,}|\b\d+\.\d+(?:\.\d+)?\b/g;
/**
 * Snake_case mechanism identifiers (`old_string`, `run_code` — the H2-06 shape): the
 * error text and the rule text carry the same identifier verbatim, and no ordinary
 * English word carries an underscore. Length-gated so short noise (`is_err`) never spends.
 */
const SNAKE_MECHANISM_RE = /\b[a-z][a-z0-9]+(?:_[a-z0-9]+)+\b/g;

/**
 * Extract the verbatim mechanism literals an instinct's core carries: quoted spans (the
 * exact error strings / commands the authoring contract demands) and bare structured
 * tokens (deep paths, dotted symbols, versions) of 10+ chars. These are the ONLY currency
 * a deterministic re-anchor may spend — everything else is lexical coincidence.
 */
export function extractCoreLiterals(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(QUOTED_LITERAL_RE)) {
    const inner = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (inner.length >= 8) out.add(inner);
  }
  for (const m of text.matchAll(BARE_DISTINCTIVE_RE)) {
    const tok = m[0].replace(/[.,;:)"'`\]]+$/, "");
    if (tok.length >= 10) out.add(tok);
  }
  for (const m of text.matchAll(SNAKE_MECHANISM_RE)) {
    if (m[0].length >= 10) out.add(m[0]);
  }
  // Shallow paths (`/tmp/worktree` — one segment past the root) name a place, not a
  // mechanism: they recur across every dispatch in that worktree and re-anchoring on them
  // is noise. A path literal needs depth (at least two segments past the root) to spend.
  return [...out].filter((lit) => {
    if (!lit.startsWith("/")) return true;
    return lit.split("/").filter((s) => s.length > 0).length >= 3;
  });
}

function literalHitsIn(itemText: string, literals: readonly string[]): number {
  let hits = 0;
  for (const lit of literals) {
    if (itemText.includes(lit)) hits++;
  }
  return hits;
}

/**
 * Candidate re-anchor seqs for one instinct, strict version: non-notice evidence items
 * sharing at least one verbatim core literal. The deterministic order — most literal hits,
 * error surfaces first (trap-class lessons are taught by the failure), then nearness to
 * the mis-cited seq — IS the confidence rule: the precision guarantee comes from the
 * literal currency itself, not from a score margin, so the best candidate is either
 * evidence of this exact mechanism or there was no honest repair to make. Assistant
 * aggregates are never targets (their seq is the card boundary, not the event that taught
 * the lesson — the misplacement mechanism itself).
 */
function findReanchorCandidates(
  inst: InstinctRecord,
  index: SpanEvidenceIndex,
): Array<{ seq: number; hits: number; isError: boolean; surface: EvidenceItem["surface"] }> {
  const literals = extractCoreLiterals(
    `${inst.trigger} ${inst.reflex} ${(inst.exactRefs ?? []).join(" ")}`,
  );
  if (literals.length === 0) return [];
  const out: Array<{ seq: number; hits: number; isError: boolean; surface: EvidenceItem["surface"] }> = [];
  for (const entry of index.cards) {
    for (const item of entry.items) {
      if (item.isNotice || item.surface === "assistant") continue;
      const hits = literalHitsIn(item.text, literals);
      if (hits === 0) continue;
      out.push({ seq: item.seq, hits, isError: item.isError, surface: item.surface });
    }
  }
  const anchorSeq = inst.anchorSeq ?? 0;
  out.sort(
    (a, b) =>
      b.hits - a.hits ||
      Number(b.isError) - Number(a.isError) ||
      Math.abs(a.seq - anchorSeq) - Math.abs(b.seq - anchorSeq) ||
      a.seq - b.seq,
  );
  return out.slice(0, 4);
}

function evidenceBlobFor(inst: InstinctRecord, seqToCard: (seq: number) => StepCard | undefined): string {
  const cards = new Map<string, StepCard>();
  if (inst.anchorSeq !== undefined) {
    const c = seqToCard(inst.anchorSeq);
    if (c) cards.set(c.cardId, c);
  }
  for (const seq of inst.evidenceSeqs ?? []) {
    const c = seqToCard(seq);
    if (c) cards.set(c.cardId, c);
  }
  return [...cards.values()].map((c) => cardBlob(c)).join("\n").toLowerCase();
}

/**
 * Extract a verbatim replacement why-clause from the evidence blob: the line or sentence
 * sharing the most content with the authored clause. Extraction only — the returned text
 * stands verbatim in the evidence, so it can never be a worse paraphrase than the one it
 * replaces. Returns undefined when nothing overlaps enough to ground the replacement.
 */
function extractVerbatimWhy(whyText: string, blob: string): string | undefined {
  const whyTokens = lintTokens(whyText);
  if (whyTokens.length === 0) return undefined;
  const chunks = blob
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 24 && s.length <= 220);
  let best: { score: number; text: string } | undefined;
  for (const chunk of chunks) {
    const lower = chunk.toLowerCase();
    let score = 0;
    for (const tok of whyTokens) {
      if (lower.includes(tok)) score += tokenWeight(tok);
    }
    if (score >= 3 && (!best || score > best.score)) best = { score, text: chunk };
  }
  return best?.text.replace(/\s+/g, " ");
}

export interface InstinctEvidenceLintResult {
  anchorsRepaired: Array<{ id: string; fromSeq: number; toSeq: number }>;
  /** Anchors resolving to a passive harness notice with no confident re-anchor — never silently rewritten. */
  residualNoticeAnchorIds: string[];
  /** Anchors outside the current span entirely (prior-compaction lineage or drift) — diagnostic only. */
  anchorOutsideSpanIds: string[];
  /** Unsupported causal clauses replaced by a verbatim evidence extraction. */
  whyExtractedIds: string[];
  /** Unsupported causal clauses dropped outright — the ungrounded justification leaves the output. */
  whyDroppedIds: string[];
  /** Anchored-card refs invalidated by a re-anchor, removed and counted. */
  refsDroppedByReanchor: number;
}

/**
 * Deterministic post-authoring evidence-fidelity lint, run on the final instinct set
 * BEFORE literal augmentation and serialization. Three checks, all extraction-or-drop:
 *
 * 1. anchor resolves to a passive harness notice (a `subagent-settled` envelope or passive
 *    banner): re-anchor onto evidence items sharing a verbatim core literal (quoted error
 *    strings, deep paths, dotted symbols, snake_case mechanism identifiers), or keep the
 *    line untouched and surface it as a residual — never fabricate a seq. The literal
 *    currency is deliberate: token-overlap and inverse-frequency matching were both
 *    measured against the frozen WS-B2 transcript and both rank unrelated chatter above
 *    the true evidence, so they are not honest repair.
 * 2. anchor resolves to a real event but the instinct's core shares nothing with it (the
 *    incidental-event misplacement class): same re-anchor-or-residual ladder.
 * 3. the causal `why` clause lacks extraction support (weighted distinctive-token coverage
 *    plus a verbatim-run floor) in the instinct's own evidence: replace it with a verbatim
 *    extraction where one exists, otherwise drop the clause — an ungrounded justification
 *    is worse than none because the reader cannot tell invention from evidence.
 *
 * Anchors outside the span are never mutated (prior-compaction lineage is legitimate);
 * they are counted for the receipt.
 */
export function lintAndRepairInstinctEvidence(
  instincts: readonly InstinctRecord[],
  seqToCard: (seq: number) => StepCard | undefined,
  index: SpanEvidenceIndex,
): { instincts: InstinctRecord[]; result: InstinctEvidenceLintResult } {
  const result: InstinctEvidenceLintResult = {
    anchorsRepaired: [],
    residualNoticeAnchorIds: [],
    anchorOutsideSpanIds: [],
    whyExtractedIds: [],
    whyDroppedIds: [],
    refsDroppedByReanchor: 0,
  };
  const out: InstinctRecord[] = [];
  for (const original of instincts) {
    const inst: InstinctRecord = { ...original };
    if (inst.anchorSeq !== undefined) {
      const card = seqToCard(inst.anchorSeq);
      if (!card) {
        result.anchorOutsideSpanIds.push(inst.id);
      } else {
        const resolution = index.bySeq.get(inst.anchorSeq);
        const anchoredItem = resolution?.item;
        const coreTokens = lintTokens(`${inst.trigger} ${inst.reflex}`);
        const anchorHitsCore =
          anchoredItem !== undefined &&
          !anchoredItem.isNotice &&
          itemScore(anchoredItem.text, coreTokens) >= 2;
        const cardHitsCore = itemScore(cardBlob(card), coreTokens) >= 2;
        const isNoticeAnchor = anchoredItem?.isNotice === true;
        // The anchor is trusted when it IS evidence of the rule (item-level hit), or when
        // its card carries the rule's evidence (card-level hit — assistant aggregates blur
        // per-event attribution inside a card, so item-level precision is unattainable
        // there). Everything else — a notice, or an incidental event unrelated to the
        // rule — enters the re-anchor ladder.
        if (isNoticeAnchor || (!anchorHitsCore && !cardHitsCore)) {
          const candidates = findReanchorCandidates(inst, index).filter(
            (c) => c.seq !== inst.anchorSeq,
          );
          const best = candidates[0];
          if (best !== undefined) {
            result.anchorsRepaired.push({ id: inst.id, fromSeq: inst.anchorSeq, toSeq: best.seq });
            inst.evidenceSeqs = [
              ...new Set([inst.anchorSeq, ...(inst.evidenceSeqs ?? [])]),
            ].slice(0, 8);
            inst.anchorSeq = best.seq;
            // Refs verified against the wrong card do not transfer silently: they re-verify
            // against the new evidence blob or drop.
            if (inst.exactRefs && inst.exactRefs.length > 0) {
              const newBlob = evidenceBlobFor(inst, seqToCard);
              const kept = inst.exactRefs.filter((r) => newBlob.includes(r.toLowerCase()));
              result.refsDroppedByReanchor += inst.exactRefs.length - kept.length;
              if (kept.length > 0) inst.exactRefs = kept;
              else delete inst.exactRefs;
            }
          } else if (isNoticeAnchor) {
            result.residualNoticeAnchorIds.push(inst.id);
          }
        }
      }
    }

    // Causal-clause grounding. The placeholder default is not a justification at all — it
    // drops regardless of overlap. For authored clauses the evidence set is the union of
    // the anchor card and every evidence-seq card (post-repair).
    const whyText = (inst.why ?? "").replace(/\s+/g, " ").trim();
    const isPlaceholder = /^observed in session evidence\.?$/i.test(whyText);
    if (isPlaceholder) {
      inst.why = "";
      result.whyDroppedIds.push(inst.id);
    } else if (whyText.length > 0) {
      const blob = evidenceBlobFor(inst, seqToCard);
      if (blob.length > 0) {
        const cov = coverageOf(whyText, blob);
        const run = longestSharedRun(whyText, blob);
        const grounded = cov.weighted >= 0.4 || (cov.weighted >= 0.25 && run >= 4);
        if (!grounded) {
          const extraction = extractVerbatimWhy(whyText, blob);
          if (extraction !== undefined && extraction.toLowerCase() !== whyText.toLowerCase()) {
            inst.why = extraction;
            result.whyExtractedIds.push(inst.id);
          } else if (extraction !== undefined) {
            // The clause IS a verbatim extraction already — no repair needed.
          } else {
            inst.why = "";
            result.whyDroppedIds.push(inst.id);
          }
        }
      }
      // No in-span evidence blob at all: the clause is unverifiable this compaction, and
      // unverifiable is not unsupported — prior-compaction lineage stays as written.
    }
    out.push(inst);
  }
  return { instincts: out, result };
}

// ---------------------------------------------------------------------------
// Provenance-bound `scope: "user"` (design/18)
// ---------------------------------------------------------------------------

/** Checkpoint wrapper DSH frames as a synthetic `user/message`. Not a user utterance. */
const COMPACTED_SUMMARY_WRAPPER_RE = /<\/?compacted-summary\b/i;

/**
 * Instincts after provenance enforcement. `count` is how many `scope: "user"` rows were
 * downgraded to `scope: "session"` (the `userScopeDowngrades` counter).
 */
export interface UserScopeProvenanceResult {
  instincts: InstinctRecord[];
  downgradedIds: string[];
  count: number;
}

/**
 * True only for a real user utterance. `sourceKind === "user"` is required, and a
 * `<compacted-summary>` checkpoint wrapper is never a user message even when the carrier
 * event was typed `user/message`.
 */
export function isGenuineUserExcerpt(excerpt: UserExcerpt): boolean {
  if (excerpt.sourceKind !== "user") return false;
  return !COMPACTED_SUMMARY_WRAPPER_RE.test(`${excerpt.fullText}\n${excerpt.preview}`);
}

function cardOwnsAnchorOnToolSurface(card: StepCard, anchorSeq: number): boolean {
  return (
    card.toolCalls.some((call) => call.seq === anchorSeq) ||
    card.toolOutputs.some((output) => output.seq === anchorSeq)
  );
}

/**
 * An instinct keeps `scope: "user"` only by verified prior lineage or by an anchor that
 * resolves to a genuine, non-checkpoint user excerpt. Every other `user` label is a
 * self-declared forge and becomes `session`. Non-user scopes are copied through unchanged.
 * Inputs are never mutated; every returned record is a shallow clone.
 */
function retainsVerifiedUserScope(
  inst: InstinctRecord,
  seqToCard: (seq: number) => StepCard | undefined,
  verifiedPriorUserIds: ReadonlySet<string> | undefined,
): boolean {
  if (verifiedPriorUserIds?.has(inst.id) === true) return true;
  if (inst.anchorSeq === undefined) return false;
  const card = seqToCard(inst.anchorSeq);
  if (card === undefined) return false;
  const genuine = card.userExcerpts.some(isGenuineUserExcerpt);
  if (!genuine) return false;
  if (card.userExcerpts.some((excerpt) => isGenuineUserExcerpt(excerpt) && excerpt.seq === inst.anchorSeq)) {
    return true;
  }
  return (
    inst.anchorSeq === card.seqRange.start &&
    !cardOwnsAnchorOnToolSurface(card, inst.anchorSeq)
  );
}

export function enforceUserScopeProvenance(
  instincts: readonly InstinctRecord[],
  seqToCard: (seq: number) => StepCard | undefined,
  verifiedPriorUserIds?: ReadonlySet<string>,
): UserScopeProvenanceResult {
  const downgradedIds: string[] = [];
  const out: InstinctRecord[] = [];
  for (const inst of instincts) {
    if (inst.scope !== "user") {
      out.push({ ...inst });
      continue;
    }
    if (retainsVerifiedUserScope(inst, seqToCard, verifiedPriorUserIds)) {
      out.push({ ...inst });
      continue;
    }
    downgradedIds.push(inst.id);
    out.push({ ...inst, scope: "session" });
  }
  return { instincts: out, downgradedIds, count: downgradedIds.length };
}
