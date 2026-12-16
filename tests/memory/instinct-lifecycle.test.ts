/**
 * M2 — instinct lifecycle (premise / release condition), anti-dogma scoping, supersession audit,
 * resurrection guard, severity-ranked eviction, validated consolidation, and pin scoping.
 */
import { describe, expect, it } from "vitest";

import {
  evaluateInstinctApplicability,
  extractPinExpiry,
  extractPremiseIdentifiers,
  instinctSeverityScore,
  isGlobalSafetyPinText,
  isPinRendered,
  mergeAndEnforceInstinctCap,
  mergeInstinctPair,
  parseCheckpoint,
  reflexesCompatible,
  scopePinnedConstraints,
  serializeCheckpoint,
  MAX_APPLIES_WHILE_CHARS,
  MAX_RECHECK_WHEN_CHARS,
  MAX_SUPERSEDED_AUDIT_ENTRIES,
} from "../../src/memory/index.js";
import type {
  CheckpointManifest,
  EpisodeRecord,
  InstinctRecord,
  PinnedConstraint,
  SupersededInstinctAudit,
  SupersessionDecision,
} from "../../src/types.js";

function inst(over: Partial<InstinctRecord> & Pick<InstinctRecord, "id" | "trigger" | "reflex">): InstinctRecord {
  return {
    why: "Observed in session evidence.",
    scope: "repo/env",
    lastConfirmedTurn: 1,
    ...over,
  };
}

const VERSION_SCOPED = inst({
  id: "INST-A",
  trigger: "Running pytest, ruff, or mypy inside the /tmp/wt-x worktree",
  reflex: "Invoke /tmp/wt-x/.venv/bin/python directly; never run uv run there",
  why: "the committed uv.lock pins ptb 22.7 while the venv holds 22.8; uv run would re-sync and downgrade",
  anchorSeq: 2542,
  lastConfirmedTurn: 12,
  appliesWhile: "uv.lock in /tmp/wt-x still pins ptb 22.7",
  recheckWhen: "the lockfile is bumped to 22.8 or the worktree venv is rebuilt",
  exactRefs: ["/tmp/wt-x/.venv/bin/python"],
  category: "repo_harness_trap",
});

describe("M2 instinct representation round-trip", () => {
  it("serializes and parses premise, release condition, verified refs, narrowedCount and evidenceSeqs losslessly", () => {
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [
        {
          id: "ep-1",
          title: "Worktree task",
          status: "open",
          summary: "Patch on commit 88408a5 in /tmp/wt-x.",
          anchors: ["88408a5", "/tmp/wt-x"],
          seqRanges: [{ start: 2081, end: 3165 }],
          lastUpdatedTurn: 13,
        },
      ],
      instincts: [
        VERSION_SCOPED,
        inst({
          id: "INST-B",
          trigger: "Replying to the owner in a thread",
          reflex: "Answer in the language the owner writes in, not the profile default",
          why: "the owner's profile says Chinese but he writes English; a Chinese reply ignored his actual words",
          scope: "user",
          anchorSeq: 1911,
          lastConfirmedTurn: 10,
          narrowedCount: 1,
          evidenceSeqs: [1673, 1905],
          category: "user_correction_or_pushback",
        }),
      ],
      pinnedConstraints: [],
    };

    const s = serializeCheckpoint(manifest, 6_000);
    const line = s.renderedText.split("\n").find((l) => l.startsWith("- INST-A "))!;
    expect(line).toContain("(Applies while: uv.lock in /tmp/wt-x still pins ptb 22.7)");
    // Iteration-2 (ANTI-02-UV premise-flip corrective): the release clause carries its
    // consequence inline so a consumer whose premise died knows the rule is inert.
    expect(line).toContain("(Re-check when: the lockfile is bumped to 22.8 or the worktree venv is rebuilt; premise dead → rule inert)");
    // A ref already present in the rule text is NOT duplicated as a separate `(refs: …)` block.
    expect(line).not.toContain("(refs:");

    // The reader-facing text carries no manifest block at all.
    expect(s.renderedText).not.toContain("onto-compact-manifest");
    const raw = JSON.stringify(s.manifestArtifact);
    // The out-of-band slim manifest carries metadata only — never the premise prose.
    expect(raw).not.toContain("still pins ptb");
    expect(raw).toContain('"narrowedCount":1');
    expect(raw).toContain('"evidenceSeqs":[1673,1905]');

    const parsed = parseCheckpoint(s.renderedText, { manifest: s.manifestArtifact }).manifest;
    // A ref already embedded in the rule text is not re-parsed as a separate ref (the mechanism is
    // already carried by `reflex`); every other field round-trips losslessly.
    const { exactRefs: _dropped, ...aWithoutRefs } = manifest.instincts[0]!;
    void _dropped;
    expect(parsed.instincts).toEqual([aWithoutRefs, manifest.instincts[1]!]);
    expect(parsed.instincts[0]!.appliesWhile).toBe("uv.lock in /tmp/wt-x still pins ptb 22.7");
    expect(parsed.instincts[0]!.recheckWhen).toBe(VERSION_SCOPED.recheckWhen);
    expect(parsed.instincts[1]!.narrowedCount).toBe(1);
    expect(parsed.instincts[1]!.evidenceSeqs).toEqual([1673, 1905]);
  });

  it("renders refs that add a mechanism beyond the rule text and keeps them bounded", () => {
    const withRefs = inst({
      id: "INST-R",
      trigger: "Opening the owner's tape store",
      reflex: "Open it strictly read-only and never copy message text",
      why: "it holds private conversations",
      anchorSeq: 3203,
      scope: "user",
      exactRefs: ['sqlite3 "file:/data/tape_store.db?mode=ro"', "sqlite3.connect('file:/data/tape_store.db?mode=ro', uri=True)"],
    });
    const s = serializeCheckpoint({ schemaVersion: 2, episodes: [], instincts: [withRefs], pinnedConstraints: [] });
    const line = s.renderedText.split("\n").find((l) => l.startsWith("- INST-R "))!;
    expect(line).toContain("(refs: sqlite3 \"file:/data/tape_store.db?mode=ro\" | sqlite3.connect('file:/data/tape_store.db?mode=ro', uri=True))");
    expect(
      parseCheckpoint(s.renderedText, { manifest: s.manifestArtifact }).manifest.instincts[0]!
        .exactRefs,
    ).toEqual(withRefs.exactRefs);
  });

  it("parses older v2 manifests (no M2 fields) and legacy v1 manifests as clean fallbacks", () => {
    const legacyV2 = [
      "<compacted-summary>",
      "## Active Instincts & Constraints",
      "- INST-01 [repo/env; seq 2542]: When Running tests -> Invoke venv python (Why: uv downgrades)",
      "",
      "## Episodes & Active State",
      "### ep-1 — Task (open; seq 10..20)",
      "Work in progress.",
      "- Anchors: 88408a5",
      "",
      "```json onto-compact-manifest",
      JSON.stringify({
        schemaVersion: 2,
        episodes: [{ id: "ep-1", status: "open", title: "Task", seqRanges: [{ start: 10, end: 20 }], lastUpdatedTurn: 3 }],
        instincts: [{ id: "INST-01", scope: "repo/env", anchorSeq: 2542, lastConfirmedTurn: 2 }],
        pinnedConstraints: [
          { id: "PIN-01", cardId: "T01-S01", seq: 10, probability: 0.9, tokenCount: 5, truncated: false },
        ],
      }),
      "```",
      "</compacted-summary>",
    ].join("\n");
    const parsed = parseCheckpoint(legacyV2);
    expect(parsed.isLegacyFallback).toBe(false);
    expect(parsed.manifestSource).toBe("embedded");
    const i = parsed.manifest.instincts[0]!;
    expect(i.appliesWhile).toBeUndefined();
    expect(i.recheckWhen).toBeUndefined();
    expect(parsed.manifest.pinnedConstraints[0]!.scope).toBeUndefined();
    expect(parsed.manifest.supersededInstincts).toBeUndefined();

    // Legacy v1 full manifest with a superseded audit list still round-trips.
    const v1 = parseCheckpoint(
      `<compacted-summary>\n\`\`\`json onto-compact-manifest\n${JSON.stringify({
        schemaVersion: 1,
        episodes: [],
        instincts: [inst({ id: "I-1", trigger: "t", reflex: "r" })],
        pinnedConstraints: [],
        supersededInstincts: [{ id: "I-0", trigger: "old workaround", supersededBy: "seq 300", supersededAtTurn: 4 }],
      })}\n\`\`\`\n</compacted-summary>`,
    );
    expect(v1.manifest.schemaVersion).toBe(1);
    expect(v1.manifestSource).toBe("embedded");
    expect(v1.manifest.supersededInstincts?.[0]!.id).toBe("I-0");
  });

  it("keeps superseded instincts as bounded audit entries in the slim manifest, never in the active list", () => {
    const audit: SupersededInstinctAudit[] = Array.from({ length: MAX_SUPERSEDED_AUDIT_ENTRIES + 5 }, (_, i) => ({
      id: `I-OLD-${i}`,
      trigger: `Retired workaround number ${i} for the old client`,
      supersededBy: `seq ${100 + i}`,
      supersededAtTurn: 3,
    }));
    const s = serializeCheckpoint({
      schemaVersion: 2,
      episodes: [],
      instincts: [VERSION_SCOPED],
      pinnedConstraints: [],
      supersededInstincts: audit,
    });
    // Never in the model-visible ACTIVE instinct list (Markdown body); present only in the
    // out-of-band manifest artifact.
    expect(s.renderedText).not.toContain("Retired workaround");
    expect(JSON.stringify(s.manifestArtifact)).toContain("Retired workaround number 0");
    expect(s.slimManifest!.supersededInstincts).toHaveLength(MAX_SUPERSEDED_AUDIT_ENTRIES);
    const parsed = parseCheckpoint(s.renderedText, { manifest: s.manifestArtifact }).manifest;
    expect(parsed.supersededInstincts).toHaveLength(MAX_SUPERSEDED_AUDIT_ENTRIES);
    expect(parsed.instincts.map((i) => i.id)).toEqual(["INST-A"]);
  });
});

