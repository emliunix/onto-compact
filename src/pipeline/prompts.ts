/**
 * Warm-prefix steering (`T2-Steer`), Pass-0, unified Pass-2, recovery, and Pass-3 prompt builders
 * and card formatters.
 */
import { CONSTRAINT_CUE_RE, extractCardConstraintHints } from "../projection/projector.js";
import { boundHeadTail, boundHeadTailWithRules, trimAtBoundary } from "../projection/tokens.js";
import { collapseOneLine, selectDistinctiveAnchors } from "../memory/index.js";
import { extractGenericCardIdentifiers } from "./parsers.js";
import type {
  BorderlineCard,
  CheckpointManifest,
  CompactionKnobs,
  EpisodeDefinition,
  EpisodeRecord,
  ProjectedSpan,
  StepCard,
  WorkingFactRecord,
} from "../types.js";

export function formatCardsForPass2(
  cards: readonly StepCard[],
  maxTotalTokens = 44_000,
  mode: "episode" | "instinct" = "episode",
  technicalAnchorCardIds?: ReadonlySet<string>,
): string {
  if (cards.length === 0) return "(no cards)";
  const instinctMode = mode === "instinct";
  const perCardBudget = Math.max(
    140,
    Math.min(instinctMode ? 7_500 : 6_000, Math.floor((maxTotalTokens - 600) / cards.length)),
  );
  const chunks: string[] = [];

  const ruleBound = (text: string, budget: number, seq: number): string =>
    instinctMode
      ? boundHeadTailWithRules(text, budget, CONSTRAINT_CUE_RE, seq).text
      : boundHeadTail(text, budget, seq).text;

  for (const card of cards) {
    const isTech = technicalAnchorCardIds?.has(card.cardId) === true;
    const parts: string[] = [
      `### ${card.cardId} (turn=${card.turn}, step=${card.step}, seq=${card.seqRange.start}..${card.seqRange.end}${card.hasError ? ", ERROR" : ""}${isTech ? ", TECH-ANCHOR" : ""})`,
    ];
    for (const u of card.userExcerpts) {
      const b = ruleBound(u.fullText, Math.min(instinctMode ? 1_200 : 800, perCardBudget), u.seq);
      parts.push(`USER[${u.sourceKind} seq=${u.seq}]: ${b}`);
    }
    if (card.assistantText.length > 0) {
      const b = ruleBound(
        card.assistantText,
        Math.min(instinctMode ? 900 : isTech ? 1_000 : 750, perCardBudget),
        card.seqRange.start,
      );
      parts.push(`ASSISTANT: ${b}`);
    }
    // Direct (non-PTC) tool calls carry `write`/`edit` content and command lines whose full
    // arguments hold rules and mechanisms the 240-char preview hides (design/16 P0-2: scale
    // dynamically with perCardBudget rather than clamping at 500 tokens).
    const argCap = Math.min(
      instinctMode ? 900 : Math.max(800, Math.floor(perCardBudget * (isTech ? 0.5 : 0.4))),
      perCardBudget,
    );
    for (const tc of card.toolCalls) {
      if (tc.rawArguments.length <= tc.argsPreview.length + 24) continue;
      const b = ruleBound(tc.rawArguments, argCap, tc.seq);
      parts.push(`CALL[seq=${tc.seq} ${tc.name}]: args=${b}`);
    }
    if (card.ptcDispatches.length > 0) {
      const ptcSlice = card.ptcDispatches.slice(0, 8);
      const perPtcBudget = Math.max(120, Math.floor((perCardBudget * 0.85) / ptcSlice.length));
      for (const p of ptcSlice) {
        const rawArgs = p.rawArguments && p.rawArguments.length > 0 ? p.rawArguments : p.argsPreview;
        const smallOutput = p.fullOutput.trim().length < 240;
        const argBudget = smallOutput
          ? Math.min(instinctMode ? 3_200 : 2_600, Math.floor(perPtcBudget * 0.82))
          : Math.min(instinctMode ? 1_600 : 1_200, Math.floor(perPtcBudget * 0.45));
        const outBudget = Math.max(60, Math.min(instinctMode ? 1_600 : 1_200, perPtcBudget - argBudget));
        const argB = ruleBound(rawArgs, argBudget, p.seq);
        const outB = ruleBound(p.fullOutput, outBudget, p.seq);
        parts.push(
          `PTC[seq=${p.seq} ${p.name}${p.isError ? " ERR" : ""}]: args=${argB} => ${outB}`,
        );
      }
    }
    // design/16 P0-2: dynamic non-error tool-output budget scaled with perCardBudget and
    // boosted for technicalAnchor cards so disassembly/.rodata/source dumps are never starved.
    const maxOutputs = instinctMode || isTech ? 6 : 4;
    const nonErrorOutCap = instinctMode
      ? Math.min(900, perCardBudget)
      : isTech
        ? Math.min(Math.max(1_200, Math.floor(perCardBudget * 0.65)), 2_400, perCardBudget)
        : Math.min(Math.max(450, Math.floor(perCardBudget * 0.45)), perCardBudget);
    for (const o of card.toolOutputs.slice(0, maxOutputs)) {
      // Avoid duplicating large PTC outputs already rendered above unless it's an error or non-PTC call
      if (card.ptcDispatches.length > 0 && !o.isError) continue;
      const outBudget = o.isError
        ? Math.min(Math.max(300, Math.floor(perCardBudget * 0.35)), perCardBudget)
        : nonErrorOutCap;
      const b = ruleBound(o.fullText, outBudget, o.seq);
      parts.push(
        `TOOL_OUT[seq=${o.seq} ${o.toolName ?? "tool"}${o.isError ? " ERR" : ""}]: ${b}`,
      );
    }
    const hints = extractCardConstraintHints(card, instinctMode ? 4 : 2);
    if (hints.length > 0) {
      parts.push(`RULES: ${hints.join(" || ")}`);
    }
    const keyIds = extractGenericCardIdentifiers(card);
    if (keyIds.length > 0) {
      parts.push(`KEY_IDS: ${keyIds.join(", ")}`);
    }

    const block = ruleBound(parts.join("\n"), perCardBudget, card.seqRange.start);
    chunks.push(block);
  }

  return boundHeadTail(chunks.join("\n\n"), maxTotalTokens).text;
}