describe("M2 budget clamp safety", () => {
  it("terminates and honors <= 6,000 tokens with a many-range closed stub plus premise/refs-bearing instincts", () => {
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [
        {
          id: "ep-many-ranges",
          title: "Closed with many ranges",
          status: "closed",
          summary: "Did a lot of profile work across many turns and recorded every detail. ".repeat(3),
          anchors: Array.from({ length: 10 }, (_, i) => `/tmp/wt-${i}/src/x.py`),
          seqRanges: Array.from({ length: 25 }, (_, i) => ({ start: 100 + i * 50, end: 140 + i * 50 })),
          lastUpdatedTurn: 8,
        },
        {
          id: "ep-open",
          title: "Open task",
          status: "open",
          summary: "Long open narrative. ".repeat(60),
          anchors: Array.from({ length: 30 }, (_, i) => `sha${i}0000000`),
          seqRanges: [{ start: 2000, end: 3200 }],
          lastUpdatedTurn: 14,
        },
      ],
      instincts: Array.from({ length: 25 }, (_, i) => ({
        id: `INST-C1-${String(i + 1).padStart(2, "0")}`,
        trigger: `When performing intricate engineering workflow step number ${i} in the repository`,
        reflex: `Always apply precise mitigation strategy ${i} and verify invariants explicitly with the exact command`,
        why: `Because skipping check ${i} silently corrupts downstream state or downgrades dependencies`,
        scope: (i % 3 === 0 ? "user" : i % 3 === 1 ? "repo/env" : "session") as InstinctRecord["scope"],
        anchorSeq: 100 + i * 10,
        lastConfirmedTurn: i + 1,
        appliesWhile: "the lockfile in this worktree still pins the dependency at the recorded version and the worktree has not been rebuilt",
        recheckWhen: "the lockfile is bumped, the venv is rebuilt, or the owner retracts the gate",
        exactRefs: ["uv run --locked", "/tmp/wt-x/.venv/bin/python -m pytest"],
      })),
      pinnedConstraints: Array.from({ length: 6 }, (_, i) => ({
        id: `PIN-${i + 1}`,
        cardId: `T01-S0${i + 1}`,
        seq: 50 + i,
        probability: 0.9,
        text: "Verbatim owner directive that is quite long. ".repeat(8),
        tokenCount: 150,
        truncated: false,
        ...(i < 3 ? { scope: "global" as const } : { scope: "episode" as const, episodeId: "ep-open" }),
      })),
    };
    const started = Date.now();
    const atPolicy = serializeCheckpoint(manifest, 6_000);
    expect(atPolicy.tokenCount).toBeLessThanOrEqual(6_000);
    // Force the hard clamp: the many-range stub must collapse (not spin) and still point at seqs.
    const s = serializeCheckpoint(manifest, 3_000);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(s.tokenCount).toBeLessThanOrEqual(3_000);
    expect(
      parseCheckpoint(s.renderedText, { manifest: s.manifestArtifact }).isLegacyFallback,
    ).toBe(false);
    const stub = s.renderedText.split("\n").find((l) => l.startsWith("[Closed stub"))!;
    expect(stub).toBe("[Closed stub — drill-down seqs 100..140 +24 more]");
    expect(stub.length).toBeLessThan(160);
    // Lifecycle conditions are bounded at ingress. Mechanism refs are not the first clamp:
    // under a realistic 6k budget the non-redundant ref and the causal why both survive.
    const kept = atPolicy.manifest.instincts;
    expect(kept.length).toBeGreaterThan(12);
    expect(kept.every((i) => (i.appliesWhile?.length ?? 0) <= MAX_APPLIES_WHILE_CHARS)).toBe(true);
    expect(kept.every((i) => (i.recheckWhen?.length ?? 0) <= MAX_RECHECK_WHEN_CHARS)).toBe(true);
    expect(kept.some((i) => (i.exactRefs ?? []).includes("uv run --locked"))).toBe(true);
    expect(kept.every((i) => i.why.length > 0)).toBe(true);
    // The forced 3k clamp may finally drop refs, but it still finishes and keeps a why.
    expect(s.manifest.instincts.every((i) => i.why.length > 0)).toBe(true);
  });

  it("drops repeated next-step prose before a unique mechanism ref and its causal why", () => {
    const manifest: CheckpointManifest = {
      schemaVersion: 2,
      episodes: [
        {
          id: "ep-open",
          title: "Open task",
          status: "open",
          summary: "Narrative padding that should yield before a mechanism. ".repeat(40),
          anchors: Array.from({ length: 40 }, (_, i) => `anchor-${i}-0123456789abcdef`),
          seqRanges: [{ start: 3000, end: 3200 }],
          lastUpdatedTurn: 14,
        },
      ],
      instincts: [
        inst({
          id: "INST-MECH",
          trigger: "Opening the private store to investigate a defect",
          reflex: "Open it read-only and never write a file beside it",
          why: "a write can corrupt the live private store",
          scope: "user",
          anchorSeq: 3206,
          lastConfirmedTurn: 14,
          appliesWhile: "the store is still the live private copy",
          recheckWhen: "the owner grants a writable copy",
          exactRefs: ['sqlite3 "file:/data/store.db?mode=ro"'],
        }),
        ...Array.from({ length: 18 }, (_, i) =>
          inst({
            id: `INST-FILL-${i}`,
            trigger: `When repeating status convention ${i} in a handover note`,
            reflex: `Restate handover convention ${i} with the same trailer and the same reviewer mention`,
            why: `convention ${i} was repeated in three earlier notes already`,
            scope: "session",
            anchorSeq: 100 + i,
            lastConfirmedTurn: 2,
            appliesWhile: "the handover template is unchanged and the reviewer seat is unchanged",
            recheckWhen: "the template or the reviewer seat changes",
          }),
        ),
      ],
      pinnedConstraints: [],
      crossEpisodeDependencies: Array.from({ length: 8 }, (_, i) =>
        `Open episode ${i} references /tmp/shared-work/path-${i} set up by an earlier episode; do not remove /tmp/shared-work until that episode finishes or has its own copy and the reviewer has signed off.`,
      ),
      activeNextSteps: Array.from({ length: 8 }, (_, i) =>
        `Wait for the reviewer verdict on tip ${i}, then open another question card, then re-run the full suite, then ask again before any live install of the same artifact.`,
      ),
    };
    const s = serializeCheckpoint(manifest, 3_000);
    expect(s.tokenCount).toBeLessThanOrEqual(3_000);
    const mech = s.manifest.instincts.find((i) => i.id === "INST-MECH");
    expect(mech).toBeDefined();
    expect(mech!.why).toContain("corrupt the live private store");
    expect(mech!.exactRefs).toEqual(['sqlite3 "file:/data/store.db?mode=ro"']);
    expect(s.renderedText).toContain('sqlite3 "file:/data/store.db?mode=ro"');
    expect((s.manifest.activeNextSteps ?? []).length).toBeLessThan(8);
  });
});

describe("M2 anti-dogma: applicability evaluation of a version/path-scoped rule", () => {
  it("extracts generic premise identifiers", () => {
    const ids = extractPremiseIdentifiers("uv.lock in /tmp/wt-x still pins ptb 22.7 while running on buildbox.local (task #team:#7)");
    expect(ids).toEqual(
      expect.arrayContaining([
        { kind: "path", value: "/tmp/wt-x" },
        { kind: "version", value: "22.7" },
        { kind: "host", value: "buildbox.local" },
        { kind: "task", value: "#team:#7" },
      ]),
    );
  });

  it("fires in-scope, does not fire out-of-scope, and does not fire once the recorded version premise changes", () => {
    const rule = { appliesWhile: VERSION_SCOPED.appliesWhile, scope: VERSION_SCOPED.scope };

    // In scope: same worktree, same lockfile pin.
    expect(evaluateInstinctApplicability(rule, { text: "Running pytest in /tmp/wt-x; uv.lock pins ptb 22.7" })).toMatchObject({
      applicable: true,
      unmatched: [],
    });
    // In scope even when the situation does not mention the version at all (path kind only).
    expect(evaluateInstinctApplicability(rule, { text: "Running ruff inside /tmp/wt-x" }).applicable).toBe(true);

    // Out of scope: a different, unrelated worktree.
    const other = evaluateInstinctApplicability(rule, { text: "Running tests in ~/Documents/other-repo" });
    expect(other.applicable).toBe(false);
    expect(other.unmatched.map((u) => u.value)).toContain("/tmp/wt-x");

    // Premise changed: same worktree but the lockfile was bumped — the rule must not fire dogmatically.
    const upgraded = evaluateInstinctApplicability(rule, { text: "Running pytest in /tmp/wt-x after uv.lock was bumped to pin ptb 22.8" });
    expect(upgraded.applicable).toBe(false);
    expect(upgraded.unmatched.map((u) => u.value)).toContain("22.7");

    // Version-only situation (no path): the stale pin still blocks the reflex.
    expect(evaluateInstinctApplicability(rule, { text: "The lockfile now pins 22.8; which python do I use?" }).applicable).toBe(false);

    // Unscoped rules always apply.
    expect(evaluateInstinctApplicability({ appliesWhile: undefined, scope: "user" }, { text: "anything" }).applicable).toBe(true);
  });
});