export const NEXT_STEP_SCHEMA_HINT =
  '"activeNextSteps":[{"episodeId":"<OPEN episode id>","step":"concrete next action and verification target (which file, test, build, commit, or explicitly evidenced gate to verify)"}]';

/**
 * Anti-dogma contract text shared by every instinct-producing prompt (Hot Pass 2, Cold distillation,
 * Pass 3): record the premise a rule depends on and when to re-check it.
 */
export const INSTINCT_PREMISE_RULES = [
  "SELF-SUFFICIENT CORES (required): the `trigger`/`reflex` sentence alone must let the reader act correctly — fold the disambiguating condition INLINE into it (e.g. the workspace/file path, binary/module, build/runtime version, host, or — only when evidenced — channel/handle the rule is scoped to), so the rule reads correctly even when its annotations are trimmed. One instinct = one complete reflex sentence, not a core plus mandatory footnotes.",
  "SCOPE IN THE CORE (required): every instinct's `trigger` (or `reflex`) names its scope surface INSIDE the sentence as a concrete, addressable token of one of these shapes: an absolute or ~/ workspace/file/directory path (/app/src/parser.c, ~/project/Makefile), a /dev/ device node, a .service unit, a concrete host name as the evidence names it (buildbox-2.local — never \"this box\"/\"this server\"/\"the host\"), or — ONLY when explicitly present in the session evidence — a #channel/#task or dm:@user/task:@user handle. \"on this server\", \"in this repo\", or a bare person name: NOT scope. A rule written with no concrete scope token is read as applying to every host, workspace, and task, which is how rules contaminate unrelated work. ONLY record approval gates, multi-agent handles, or linked worktree dependencies when explicitly present in the session evidence — NEVER invent owner/lead approval gates, dm:@ handles, worktrees, or virtualenvs in single-agent sessions. Only when NO addressable scope token exists anywhere in the evidence — a genuinely universal rule learned under no particular path, host, device, or handle — the sentence carries the explicit marker `scope:everywhere` (exactly that literal) so the reader knows the universality is declared, not accidental. Rewrite patterns (wrong -> right): \"When compiling the parser\" -> \"When compiling /app/src/parser.c\"; \"When running tests in the repo\" -> \"When running tests in /app/tests\"; \"When checking integer overflow in C loops\" -> \"When checking integer overflow in C loops — scope:everywhere\". Never leave the scope only in `appliesWhile` — annotations are trimmed before cores, and scope that lives only there disappears first. Never cite a `seq N` inside the trigger/reflex text — the line's header already carries the anchor seq; any in-line citation duplicates it.",
  "ANTI-DOGMA (required): for every rule tied to a path, file/module, build/compiler config, dependency version, host, runtime state, tool setup, or an explicitly evidenced gate, record `appliesWhile` = the premise that must currently hold in ONE short clause (<= 80 chars, e.g. \"uv.lock in /app still pins <dep> <version>\", \"binary built with -O0\") and `recheckWhen` = the concrete change that should trigger re-checking the premise or retiring the rule in ONE short clause (<= 70 chars, e.g. \"lockfile bumped\", \"compiler flag changed or upstream fixed\"). Environment-dependent rules — rules whose correctness depends on MUTABLE external state (a pinned dependency version, a lockfile, a build flag, an upstream config, a live service, a runtime availability) — MUST carry both clauses even when the rule's reflex itself reads as unconditional: the premise pair is the rule's death boundary, and a rule without one gets applied after its premise died (e.g. a lockfile gets bumped, nothing in the checkpoint says the rule expired, and the consumer keeps refusing). Omitting `recheckWhen` for an environment-dependent rule is a defect. Genuinely stateless norms (e.g. code style preferences or general debugging discipline) keep omitting both — do not invent noise clauses for them. Never let either clause restate the trigger — it adds disambiguation or it is dropped.",
  "Never widen a scoped rule into a bare one: keep the path/version/host inside `trigger` or `appliesWhile`; never delete a rule to fix over-triggering.",
  "MECHANISM FIDELITY: `reflex` must keep the exact command / URI / path / version when the evidence gives one. Optionally add `exactRefs` (<= 3 short verbatim substrings copied from the card, e.g. the exact command line or URI) — invented refs are discarded.",
].join("\n");