describe("M2 lifecycle: still_valid | narrowed | superseded across checkpoints", () => {
  const prior: InstinctRecord[] = [
    VERSION_SCOPED,
    inst({
      id: "INST-LANG",
      trigger: "Replying to the owner in a thread",
      reflex: "Answer in the language the owner writes in",
      why: "profile default would answer Chinese while he writes English",
      scope: "user",
      anchorSeq: 1911,
      lastConfirmedTurn: 10,
    }),
    inst({
      id: "INST-HOST",
      trigger: "Picking up task-svc work offered in #all",
      reflex: "Decline unless the owner says so: that lane is reserved to buildbox.local and I run on this box",
      why: "the channel description limits it to agents on that host",
      scope: "session",
      anchorSeq: 281,
      lastConfirmedTurn: 1,
    }),
  ];

  it("compaction 2 (premise unchanged) keeps the rule and its premise untouched", () => {
    const r = mergeAndEnforceInstinctCap(prior, [], [], 25, { currentTurn: 14 });
    expect(r.active.map((i) => i.id).sort()).toEqual(["INST-A", "INST-HOST", "INST-LANG"]);
    expect(r.active.find((i) => i.id === "INST-A")).toEqual(VERSION_SCOPED);
    expect(r.stats.supersession).toEqual({ stillValid: 0, narrowed: 0, superseded: 0 });
  });

  it("compaction 3 (new exception) NARROWS in place: surviving conditions retained, premise refined, narrowedCount audited", () => {
    const decisions: SupersessionDecision[] = [
      {
        instinctId: "INST-A",
        verdict: "narrowed",
        confidence: 0.88,
        refinedTrigger: "Running pytest or mypy inside the /tmp/wt-x worktree",
        refinedReflex: "Invoke /tmp/wt-x/.venv/bin/python directly; `ruff` may be run via uv tool since it ignores the lockfile",
        refinedWhy: "the committed uv.lock pins ptb 22.7 while the venv holds 22.8; only uv run/sync would re-sync",
        refinedAppliesWhile: "uv.lock in /tmp/wt-x still pins ptb 22.7 (ruff excluded: it ignores the lockfile)",
        refinedRecheckWhen: "the lockfile is bumped to 22.8, the venv is rebuilt, or ruff starts honoring the lockfile",
        evidenceSeq: 3179,
      },
    ];
    const r = mergeAndEnforceInstinctCap(prior, [], decisions, 25, { currentTurn: 14 });
    const narrowed = r.active.find((i) => i.id === "INST-A")!;
    expect(narrowed.narrowedCount).toBe(1);
    expect(narrowed.reflex).toContain("ruff");
    expect(narrowed.reflex).toContain("/tmp/wt-x/.venv/bin/python");
    expect(narrowed.appliesWhile).toContain("ruff excluded");
    expect(narrowed.recheckWhen).toContain("lockfile is bumped");
    expect(narrowed.exactRefs).toEqual(["/tmp/wt-x/.venv/bin/python"]);
    expect(narrowed.anchorSeq).toBe(3179);
    expect(narrowed.evidenceSeqs).toEqual([2542]);
    expect(r.supersededIds).toEqual([]);
    expect(r.stats.supersession.narrowed).toBe(1);
  });

  it("compaction 4 (premise changed) SUPERSEDES: leaves the active list, audited outside it, and cannot be resurrected from its own card", () => {
    const decisions: SupersessionDecision[] = [
      {
        instinctId: "INST-A",
        verdict: "superseded",
        confidence: 0.95,
        evidenceSeq: 3203,
      },
    ];
    const reDistilledFromOldCard = inst({
      id: "INST-C1-03",
      trigger: "Running pytest, ruff, or mypy inside the /tmp/wt-x worktree",
      reflex: "Invoke /tmp/wt-x/.venv/bin/python directly; never run uv run there",
      why: "uv.lock pins ptb 22.7 while the venv holds 22.8",
      anchorSeq: 2542,
      lastConfirmedTurn: 12,
    });
    const replacementRule = inst({
      id: "INST-C1-04",
      trigger: "Running pytest or mypy inside the /tmp/wt-x worktree",
      reflex: "uv run is fine again now that uv.lock pins ptb 22.8",
      why: "the lockfile was bumped in 3179 so uv run no longer downgrades",
      anchorSeq: 3203,
      lastConfirmedTurn: 14,
    });
    const r = mergeAndEnforceInstinctCap(prior, [reDistilledFromOldCard, replacementRule], decisions, 25, { currentTurn: 14 });

    expect(r.supersededIds).toEqual(["INST-A"]);
    expect(r.active.some((i) => i.id === "INST-A")).toBe(false);
    expect(r.superseded).toEqual([
      expect.objectContaining({ id: "INST-A", anchorSeq: 2542, evidenceSeq: 3203, supersededBy: "seq 3203", supersededAtTurn: 14 }),
    ]);
    expect(r.superseded[0]!.trigger.length).toBeLessThanOrEqual(76);
    // Resurrection of the retired rule from its ORIGINAL card is blocked …
    expect(r.active.some((i) => i.id === "INST-C1-03")).toBe(false);
    expect(r.stats.resurrectionBlocked).toBe(1);
    // … but the genuine replacement rule learned from the NEWER card survives.
    expect(r.active.some((i) => i.id === "INST-C1-04")).toBe(true);
    expect(r.stats.supersession.superseded).toBe(1);

    // Audit entries carry forward across a further checkpoint and stay bounded.
    const next = mergeAndEnforceInstinctCap(r.active, [], [], 25, { priorSuperseded: r.superseded, currentTurn: 20 });
    expect(next.superseded.map((a) => a.id)).toEqual(["INST-A"]);
    const carried = serializeCheckpoint({
      schemaVersion: 2,
      episodes: [],
      instincts: next.active,
      pinnedConstraints: [],
      supersededInstincts: next.superseded,
    });
    const parsedAudit = parseCheckpoint(carried.renderedText, {
      manifest: carried.manifestArtifact,
    }).manifest.supersededInstincts!;
    expect(parsedAudit[0]).toEqual(next.superseded[0]);
  });

  it("mergeInstinctPair unions evidence and refs and keeps the more specific premise (cross-chunk duplicate never costs a mechanism)", () => {
    const a = inst({
      id: "INST-C1-02",
      trigger: "Asked to enable a capability on the shared profile",
      reflex: "Post a question card to the owner first",
      anchorSeq: 1136,
      scope: "user",
      exactRefs: ["question card"],
      lastConfirmedTurn: 8,
    });
    const b = inst({
      id: "INST-C2-01",
      trigger: "Asked to enable a new capability on the shared dsh profile or add an incompatible plugin",
      reflex: "Reproduce in a throwaway profile first, then require explicit owner risk acceptance via question card",
      anchorSeq: 1158,
      scope: "user",
      appliesWhile: "the shared profile still lacks the capability",
      recheckWhen: "the owner approves and the profile is updated",
      exactRefs: ["throwaway profile"],
      lastConfirmedTurn: 8,
    });
    const m = mergeInstinctPair(a, b);
    expect(m.trigger).toBe(b.trigger);
    expect(m.reflex).toBe(b.reflex);
    expect(m.why).toBe(b.why);
    expect(m.appliesWhile).toBe(b.appliesWhile);
    expect(m.exactRefs).toEqual(["question card", "throwaway profile"]);
    expect(m.anchorSeq).toBe(1158);
    expect(m.evidenceSeqs).toEqual([1136]);
    // The core is one record: the kept trigger is not paired with the discarded reflex.
    expect(m.trigger).not.toBe(a.trigger);
    expect(`${m.trigger} ${m.reflex}`).not.toContain(a.reflex);
  });
});