/**
 * Build the compact warm-prefix `T2-Steer` prompt appended to the live session prefix (design/19).
 * Carries only a tiny manifest header (prior episode IDs/titles + active FACT-NN IDs/subjects)
 * and requests a compact JSON `CompactionKnobs` object (~150-400 output tokens).
 */
export function buildWarmPrefixSteeringPrompt(
  span: Pick<ProjectedSpan, "span" | "shadowedSeqs"> & { cards?: ProjectedSpan["cards"] },
  priorManifest: Pick<CheckpointManifest, "episodes" | "workingFacts">,
  workingFactsEnabled = false,
  extraNotesEnabled = false,
): string {
  const episodeHeader =
    priorManifest.episodes.length > 0
      ? priorManifest.episodes
          .slice(0, 12)
          .map((e) => `- ${e.id} (${e.status}): ${e.title.replace(/\s+/g, " ").slice(0, 90)}`)
          .join("\n")
      : "- (none — first compaction)";
  const factHeader =
    workingFactsEnabled && (priorManifest.workingFacts?.length ?? 0) > 0
      ? (priorManifest.workingFacts ?? [])
          .slice(0, 30)
          .map((f) => `- ${f.id} [${f.kind}/${f.epistemicStatus}] ${f.subject.slice(0, 80)}`)
          .join("\n")
      : "";
  // Live session messages do not display journal `seq` integers; provide a compact tail/key step
  // index (max 24 entries) so the warm session can map load-bearing tool outputs to exact `prioritySeqs`.
  const cards = span.cards ?? [];
  const sampledCards =
    cards.length <= 24
      ? cards
      : [
          ...cards.slice(0, 6),
          ...cards.slice(-18),
        ];
  const stepIndex =
    sampledCards.length > 0
      ? sampledCards
          .map((c) => {
            const tools = (c.toolCalls ?? [])
              .slice(0, 2)
              .map((t) => `${t.name}(${t.argsPreview.replace(/\s+/g, " ").slice(0, 40)})`)
              .join(", ");
            const snippet = (c.assistantText || c.userExcerpts?.[0]?.preview || "")
              .replace(/\s+/g, " ")
              .slice(0, 60);
            const tag = [tools, snippet].filter(Boolean).join(" — ");
            return `- seq ${c.seqRange.start}..${c.seqRange.end}: ${tag.slice(0, 110)}`;
          })
          .join("\n")
      : "";

  return [
    `Compaction is about to condense seq ${span.span.start}..${span.span.end} (${span.shadowedSeqs.length} events).`,
    "You hold the full live session context above. Emit a compact JSON steering object (`CompactionKnobs`, ~150-400 tokens) to guide the downstream compactor — do NOT summarize the conversation yourself.",
    `Stay strictly within the compacted span seq ${span.span.start}..${span.span.end} (do not cite numbers or files introduced only after seq ${span.span.end}). Every field is OPTIONAL: omit any field where you have no strong signal.`,
    "",
    "Prior Episodes:",
    episodeHeader,
    ...(factHeader.length > 0 ? ["", "Prior Active Working Facts:", factHeader] : []),
    ...(stepIndex.length > 0 ? ["", "Span Step Seq Index (use these exact seq numbers for prioritySeqs):", stepIndex] : []),
    "",
    "Allowed JSON fields (omit any field with no signal):",
    '- "openEpisodeIds": ["prior episode IDs still open"]',
    '- "candidateCloseIds": ["prior episode IDs ready for closure verification"]',
    '- "nextMilestone": "concrete next milestone (<= 160 chars)"',
    '- "prioritySeqs": [up to 12 exact seq integers from the compacted span whose verbatim outputs are load-bearing next]',
    '- "activeArtifactPaths": ["up to 12 active workspace file/artifact paths"]',
    ...(workingFactsEnabled
      ? [
          '- "budgetProfile": "fact-heavy" | "balanced" | "rule-heavy"',
          '- "retireFactIds": ["prior FACT-NN IDs superseded or no longer needed"]',
          '- "keepValueFactIds": ["prior FACT-NN IDs whose exact inline values must stay intact"]',
          '- "demoteToPointerIds": ["prior FACT-NN IDs backed by a readable source/text file path that can safely become file pointers (never hex addresses, binary offsets, or decoded constants)"]',
        ]
      : []),
    ...(extraNotesEnabled
      ? ['- "extraNotesFocus": "short hint (<= 160 chars) for open-world overflow notes not covered by episodes/instincts/facts"']
      : []),
    "Respond ONLY with a single compact valid JSON object.",
  ].join("\n");
}