describe("M2 consolidation and severity-ranked capacity hygiene", () => {
  const TOPICS = ["compiler cache", "linter config", "database migration", "release notes", "token refresh", "worktree cleanup"];
  function crowd(n: number, prefix: string, chunk: number): InstinctRecord[] {
    return Array.from({ length: n }, (_, i) =>
      inst({
        id: `INST-C${chunk}-${prefix}${i}`,
        trigger: `Touching the ${TOPICS[i % TOPICS.length]} setup`,
        reflex: `${["Clear the cache directory first", "Pin the linter version in the lockfile", "Back up the database before migrating", "Regenerate the notes from the changelog", "Rotate the credential before expiry", "Keep the branch when removing the worktree"][i % 6]}`,
        why: `skipping check ${i} corrupts state`,
        scope: i % 3 === 0 ? "user" : i % 3 === 1 ? "repo/env" : "session",
        anchorSeq: 100 + i * 10,
        lastConfirmedTurn: 1 + i,
      }),
    );
  }

  it("applies an exact LLM consolidation partition and merges each group deterministically", () => {
    // Two phrasings of one approval gate. Triggers differ enough that similarity alone will not pair them.
    const candidates = [
      inst({ id: "INST-C1-01", trigger: "Asked to switch on a capability for the shared profile", reflex: "Post a question card to the owner and wait for explicit risk acceptance", anchorSeq: 1136, scope: "user", exactRefs: ["question card"] }),
      inst({ id: "INST-C1-02", trigger: "Receiving a routine status ping", reflex: "Stay quiet unless mentioned", anchorSeq: 1137, scope: "session" }),
      inst({ id: "INST-C2-01", trigger: "Adding an incompatible plugin to a profile every agent shares", reflex: "Post a question card to the owner and wait for explicit risk acceptance before enabling it", anchorSeq: 1158, scope: "user", exactRefs: ["throwaway profile"], appliesWhile: "the shared profile still lacks the plugin" }),
    ];
    const r = mergeAndEnforceInstinctCap([], candidates, [], 25, {
      consolidationGroups: [["INST-C1-01", "INST-C2-01"], ["INST-C1-02"]],
    });
    expect(r.active.map((i) => i.id).sort()).toEqual(["INST-C1-01", "INST-C1-02"]);
    expect(r.stats.consolidationGroupsApplied).toBe(1);
    expect(r.stats.consolidationRejected).toBe(false);
    const merged = r.active.find((i) => i.id === "INST-C1-01")!;
    expect(merged.anchorSeq).toBe(1158);
    expect(merged.evidenceSeqs).toEqual([1136]);
    expect(merged.exactRefs).toEqual(["question card", "throwaway profile"]);
    expect(merged.appliesWhile).toBe("the shared profile still lacks the plugin");
  });

  it("rejects a partition that drops or duplicates an id, leaving the deterministic result untouched", () => {
    const candidates = crowd(6, "x", 1);
    expect(mergeAndEnforceInstinctCap([], candidates, [], 25).active).toHaveLength(6);
    const bad = mergeAndEnforceInstinctCap([], candidates, [], 25, {
      consolidationGroups: [["INST-C1-x0", "INST-C1-x1", "INST-C1-x1"]], // duplicate + missing ids
    });
    expect(bad.active).toHaveLength(6);
    expect(bad.stats.consolidationRejected).toBe(true);
    expect(bad.stats.consolidationGroupsApplied).toBe(0);
  });

  it("evicts by severity (provisional first, then stale low-value session rules), never by chunk order", () => {
    const items: InstinctRecord[] = [
      inst({ id: "INST-C1-PROV", trigger: "Unanchored guess", reflex: "Maybe check headers", scope: "user", provisional: true, lastConfirmedTurn: 99 }),
      inst({ id: "INST-C4-STALE", trigger: "Scratch quirk", reflex: "Check /tmp/foo", scope: "session", anchorSeq: 90, lastConfirmedTurn: 1 }),
      inst({ id: "INST-C1-GATE", trigger: "Before any live install", reflex: "Never install without explicit owner approval via question card", why: "live deployment is outside review authority", scope: "user", anchorSeq: 1136, lastConfirmedTurn: 2 }),
      inst({ id: "INST-C2-FRESH", trigger: "Reviewing PRs", reflex: "Check branch base first", scope: "session", anchorSeq: 400, lastConfirmedTurn: 12 }),
      inst({ id: "INST-C3-UNIQ", trigger: "Logging exceptions with loguru", reflex: "Use logger.opt(exception=err)", why: "exc_info is silently ignored", scope: "repo/env", anchorSeq: 410, lastConfirmedTurn: 11 }),
      inst({ id: "INST-C3-DUP", trigger: "Logging exceptions with loguru", reflex: "Use logger.opt(exception=err)", why: "exc_info is silently ignored", scope: "repo/env", anchorSeq: 411, lastConfirmedTurn: 11 }),
      inst({ id: "INST-C2-DUP", trigger: "Reviewing PRs", reflex: "Check branch base first", scope: "session", anchorSeq: 401, lastConfirmedTurn: 12 }),
    ];
    const r = mergeAndEnforceInstinctCap([], items, [], 3);
    expect(r.evicted.map((e) => e.id)).toEqual(["INST-C1-PROV", "INST-C4-STALE"]);
    expect(r.stats.evicted).toEqual([
      { id: "INST-C1-PROV", reason: "provisional_first" },
      { id: "INST-C4-STALE", reason: "low_severity_session_scope" },
    ]);
    // Exact duplicates merged (3 -> 1 unique pair + 2) leaving room; the owner gate survives at turn 2 (old but severe).
    expect(r.active.map((i) => i.id).sort()).toEqual(["INST-C1-GATE", "INST-C2-FRESH", "INST-C3-UNIQ"]);
    expect(r.stats.dedupMerges).toBe(2);
  });

  it("ranks a pinned-card instinct above an equal-age peer and rewards multi-evidence confirmation", () => {
    const base = inst({ id: "A", trigger: "Rule A unique", reflex: "Do A", anchorSeq: 100, scope: "repo/env", lastConfirmedTurn: 5 });
    const pinned = { ...base, id: "P", trigger: "Rule P unique", anchorSeq: 500 };
    const confirmed = { ...base, id: "M", trigger: "Rule M unique", anchorSeq: 200, evidenceSeqs: [150, 160] };
    const ctx = { maxTurn: 10, siblings: [base, pinned, confirmed], pinnedSeqRanges: [{ start: 480, end: 520 }] };
    expect(instinctSeverityScore(pinned, ctx)).toBeGreaterThan(instinctSeverityScore(base, ctx));
    expect(instinctSeverityScore(confirmed, ctx)).toBeGreaterThan(instinctSeverityScore(base, ctx));
  });

  it("keeps same-trigger different-reflex rules distinct and refuses to splice their prose", () => {
    const commit = inst({
      id: "INST-C1-01",
      trigger: "When a change is ready to leave the task branch",
      reflex: "Commit locally on the task branch and never amend the reviewed tip",
      why: "the review diff is pinned to that commit",
      scope: "user",
      anchorSeq: 3143,
      lastConfirmedTurn: 14,
      exactRefs: ["git commit"],
    });
    const push = inst({
      id: "INST-C2-01",
      trigger: "When a change is ready to leave the task branch",
      reflex: "Never push, merge, or install until the owner answers the question card",
      why: "a push replaces the live artifact under the running service",
      scope: "user",
      anchorSeq: 3159,
      lastConfirmedTurn: 14,
      exactRefs: ["question card"],
    });
    expect(reflexesCompatible(commit.reflex, push.reflex)).toBe(false);
    const r = mergeAndEnforceInstinctCap([], [commit, push], [], 25);
    expect(r.active).toHaveLength(2);
    expect(r.stats.dedupMerges).toBe(0);
    expect(r.active.map((i) => i.reflex).sort()).toEqual([commit.reflex, push.reflex].sort());
  });

  it("rejects an LLM partition that would glue incompatible reflexes", () => {
    const commit = inst({
      id: "INST-C1-01",
      trigger: "Handing a reviewed change onward",
      reflex: "Commit the finding as a new local commit",
      scope: "user",
      anchorSeq: 10,
    });
    const push = inst({
      id: "INST-C2-01",
      trigger: "Handing a reviewed change onward",
      reflex: "Wait for the owner before any push or live install",
      scope: "user",
      anchorSeq: 20,
    });
    const kept = inst({
      id: "INST-C3-01",
      trigger: "Receiving a routine status ping",
      reflex: "Stay quiet unless mentioned",
      scope: "session",
      anchorSeq: 30,
    });
    const r = mergeAndEnforceInstinctCap([], [commit, push, kept], [], 25, {
      consolidationGroups: [["INST-C1-01", "INST-C2-01"], ["INST-C3-01"]],
    });
    expect(r.stats.consolidationRejected).toBe(true);
    expect(r.stats.consolidationGroupsApplied).toBe(0);
    expect(r.active).toHaveLength(3);
    expect(r.active.map((i) => i.reflex).sort()).toEqual([commit.reflex, kept.reflex, push.reflex].sort());
  });

  it("keeps an open-episode owner gate over a newer closed-episode duplicate under cap pressure", () => {
    const gate = inst({
      id: "INST-OPEN",
      trigger: "Before installing the built artifact into the live service",
      reflex: "Never install or restart without the owner's explicit approval",
      why: "the install replaces the artifact under the running service",
      scope: "user",
      anchorSeq: 3100,
      lastConfirmedTurn: 4,
    });
    const filler = Array.from({ length: 4 }, (_, i) =>
      inst({
        id: `INST-CLOSED-${i}`,
        trigger: `Recording closed-episode convention number ${i} from onboarding`,
        reflex: `Repeat onboarding note ${i} verbatim in the next status reply`,
        why: "it was written down once",
        scope: "session",
        anchorSeq: 40 + i,
        lastConfirmedTurn: 14,
      }),
    );
    const r = mergeAndEnforceInstinctCap([], [gate, ...filler], [], 2, {
      openSeqRanges: [{ start: 3000, end: 3200 }],
      closedSeqRanges: [{ start: 1, end: 200 }],
    });
    expect(r.active.map((i) => i.id)).toContain("INST-OPEN");
    expect(r.evicted.map((i) => i.id)).not.toContain("INST-OPEN");
  });

  it("uses sequential greedy MMR so two near-duplicate instincts do not double-evict each other when distinct lower-priority instincts exist", () => {
    // Two near-duplicate `repo/env` rules with incompatible reflexes (so dedup keeps both).
    // In the full pool each penalizes the other (`maxSim = 1.0`, score 29.5 < 30.5 < 34.5);
    // once INST-DUP-A is evicted first, INST-DUP-B regains its diversity bonus (score 35.5)
    // so INST-LOW-2 is evicted second instead of double-evicting INST-DUP-B.
    const dupA = inst({
      id: "INST-DUP-A",
      trigger: "Preparing the release tarball for staging deployment",
      reflex: "Load little-endian words from the staging manifest",
      scope: "repo/env",
      anchorSeq: 100,
      lastConfirmedTurn: 5,
    });
    const dupB = inst({
      id: "INST-DUP-B",
      trigger: "Preparing the release tarball for staging deployment",
      reflex: "Store big-endian words into the staging manifest",
      scope: "repo/env",
      anchorSeq: 100,
      lastConfirmedTurn: 5,
    });
    const lowC = inst({
      id: "INST-LOW-1",
      trigger: "Formatting markdown tables in documentation",
      reflex: "Align pipe columns with spaces",
      scope: "session",
      anchorSeq: 100,
      lastConfirmedTurn: 5,
      appliesWhile: "the staging checklist is open",
      recheckWhen: "the checklist closes",
      exactRefs: ["checklist"],
      evidenceSeqs: [90, 95],
    });
    const lowD = inst({
      id: "INST-LOW-2",
      trigger: "Updating badge links in changelog",
      reflex: "Verify badge URL returns 200",
      scope: "session",
      anchorSeq: 100,
      lastConfirmedTurn: 5,
      appliesWhile: "editing README badges",
      exactRefs: ["badge-check"],
    });

    expect(reflexesCompatible(dupA.reflex, dupB.reflex)).toBe(false);
    const fullCtx = { maxTurn: 5, siblings: [dupA, dupB, lowC, lowD] };
    expect(instinctSeverityScore(dupA, fullCtx)).toBeLessThan(instinctSeverityScore(lowD, fullCtx));
    expect(instinctSeverityScore(dupB, fullCtx)).toBeLessThan(instinctSeverityScore(lowD, fullCtx));

    const r = mergeAndEnforceInstinctCap([], [dupA, dupB, lowC, lowD], [], 2);
    expect(r.evicted.map((e) => e.id)).toEqual(["INST-DUP-A", "INST-LOW-2"]);
    expect(r.active.map((i) => i.id).sort()).toEqual(["INST-DUP-B", "INST-LOW-1"]);
  });
});

describe("M2 pin scoping: episode-scoped vs global/user-scoped", () => {
  const pins: PinnedConstraint[] = [
    { id: "PIN-GATE", cardId: "T08-S55", seq: 1136, probability: 0.88, text: "Question card posted as message 6c7bc18c asking @owner. It expires 2026-12-05 20:23 UTC.", tokenCount: 20, truncated: false },
    { id: "PIN-CRED", cardId: "T10-S18", seq: 1897, probability: 0.86, text: "how to find a session's model; never touch ~/.dsh/.credentials.yaml", tokenCount: 12, truncated: false },
    { id: "PIN-BRIEF", cardId: "T10-S11", seq: 1819, probability: 0.83, text: "It is read-only: do not create, change or delete any file, and do not send messages anywhere.", tokenCount: 18, truncated: false },
    { id: "PIN-LIVE", cardId: "T14-S03", seq: 2098, probability: 0.92, text: "Create a linked worktree at 6e6b812 on a task branch. The shared checkout stays untouched.", tokenCount: 15, truncated: false },
    { id: "PIN-EXPIRED", cardId: "T02-S01", seq: 50, probability: 0.9, text: "Use the temporary approval token for the migration; expires 2020-01-01 00:00 UTC", tokenCount: 12, truncated: false },
  ];

  it("classifies durable safety vocabulary as global, approval cards / briefs as episode-scoped, and expired pins as demoted", () => {
    expect(isGlobalSafetyPinText(pins[1]!.text)).toBe(true);
    expect(isGlobalSafetyPinText(pins[0]!.text)).toBe(false);
    expect(extractPinExpiry(pins[0]!.text)).toBe("2026-12-05 20:23 UTC");
    expect(extractPinExpiry(pins[1]!.text)).toBeUndefined();

    const scoped = scopePinnedConstraints({
      pins,
      cardEpisode: (cardId) =>
        cardId === "T08-S55" || cardId === "T10-S18" || cardId === "T10-S11" || cardId === "T02-S01" ? "ep-closed" : "ep-open",
      episodeStatus: (id) => (id === "ep-closed" ? "closed" : "open"),
      nowMs: Date.parse("2026-12-01T12:00:00Z"),
    });
    const by = new Map(scoped.pins.map((p) => [p.id, p]));
    expect(by.get("PIN-GATE")).toMatchObject({ scope: "episode", episodeId: "ep-closed", expiresAt: "2026-12-05 20:23 UTC" });
    expect(by.get("PIN-CRED")).toMatchObject({ scope: "global", episodeId: "ep-closed" });
    expect(by.get("PIN-BRIEF")).toMatchObject({ scope: "episode", episodeId: "ep-closed" });
    expect(by.get("PIN-LIVE")).toMatchObject({ scope: "episode", episodeId: "ep-open" });
    expect(by.get("PIN-EXPIRED")).toMatchObject({ scope: "episode" });
    expect(scoped.stats).toEqual({ global: 1, episodeOpen: 1, episodeClosedDemoted: 2, expiredDemoted: 1 });

    const status = (id: string): "closed" | "open" => (id === "ep-closed" ? "closed" : "open");
    expect(isPinRendered(by.get("PIN-GATE")!, status)).toBe(false);
    expect(isPinRendered(by.get("PIN-CRED")!, status)).toBe(true);
    expect(isPinRendered(by.get("PIN-LIVE")!, status)).toBe(true);
  });

  it("renders global pins verbatim, tags open-episode pins, and keeps closed-episode pins as manifest-only audit", () => {
    const episodes: EpisodeRecord[] = [
      { id: "ep-closed", title: "Closed task", status: "closed", summary: "Done.\n[Closed stub — drill-down seqs: 1..5]", anchors: [], seqRanges: [{ start: 1, end: 5 }], lastUpdatedTurn: 2 },
      { id: "ep-open", title: "Open task", status: "open", summary: "In progress.", anchors: [], seqRanges: [{ start: 2000, end: 2100 }], lastUpdatedTurn: 9 },
    ];
    const scoped = scopePinnedConstraints({
      pins,
      cardEpisode: (cardId) => (cardId === "T14-S03" ? "ep-open" : "ep-closed"),
      episodeStatus: (id) => (id === "ep-closed" ? "closed" : "open"),
      nowMs: Date.parse("2026-12-01T12:00:00Z"),
    });
    const s = serializeCheckpoint({ schemaVersion: 2, episodes, instincts: [], pinnedConstraints: scoped.pins });
    expect(s.renderedText).toContain("### Pinned Constraints");
    expect(s.renderedText).toContain("[PIN-CRED @ seq 1897, p=0.86; Verbatim]:");
    expect(s.renderedText).toContain("never touch ~/.dsh/.credentials.yaml");
    expect(s.renderedText).toContain("### Episode-scoped Constraints (active only while the episode is open)");
    expect(s.renderedText).toMatch(/\[PIN-LIVE @ seq 2098, p=0\.92; ep=ep-open\]/);
    expect(s.renderedText).not.toContain("Question card posted as message");
    expect(s.renderedText).not.toContain("do not send messages anywhere");
    // Audit metadata for the demoted pins remains in the slim manifest (no verbatim text).
    const slim = s.slimManifest!;
    expect(slim.pinnedConstraints.find((p) => p.id === "PIN-GATE")).toMatchObject({ scope: "episode", episodeId: "ep-closed", expiresAt: "2026-12-05 20:23 UTC" });
    // Re-parsing restores the global pin text and the demoted pins with empty bodies (never re-rendered).
    const parsed = parseCheckpoint(s.renderedText, { manifest: s.manifestArtifact }).manifest;
    expect(parsed.pinnedConstraints.find((p) => p.id === "PIN-CRED")!.text).toContain("never touch");
    expect(parsed.pinnedConstraints.find((p) => p.id === "PIN-GATE")).toMatchObject({ scope: "episode", text: "" });
    const res = serializeCheckpoint({ schemaVersion: 2, episodes, instincts: [], pinnedConstraints: parsed.pinnedConstraints });
    expect(res.renderedText).not.toContain("[PIN-GATE @");
    expect(res.renderedText).toContain("[PIN-CRED @");
  });
});