export function formatBorderlineIndex(borderlineCards: readonly BorderlineCard[]): string {
  if (borderlineCards.length === 0) return "(none)";
  return borderlineCards
    .slice(0, 20)
    .map(
      (b) =>
        `- ${b.cardId} (seq ${b.seqRange.start}..${b.seqRange.end}, reason=${b.reason}, p=${b.instinctProb.toFixed(2)}, ep=${b.episodeId ?? "?"}@${(b.episodeConfidence ?? 0).toFixed(2)}): ${b.summary.replace(/\s+/g, " ").slice(0, 140)}`,
    )
    .join("\n");
}



function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Build the bounded Pass-0 prior-episodes JSON payload (`design/25`):
 *   - `status === "open"` prior episodes (capped to `maxOpenDetails`) carry ongoing-work
 *     grounding (`activeSummaryExcerpt`, top `activeAnchors`, and matching `activeNextSteps`)
 *     so Pass 0 reuses existing episode IDs instead of minting duplicates.
 *   - `closed` and `reopened` stubs carry strictly `{ id, title, status, seqRanges }`.
 */
export function buildPass0PriorEpisodesContext(
  episodes: readonly EpisodeRecord[],
  activeNextSteps: readonly string[] = [],
  maxOpenDetails = 8,
): string {
  if (episodes.length === 0) return "[]";
  const allEpisodeIdRes = episodes.map((ep) => ({
    id: ep.id,
    re: new RegExp(`\\b${escapeRegExp(ep.id)}\\b`),
  }));
  let openDetailed = 0;
  const payload = episodes.map((e) => {
    const stub = {
      id: e.id,
      title: e.title,
      status: e.status,
      seqRanges: e.seqRanges,
    };
    if (e.status !== "open" || openDetailed >= maxOpenDetails) {
      return stub;
    }
    openDetailed++;
    const activeSummaryExcerpt =
      e.summary.trim().length > 0
        ? trimAtBoundary(collapseOneLine(e.summary), 220)
        : undefined;
    const activeAnchors = selectDistinctiveAnchors(e.anchors, 6);
    const epRegex = allEpisodeIdRes.find((item) => item.id === e.id)?.re;
    const epNextSteps = activeNextSteps
      .filter((step) => {
        if (epRegex && epRegex.test(step)) return true;
        return !allEpisodeIdRes.some((other) => other.re.test(step));
      })
      .map((step) => trimAtBoundary(collapseOneLine(step), 120))
      .filter((step) => step.length > 0)
      .slice(0, 3);
    return {
      ...stub,
      ...(activeSummaryExcerpt ? { activeSummaryExcerpt } : {}),
      ...(activeAnchors.length > 0 ? { activeAnchors } : {}),
      ...(epNextSteps.length > 0 ? { activeNextSteps: epNextSteps } : {}),
    };
  });
  return JSON.stringify(payload);
}

export function buildPass0Prompt(
  priorEpisodesText: string,
  steeringKnobs?: CompactionKnobs,
): string {
  const steeringHints: string[] = [];
  if (steeringKnobs?.openEpisodeIds && steeringKnobs.openEpisodeIds.length > 0) {
    steeringHints.push(`openEpisodeIds=${JSON.stringify(steeringKnobs.openEpisodeIds)}`);
  }
  if (steeringKnobs?.candidateCloseIds && steeringKnobs.candidateCloseIds.length > 0) {
    steeringHints.push(`candidateCloseIds=${JSON.stringify(steeringKnobs.candidateCloseIds)}`);
  }
  if (steeringKnobs?.nextMilestone) {
    steeringHints.push(`nextMilestone=${JSON.stringify(steeringKnobs.nextMilestone)}`);
  }
  return [
    "Generate a compact JSON compaction ontology for this DSH session span.",
    "Rules:",
    "- Emit concise, distinct task/topic episodes (typically 1 to 6; reuse existing `priorEpisodes` IDs whenever continuing or refining prior work rather than inventing duplicate IDs for the same workstream) covering the ENTIRE span chronologically from the first turn to the last turn without omitting major tasks or investigations.",
    "- Open `priorEpisodes` include `activeSummaryExcerpt`, `activeAnchors`, and `activeNextSteps` describing ongoing work; match continuing work on those files, symbols, or next steps to the existing open episode ID rather than minting a new ID.",
    "- Inspect intra-turn segments (`[seg k/n]`), `topics=[...]`, and `actions:` closely: keep genuinely distinct concurrent workstreams (different sub-projects/bugs, or — when present in the session — separate issue/thread IDs, branches, or subagent tasks) in separate episodes, while consolidating sequential phases of the same task under one existing episode ID.",
    "- NEVER mark an episode `closed` while its work has unresolved errors, failing tests, active background processes, or unverified deliverables; mark `closed` ONLY when the evidence explicitly shows verified completion or an explicit decision to stop/defer.",
    "- NEVER include a `noise` episode (noise filtering is handled separately).",
    '- If a prior closed episode is resumed by new turns, include it in `priorEpisodeUpdates` with `status: "reopened"`.',
    "- Include `instinctGuidance` naming session-specific technical traps, build/runtime/ABI constraints, explicit user directives, and (only when explicitly present in the session) any collaboration or approval constraints. NEVER invent multi-agent handles, worktrees, or owner/lead approval gates in single-agent sessions.",
    `Prior episodes: ${priorEpisodesText}`,
    ...(steeringHints.length > 0
      ? [
          `Warm session steering hints (advisory; still discover any new unmapped workstreams in the outline): ${steeringHints.join("; ")}`,
        ]
      : []),
    'Respond ONLY with JSON: {"episodes":[{"id":"...","title":"...","inclusionCriteria":"...","status":"open|closed|reopened"}],"priorEpisodeUpdates":[{"id":"...","status":"open|closed|reopened","reason":"..."}],"instinctGuidance":"..."}',
  ].join("\n");
}

export interface ColdPass2EpisodePromptInput {
  epDef: EpisodeDefinition;
  priorOpenSummary?: string | undefined;
  priorWorkingFacts?: readonly WorkingFactRecord[] | undefined;
  nextMilestone?: string | undefined;
  activeArtifactPaths?: readonly string[] | undefined;
  extraNotesFocus?: string | undefined;
  otherOpen: readonly string[];
  factIds: readonly string[];
  lengthDirective: string;
  cardsPayload: string;
  extraNotesEnabled: boolean;
  workingFactsEnabled: boolean;
}

const MAX_PRIOR_WORKING_FACTS_IN_PROMPT = 30;
const MAX_PRIOR_FACT_CLAIM_CHARS = 100;