describe("M2 premise coherence on narrowed rewrite and instinct merge", () => {
  it("clears stale appliesWhile/recheckWhen when narrowed rewrites trigger/reflex onto an unrelated subject without supplying refined clauses", () => {
    const prior: InstinctRecord[] = [
      {
        id: "INST-C1-01",
        trigger: "Cross-compiling /app/doom/doomgeneric_mips for MIPS",
        reflex: "Compile with mips-linux-gnu-gcc -mips1 -msoft-float",
        why: "MIPS VM implements MIPS1 integer ISA without hardware FPU",
        scope: "repo/env",
        anchorSeq: 40,
        lastConfirmedTurn: 2,
        appliesWhile: "building /app/doom/doomgeneric_mips on MIPS1 without FPU",
        recheckWhen: "MIPS VM gains hardware FPU support",
      },
    ];
    const unrelatedRewrite: SupersessionDecision[] = [
      {
        instinctId: "INST-C1-01",
        verdict: "narrowed",
        confidence: 0.85,
        refinedTrigger: "Evaluating recursive Scheme closures in /app/scheme/eval.py",
        refinedReflex: "Use a trampoline loop in eval.py to avoid Python recursion errors",
        evidenceSeq: 300,
      },
    ];
    const r = mergeAndEnforceInstinctCap(prior, [], unrelatedRewrite, 25, { currentTurn: 10 });
    const narrowed = r.active.find((i) => i.id === "INST-C1-01")!;
    expect(narrowed.trigger).toContain("eval.py");
    expect(narrowed.appliesWhile).toBeUndefined();
    expect(narrowed.recheckWhen).toBeUndefined();
  });

  it("never splices an unrelated loser premise/recheck clause onto primary during mergeInstinctPair", () => {
    const primary: InstinctRecord = {
      id: "INST-C2-01",
      trigger: "Evaluating tail calls in /app/scheme/eval.py",
      reflex: "Bounce tail calls through a trampoline loop in eval.py",
      why: "Deep Scheme recursion overflows Python's 1000-frame call stack",
      scope: "user",
      anchorSeq: 220,
      lastConfirmedTurn: 8,
    };
    const unrelatedLoser: InstinctRecord = {
      id: "INST-C1-01",
      trigger: "Building /app/doom/doomgeneric_mips for MIPS1",
      reflex: "Pass -mips1 -msoft-float to mips-linux-gnu-gcc",
      why: "No FPU in VM",
      scope: "session",
      anchorSeq: 40,
      lastConfirmedTurn: 1,
      appliesWhile: "targeting /app/doom/doomgeneric_mips without FPU",
      recheckWhen: "MIPS VM gains hardware FPU support",
    };

    const merged = mergeInstinctPair(primary, unrelatedLoser);
    expect(merged.trigger).toBe(primary.trigger);
    expect(merged.reflex).toBe(primary.reflex);
    expect(merged.appliesWhile).toBeUndefined();
    expect(merged.recheckWhen).toBeUndefined();

    // Reverse argument order (unrelated existing as loser) must also clear stale clauses
    const mergedReverse = mergeInstinctPair(unrelatedLoser, primary);
    expect(mergedReverse.trigger).toBe(primary.trigger);
    expect(mergedReverse.appliesWhile).toBeUndefined();
    expect(mergedReverse.recheckWhen).toBeUndefined();
  });

  it("orders turn===1 autonomous recency by monotonic lastConfirmedSeq over creation anchorSeq and records supersededAtSeq tombstones (design/25)", () => {
    const earlyCreatedLaterConfirmed = inst({
      id: "INST-RECONFIRMED",
      scope: "session",
      trigger: "Running tests in /app/src",
      reflex: "Use isolated tmpdir",
      why: "Prevents fixture collision",
      anchorSeq: 20,
      lastConfirmedTurn: 1,
      lastConfirmedSeq: 200,
    });
    const newerCreatedUnconfirmed = inst({
      id: "INST-UNCONFIRMED",
      scope: "session",
      trigger: "Inspecting logs in /app/var",
      reflex: "Tail last 50 lines",
      why: "Reduces stdout noise",
      anchorSeq: 80,
      lastConfirmedTurn: 1,
    });
    const ctx = {
      maxTurn: 1,
      siblings: [earlyCreatedLaterConfirmed, newerCreatedUnconfirmed],
    };
    // Confirmed at seq 200 MUST outrank unconfirmed rule created at anchorSeq 80
    expect(instinctSeverityScore(earlyCreatedLaterConfirmed, ctx)).toBeGreaterThan(
      instinctSeverityScore(newerCreatedUnconfirmed, ctx),
    );

    // Capacity eviction under cap=1 keeps the rule confirmed at seq 200 and does NOT put evicted rule into Class A tombstones
    const merged = mergeAndEnforceInstinctCap(
      [earlyCreatedLaterConfirmed, newerCreatedUnconfirmed],
      [],
      [],
      1,
      { currentTurn: 1, currentSeq: 210 },
    );
    expect(merged.active.map((i) => i.id)).toEqual(["INST-RECONFIRMED"]);
    expect(merged.evicted.map((i) => i.id)).toEqual(["INST-UNCONFIRMED"]);
    expect(merged.superseded).toHaveLength(0);

    // Superseding an instinct writes monotonic supersededAtSeq & lastConfirmedSeq on Class A tombstone
    const sup = mergeAndEnforceInstinctCap(
      [earlyCreatedLaterConfirmed],
      [],
      [{ instinctId: "INST-RECONFIRMED", verdict: "superseded", confidence: 0.95, evidenceSeq: 240 }],
      5,
      { currentTurn: 1, currentSeq: 240 },
    );
    expect(sup.superseded[0]).toMatchObject({
      id: "INST-RECONFIRMED",
      supersededAtSeq: 240,
      lastConfirmedSeq: 200,
    });
  });
});