export function buildColdPass2EpisodePrompt(input: ColdPass2EpisodePromptInput): string {
  const {
    epDef,
    priorOpenSummary,
    priorWorkingFacts,
    nextMilestone,
    activeArtifactPaths,
    extraNotesFocus,
    otherOpen,
    factIds,
    lengthDirective,
    cardsPayload,
    extraNotesEnabled,
    workingFactsEnabled,
  } = input;

  const priorWorkingFactsLines =
    workingFactsEnabled && priorWorkingFacts && priorWorkingFacts.length > 0
      ? priorWorkingFacts.slice(0, MAX_PRIOR_WORKING_FACTS_IN_PROMPT).map((f) => {
          const claim = f.claim.replace(/\s+/g, " ").trim();
          const concise =
            claim.length > MAX_PRIOR_FACT_CLAIM_CHARS
              ? `${claim.slice(0, MAX_PRIOR_FACT_CLAIM_CHARS - 1)}…`
              : claim;
          return `- ${f.id} [${f.kind}/${f.epistemicStatus}] ${f.subject}: ${concise}`;
        })
      : [];

  const verifiedFactTarget =
    workingFactsEnabled && extraNotesEnabled
      ? " primarily in workingFacts (and concise episode summary)"
      : `${extraNotesEnabled ? " and extraNotes" : ""}${workingFactsEnabled ? " and workingFacts" : ""}`;

  const workingFactsDirective = workingFactsEnabled
    ? [
        'WORKING FACTS (optional, max 8 — Track 3 declarative facts & experience pointers): record concrete verified specs, numeric/hex constants, formulas, empirical falsifications (`epistemicStatus: "falsified"`), active hypotheses, environment facts (with `verifyHandle`), or durable artifact pointers (`kind: "pointer"` with `location`) so later steps never recompute them. Every numeric/hex literal or path must appear verbatim at `sourceSeq`. Prior active working facts listed above are automatically preserved — do NOT re-emit unchanged prior facts; ONLY emit a workingFact entry if it is NEW or genuinely UPDATES/REPLACES a prior active fact (set `"supersedesId": "FACT-NN"` when replacing one).',
      ]
    : [];

  const extraNotesDirective = extraNotesEnabled
    ? workingFactsEnabled
      ? [
          `EXTRA NOTES (optional, max 4 — open-world overflow sensor): ONLY record load-bearing context that fits NONE of Episodes, Instincts, OR Working Facts (e.g. cross-cutting mental models, subtle task nuances, or uncaptured context). NEVER duplicate constants, formulas, specs, or pointers already in \`workingFacts\`; omit \`extraNotes\` or return [] when Tracks 1-3 already cover everything.${extraNotesFocus ? ` Focus hint: ${extraNotesFocus}` : ""}`,
        ]
      : [
          `EXTRA NOTES (optional, max 4): ONLY record concrete, load-bearing dynamic residual knowledge NOT already captured in the episode summary or in behavioral instincts (decoded \`.rodata\` floats/hex tables, cryptanalysis parity equations and recovered round keys, memory maps, tensor shapes, exact formulas, active hypotheses). Omit \`extraNotes\` or return [] when none. Never repeat rules or narrative recaps.${extraNotesFocus ? ` Focus hint: ${extraNotesFocus}` : ""}`,
        ]
    : [];

  return [
    `Summarize episode "${epDef.id}" (${epDef.title}) from the step cards below.`,
    ...(priorOpenSummary
      ? [
          `PRIOR VERIFIED SUMMARY for "${epDef.id}" (PRESERVE concrete constants, addresses, formulas, layouts, and verified facts unless superseded by newer cards below — update incrementally instead of wiping):\n${boundHeadTail(priorOpenSummary, 900).text}`,
        ]
      : []),
    ...(priorWorkingFactsLines.length > 0
      ? [
          `PRIOR ACTIVE WORKING FACTS (${priorWorkingFactsLines.length} shown — ALREADY PRESERVED AUTOMATICALLY; do NOT re-emit unchanged facts; ONLY emit a workingFact entry if it is NEW or genuinely UPDATES/REPLACES a prior fact with "supersedesId":"FACT-NN"):\n${priorWorkingFactsLines.join("\n")}`,
        ]
      : []),
    ...(nextMilestone ? [`Next milestone (from warm session): ${nextMilestone}`] : []),
    ...(activeArtifactPaths && activeArtifactPaths.length > 0
      ? [`Active workspace artifacts: ${activeArtifactPaths.join(", ")}`]
      : []),
    ...(otherOpen.length > 0
      ? [
          `Other currently OPEN episodes in this session: ${otherOpen.join("; ")}. (Do NOT say to "start" an episode that is already open; record a cross-episode dependency ONLY if this episode actually shares a concrete file, artifact, or build dependency with one of them — never invent worktrees or virtualenvs, and never claim a closed episode is concurrently open.)`,
        ]
      : []),
    "NEVER mark an episode `closed` while its cards show unresolved errors, failing tests, active background processes, or unverified deliverables.",
    "Preserve concrete verified technical facts — decoded numeric constants (e.g. `.rodata` floats, magic numbers, memory addresses), formulas, ABI/syscall numbers, data layouts, compiler/build flags, and exact verified file/function specs — in BOTH `open` and `closed` summaries instead of collapsing technical/reverse-engineering episodes to vague one-line stubs.",
    ...(factIds.length > 0
      ? [
          `[verified-fact] cards (prioritize their concrete constants, ABIs, formulas, and layouts in the summary${verifiedFactTarget}): ${factIds.join(", ")}`,
        ]
      : []),
    ...workingFactsDirective,
    ...extraNotesDirective,
    "Preserve high-value technical anchors in `anchors` as KEYWORD-RETRIEVABLE ADDRESSING the reader can search from — each anchor is the exact string a reader would type into a history keyword search to land inside this episode's work (never a bare seq number, never narrative paraphrase). Prioritize the identifiers that locate the work (exact workspace/file/module paths — prefer the deepest specific path over its shallow parent when both exist — binaries/artifacts, function/symbol names, diagnostic command lines, URLs/file: URIs, and when present in the session: branch/checkout paths and issue/thread IDs) over bulk content; keep commit SHAs at 7-12 chars (never a full 40-char SHA or SHA256 digest — the full value is recoverable in history and does not belong in this budget); do not duplicate a short SHA when a longer prefix is already listed. UUIDs are NOT SHAs: never truncate a dashed UUID (thread, task, memory, or session ids like xxxxxxxx-xxxx-...) — carry it full-width or omit it; the SHA width rule applies to git digests only. Never include one-off per-message noise UUIDs, but a thread/task/session UUID recurring across multiple cards is addressing, not noise — include it full-width.",
    lengthDirective,
    "Emit `crossEpisodeDependencies` and `activeNextSteps` ONLY if this episode is still `open`; each next step names its concrete verification target (and approval target ONLY if an explicit approval gate exists in the session). ONLY record approval gates, multi-agent handles, or linked worktree dependencies when explicitly present in the session evidence — NEVER invent them.",
    `Respond ONLY with compact valid JSON: {"title":"...","status":"open|closed","summary":"...","anchors":["exact file/path/symbol/constant/SHA/artifact/command strings..."],"crossEpisodeDependencies":["..."],${NEXT_STEP_SCHEMA_HINT}${workingFactsEnabled ? `,"workingFacts":[{"subject":"...","kind":"value|pointer","claim":"...","location":"optional path/seq","epistemicStatus":"verified|measured|derived|falsified|hypothesis","verifyHandle":"optional cmd","sourceSeq":42,"producedByEpisode":${JSON.stringify(epDef.id)},"activeForEpisodes":[${JSON.stringify(epDef.id)}],"supersedesId":"optional FACT-NN","reDerivationTier":"high|medium|low"}]` : ""}${extraNotesEnabled ? ',"extraNotes":[{"topic":"...","content":"...","anchorSeq":42}]' : ""}}`,
    "",
    cardsPayload,
  ].join("\n");
}

export function buildColdPass2InstinctPrompt(
  instinctGuidance: string,
  maxPerChunk: number,
  payload: string,
): string {
  return [
    "Distill reusable, cross-cutting session instincts from the flagged step cards below.",
    `Guidance: ${instinctGuidance}`,
    "Cover all 4 instinct categories whenever evidenced in the cards (NEVER invent rules, approval gates, multi-agent handles, worktrees, or virtualenvs not present in the cards):",
    "1. user_correction_or_pushback (explicit user/reviewer directives, specification constraints, pushback, commit/push rules, privacy/read-only data rules with the exact URI/command, or — ONLY when explicitly evidenced in the cards — approval gates or reply preferences)",
    "2. runtime_codemode_trap (compiler/linker/emulator/tool quirks, ABI/syscall/calling-convention pitfalls, tool schema visibility, code-execution quoting, exact-match edit errors, memory/credential hazards)",
    "3. repo_harness_trap (build/test/toolchain mechanics, package-manager/lockfile version downgrades when running `uv`/`pip`/runners vs direct binaries, baseline test/lint noise, library teardown/logging/exception pitfalls, opt-in proxy/env/URI mechanisms, or — when present — worktree/submodule mechanics)",
    "4. collaboration_norm (environment/host/hardware/resource safety boundaries naming the exact host, device, or path, verification discipline, cleanup/isolation hygiene, or — ONLY when multi-agent coordination is present in the session — channel/handoff norms)",
    "COVERAGE: every card below was flagged as rule-bearing. A single card may carry SEVERAL distinct rules — emit one instinct per distinct rule and do not skip a card's later lines because its first line was already used. Prefer the card's `RULES:` lines as the source of truth.",
    "Scope rules (CRITICAL for retention priority): use `scope: \"user\"` ONLY for explicit directives anchored to a genuine `USER[user ...]` message (specification/privacy/read-only rules, commit/push safety rules, and explicitly evidenced approval gates — NEVER label assistant/tool inferences or checkpoint summaries `scope: \"user\"`); use `scope: \"repo/env\"` for build, compiler, ABI, tool, package-manager, library, proxy, or harness traps; use `scope: \"session\"` only for temporary session-local norms. NEVER escalate or tighten a user's explicit numeric acceptance bar (e.g. do not turn an explicit L2/similarity threshold into byte-for-byte equality).",
    "For EACH instinct, keep `trigger` <= 105 chars, `reflex` <= 165 chars, `why` <= 100 chars (1 crisp clause naming the exact mechanism/versions/paths/numbers), and exact numeric `anchorSeq`. The core sentence must stand alone: if the rule only applies to a path/file/host/version/environment, that scope goes INSIDE the trigger or reflex, not only in trailing annotations.",
    INSTINCT_PREMISE_RULES,
    "Skip passive notification banners that contain no durable rule.",
    `Emit up to ${maxPerChunk} crisp, non-overlapping, highest-impact instincts from this batch (fewer only if the batch truly holds fewer distinct rules).`,
    'Respond ONLY with compact valid JSON: {"instincts":[{"id":"INST-01","category":"...","scope":"user|repo/env|session","trigger":"When ...","reflex":"Do / Never ...","why":"Because ...","anchorSeq":1234,"appliesWhile":"...","recheckWhen":"...","exactRefs":["..."]}]}',
    "",
    payload,
  ].join("\n");
}

export function buildColdPass2ConsolidationPrompt(
  compact: ReadonlyArray<{ id: string; trigger: string; reflex: string; anchorSeq: number | null; scope: string }>,
): string {
  return [
    "Partition these operational instincts into groups that state the SAME rule (same trigger situation AND same reflex). Different rules learned from the same card MUST stay in different groups. Singleton groups are allowed. Every id must appear exactly once.",
    JSON.stringify(compact),
    'Respond ONLY with JSON: {"groups":[["INST-C1-02","INST-C2-01"],["INST-C1-01"]]}',
  ].join("\n");
}

export function buildPass2RecoverPrompt(
  coveredList: string,
  payload: string,
  maxRecover: number,
): string {
  return [
    "The ACTIVE instincts below already cover most rules in this session. The flagged cards below carry rules that are NOT yet covered by any active instinct. Distill ONLY the missing rules — never restate a covered one.",
    "Active instincts (already covered — do NOT repeat):",
    boundHeadTail(coveredList, 2_500).text,
    "",
    "Uncovered rule-bearing cards:",
    payload,
    "",
    "Rules: same 4 categories (explicit user/reviewer directives, runtime/build/ABI traps, repo/harness traps incl. exact proxy/URI mechanisms, environment/host/hardware boundaries — and ONLY when evidenced, approval or multi-agent norms; NEVER invent approval gates, worktrees, or virtualenvs). `trigger` <= 105 chars, `reflex` <= 165 chars, `why` <= 120 chars, exact numeric `anchorSeq`.",
    INSTINCT_PREMISE_RULES,
    `Emit up to ${maxRecover} instincts. A recovered rule may replace a lower-value active rule.`,
    'Respond ONLY with compact valid JSON: {"instincts":[{"id":"INST-01","category":"...","scope":"user|repo/env|session","trigger":"When ...","reflex":"Do / Never ...","why":"Because ...","anchorSeq":1234,"appliesWhile":"...","recheckWhen":"...","exactRefs":["..."]}]}',
  ].join("\n");
}

export function buildPass3CalibrationPrompt(
  draftRenderedText: string,
  borderlineCards: readonly BorderlineCard[],
): string {
  return [
    "Review the Pass 2 draft checkpoint and borderline card index below against the live session context.",
    "Emit ONLY a compact bounded ADDITIVE JSON delta (<= 800 tokens). You are FORBIDDEN from deleting or weakening any JEV-pinned hard constraint.",
    "If you emit an emergent instinct without a single seq anchor, omit `anchorSeq` (it will be tagged `provisional: true`).",
    "ONLY record approval gates, multi-agent handles, or worktree dependencies when explicitly present in the session evidence — NEVER invent them.",
    INSTINCT_PREMISE_RULES,
    "",
    "## Pass 2 Draft Checkpoint",
    boundHeadTail(draftRenderedText, 2400).text,
    "",
    "## Borderline Cards",
    formatBorderlineIndex(borderlineCards),
    "",
    `Respond ONLY with JSON: {"emergentInstincts":[{"trigger":"...","reflex":"...","why":"...","scope":"session|repo/env|user","anchorSeq":1234,"appliesWhile":"...","recheckWhen":"..."}],"crossEpisodeDependencies":["..."],${NEXT_STEP_SCHEMA_HINT}}`,
  ].join("\n");
}
