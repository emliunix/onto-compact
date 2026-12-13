/**
 * P-dsh-02 — seq-alignment equality (design/13 §Verification, "Seq alignment (L0, deterministic)").
 *
 * For the frozen session `ac193334` the cards the adapter derives INSIDE the hook from the hook's
 * message input equal, card for card, the cards the offline replay projects for the same seq
 * range. The hook input is rebuilt exactly as `dsh-compaction-basic/src/region.ts` builds it —
 * through a real detached DSH `Session` seeded from the frozen log and its own
 * `deriveEventMessage` — so the witness exercises DSH's projection, not a stand-in. The frozen
 * log is read by absolute path (gitignored evidence; never copied into the tree).
 *
 * What the frozen log taught (recorded in `docs/modules/dsh-plugin/model.md`): a real DSH
 * surface is positional and the tool-result pruner lands replacement stubs (seq 3834, …) at
 * the positions of the nodes they replaced (seq 184, …) BEFORE the summarizing compaction fires.
 * The hook is handed the stubs, DSH's own `compaction/summary.shadowedSeqs` lists the stubs and
 * none of the originals, and the shadowed set is therefore NOT a numeric seq interval. The live
 * form of the span (`projectSessionSpan({ shadowedSeqs })`) is what the hook projects; the
 * numeric-range offline form is a different (unpruned) view and the test counts the difference
 * instead of hiding it.
 *
 * A mismatch between the two live-form projections is a defect in the adapter, never drift.
 */
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { SessionSeq, adoptSessionEvent } from "@deepseek-ai/dsh-session";
import type { Session } from "@deepseek-ai/dsh-session-store";
import { detachedSession } from "./detached-session.js";
import type { Message } from "@deepseek-ai/dsh-llm";

import { loadDshSessionFile, projectLiveSurface, projectSessionSpan } from "../../src/projection/projector.js";
import type { DshEvent, StepCard } from "../../src/types.js";
import { alignHookInputToSurface } from "../../packages/dsh-plugin/src/align.js";

const FROZEN_LOG =
  "worklog/evidence/ac193334/session.v4.jsonl.zstd";

/** The recorded stock compaction in the frozen log (read back from its own events below). */
const STOCK_COMPACTION = { startEventSeq: 4547, liveUpToSeq: 4546 } as const;

function frozen(): ReturnType<typeof loadDshSessionFile> | undefined {
  if (!existsSync(FROZEN_LOG)) return undefined;
  return loadDshSessionFile(FROZEN_LOG);
}

/** A detached DSH session seeded with the frozen log up to `upToSeq` (the surface the hook sees). */
function seedSession(parsed: ReturnType<typeof loadDshSessionFile>, upToSeq: number): Session {
  const seed = parsed.events
    .filter((event) => event.seq <= upToSeq)
    .map((event) => adoptSessionEvent(event as unknown as Parameters<typeof adoptSessionEvent>[0]));
  return detachedSession(parsed.header.id, seed, {
    createdAt: parsed.header.createdAt,
    ...(parsed.header.cwd ? { cwd: parsed.header.cwd } : {}),
    isSeeded: false,
  });
}

/** Rebuild `region.ts`'s `buildSummarizationInput` through DSH's own projection. */
function hookInputFor(session: Session, shadowedSeqs: readonly number[]): { messages: Message[] } {
  const head = session.eventAt(session.surface.nodes[0]!);
  const system = head === undefined || head.type !== "system/message" ? null : session.deriveEventMessage(head);
  const regionMessages = shadowedSeqs
    .map((seq) => session.deriveEventMessage(session.eventAt(SessionSeq(seq))!))
    .filter((message): message is Message => message !== null);
  return { messages: system === null ? regionMessages : [system, ...regionMessages] };
}

/** The card-for-card comparison the design demands. */
function comparableCard(card: StepCard) {
  return {
    cardId: card.cardId,
    seqRange: { ...card.seqRange },
    seqs: [...card.seqs],
    userExcerptSeqs: card.userExcerpts.map((u) => u.seq),
    userSourceKinds: card.userExcerpts.map((u) => u.sourceKind),
    toolCallIds: card.toolCalls.map((t) => `${t.seq}:${t.callId}:${t.name}`),
    toolOutputSeqs: card.toolOutputs.map((o) => `${o.seq}:${o.callId}:${o.isError}`),
    ptcSeqs: card.ptcDispatches.map((p) => `${p.seq}:${p.subCallId}`),
    hasError: card.hasError,
    rawTokenCount: card.rawTokenCount,
    cardTokenEstimate: card.cardTokenEstimate,
  };
}

function assertCardsEqual(hookSide: readonly StepCard[], offline: readonly StepCard[]): void {
  expect(hookSide.length).toBe(offline.length);
  for (let index = 0; index < offline.length; index += 1) {
    expect(comparableCard(hookSide[index]!), `card ${index}`).toEqual(comparableCard(offline[index]!));
  }
}

describe.skipIf(!existsSync(FROZEN_LOG))("P-dsh-02 seq alignment on the frozen session ac193334", () => {
  const parsed = frozen();
  // vitest still runs a skipIf factory. Return before touching the missing log.
  if (parsed === undefined) return;
  const summaryEvent = parsed.events.find((event) => event.type === "compaction/summary")!;
  const recorded = summaryEvent.data?.["shadowedSeqs"] as number[];
  const recordedRange = summaryEvent.data?.["shadowedRange"] as { start: number; end: number };

  it("the recorded stock compaction is what the log says (782 nodes, non-monotonic, stubs in / originals out)", () => {
    expect(parsed.events.find((event) => event.type === "compaction/start")?.seq).toBe(STOCK_COMPACTION.startEventSeq);
    expect(summaryEvent.seq).toBe(STOCK_COMPACTION.startEventSeq + 1);
    expect(recordedRange).toEqual({ start: 9, end: 3209 });
    expect(recorded.length).toBe(782);
    // The shadowed set is positional, not a numeric interval: 27 replacement stubs carry seqs
    // above the recorded end, and the 27 originals they replaced are absent.
    const above = recorded.filter((seq) => seq > recordedRange.end);
    expect(above).toHaveLength(27);
    const originals = new Set<number>();
    for (const seq of above) {
      const stub = parsed.events.find((event) => event.seq === seq)!;
      expect(stub.type).toBe("tool/result");
      expect(typeof stub.surfaceOp === "object" && stub.surfaceOp.op).toBe("replace");
      for (const src of stub.sourceEventSeqs ?? []) originals.add(src);
    }
    expect(originals.size).toBe(27);
    expect(recorded.filter((seq) => originals.has(seq))).toHaveLength(0);
    // The core's live projector now folds the object-form replacements: the pruned live surface
    // is DSH's surface (1035 nodes, stubs in, originals out).
    const prunedLive = projectLiveSurface(parsed.events, STOCK_COMPACTION.liveUpToSeq, { applyPrunes: true });
    expect(prunedLive.surface).toHaveLength(1035);
    expect(prunedLive.surface.some((n) => n.seq === 3834)).toBe(true);
    expect(prunedLive.surface.some((n) => n.seq === 184)).toBe(false);
  });

  it("hook-side cards for the stock range equal the offline replay's cards, card for card (live form)", () => {
    const session = seedSession(parsed, STOCK_COMPACTION.liveUpToSeq);
    // DSH's own surface, through its own fold.
    expect(session.surface.nodes).toHaveLength(1035);
    expect(session.surface.nodes.slice(0, 5).map(Number)).toEqual([8, 9, 10, 11, 12]);
    // region.ts hands the hook: system head + the derived messages of nodes 1..782 in surface order.
    const shadowedSeqs = session.surface.nodes.slice(1, 1 + recorded.length).map((seq) => Number(seq));
    expect(shadowedSeqs).toEqual(recorded);
    const input = hookInputFor(session, shadowedSeqs);
    expect(input.messages.length).toBe(recorded.length + 1);
    expect(input.messages[0]?.role).toBe("system");
    // The hook really was handed the stub at position 73 (not the original).
    const stubPosition = shadowedSeqs.indexOf(3834);
    expect(stubPosition).toBeGreaterThan(0);
    expect(input.messages[1 + stubPosition]?.role).toBe("tool");

    // The adapter's alignment runs over the session's OWN event log, exactly as the hook does.
    const events = session.snapshotEvents().map((event) => event as unknown as DshEvent);
    const aligned = alignHookInputToSurface(input, events, STOCK_COMPACTION.liveUpToSeq);
    expect(aligned.shadowedSeqs).toEqual(recorded);
    expect(aligned.shadowedRange).toEqual(recordedRange);
    expect(aligned.systemHeadCount).toBe(1);
    // The aligned live surface is DSH's surface.
    expect(aligned.liveSurface.map((node) => node.seq)).toEqual(session.surface.nodes.map(Number));

    const hookSide = projectSessionSpan(
      { header: parsed.header, events },
      {
        startSeq: aligned.shadowedRange.start,
        endSeq: Math.max(...aligned.shadowedSeqs),
        liveUpToSeq: STOCK_COMPACTION.liveUpToSeq,
        shadowedSeqs: aligned.shadowedSeqs,
        applyPrunesToLiveSurface: true,
      },
    );
    const offline = projectSessionSpan(parsed, {
      startSeq: recordedRange.start,
      endSeq: Math.max(...recorded),
      liveUpToSeq: STOCK_COMPACTION.liveUpToSeq,
      shadowedSeqs: recorded,
      applyPrunesToLiveSurface: true,
    });
    expect(hookSide.shadowedSeqs).toEqual(recorded);
    expect(offline.shadowedSeqs).toEqual(recorded);
    expect(hookSide.shadowedRouteTokenCount).toBe(offline.shadowedRouteTokenCount);
    assertCardsEqual(hookSide.cards, offline.cards);
    expect(hookSide.cards.some((card) => card.seqs.includes(3834))).toBe(true);
    expect(hookSide.cards.some((card) => card.seqs.includes(184))).toBe(false);
    console.log(`[seq-alignment] stock compaction range ${recordedRange.start}..${recordedRange.end}: `
      + `${hookSide.cards.length} hook-side cards vs ${offline.cards.length} offline cards over `
      + `${recorded.length} shadowed seqs (27 prune stubs), equal=true`);
  });

  it("the numeric-range offline form is a different view on a pruned log — the difference is counted, not hidden", () => {
    const numeric = projectSessionSpan(parsed, {
      startSeq: recordedRange.start,
      endSeq: recordedRange.end,
      liveUpToSeq: STOCK_COMPACTION.liveUpToSeq,
    });
    const live = projectSessionSpan(parsed, {
      startSeq: recordedRange.start,
      endSeq: Math.max(...recorded),
      liveUpToSeq: STOCK_COMPACTION.liveUpToSeq,
      shadowedSeqs: recorded,
    });
    // Same card ids (same turns/steps), same count; the seqs and the tool-output text differ at
    // exactly the 27 pruned positions.
    expect(numeric.cards.map((c) => c.cardId)).toEqual(live.cards.map((c) => c.cardId));
    expect(numeric.shadowedSeqs).toHaveLength(782);
    expect(live.shadowedSeqs).toHaveLength(782);
    expect(numeric.shadowedSeqs).not.toEqual(live.shadowedSeqs);
    expect(numeric.cards.some((c) => c.seqs.includes(184))).toBe(true);
    expect(live.cards.some((c) => c.seqs.includes(184))).toBe(false);
    console.log(`[seq-alignment] numeric-range view vs live view: ${numeric.cards.length} cards each, `
      + `${numeric.shadowedSeqs.filter((s) => !live.shadowedSeqs.includes(s)).length} seqs differ (the prune stubs)`);
  });

  it("a shorter manual prefix (surface nodes 1..600) also matches card for card", () => {
    const liveUpToSeq = STOCK_COMPACTION.liveUpToSeq;
    const session = seedSession(parsed, liveUpToSeq);
    const shadowedSeqs = session.surface.nodes.slice(1, 601).map((seq) => Number(seq));
    const input = hookInputFor(session, shadowedSeqs);
    const events = session.snapshotEvents().map((event) => event as unknown as DshEvent);
    const aligned = alignHookInputToSurface(input, events, liveUpToSeq);
    expect(aligned.shadowedSeqs).toEqual(shadowedSeqs);
    const hookSide = projectSessionSpan(
      { header: parsed.header, events },
      { startSeq: aligned.shadowedRange.start, endSeq: Math.max(...aligned.shadowedSeqs), liveUpToSeq, shadowedSeqs: aligned.shadowedSeqs },
    );
    const offline = projectSessionSpan(parsed, {
      startSeq: shadowedSeqs[0]!,
      endSeq: Math.max(...shadowedSeqs),
      liveUpToSeq,
      shadowedSeqs,
    });
    assertCardsEqual(hookSide.cards, offline.cards);
    console.log(`[seq-alignment] prefix range ${aligned.shadowedRange.start}..${aligned.shadowedRange.end}: `
      + `${hookSide.cards.length} cards each, ${hookSide.shadowedSeqs.length} seqs, equal=true`);
  });

  it("a post-compaction range (after the stock replacement, with a prior checkpoint) also matches", () => {
    const liveUpToSeq = parsed.events[parsed.events.length - 1]!.seq;
    const session = seedSession(parsed, liveUpToSeq);
    // After the stock compaction node 0 is the replaced system prompt (seq 4552, replacing
    // seq 8). The checkpoint user message (seq 4549) replaces the shadowed span and sits after
    // it. The core's live projector must fold both replacements into DSH's own surface order.
    const nodes = session.surface.nodes;
    expect(Number(nodes[0])).toBe(4552);
    expect(session.eventAt(nodes[0]!)?.type).toBe("system/message");
    expect(nodes.map(Number)).toContain(4549);
    const coreLive = projectLiveSurface(parsed.events, liveUpToSeq, { applyPrunes: true });
    expect(coreLive.surface.map((n) => n.seq)).toEqual(nodes.map(Number));
    const shadowedSeqs = nodes.slice(1).map((seq) => Number(seq));
    const input = hookInputFor(session, shadowedSeqs);
    const events = session.snapshotEvents().map((event) => event as unknown as DshEvent);
    const aligned = alignHookInputToSurface(input, events, liveUpToSeq);
    expect(aligned.systemHeadCount).toBe(1);
    expect(aligned.shadowedSeqs).toEqual(shadowedSeqs);
    const hookSide = projectSessionSpan(
      { header: parsed.header, events },
      { startSeq: aligned.shadowedRange.start, endSeq: Math.max(...aligned.shadowedSeqs), liveUpToSeq, shadowedSeqs: aligned.shadowedSeqs },
    );
    const offline = projectSessionSpan(parsed, {
      startSeq: shadowedSeqs[0]!,
      endSeq: Math.max(...shadowedSeqs),
      liveUpToSeq,
      shadowedSeqs,
    });
    assertCardsEqual(hookSide.cards, offline.cards);
    // The prior checkpoint (seq 4549) must seed priorCheckpointText without leaking into any
    // StepCard's userExcerpts or seqs on either side.
    for (const card of [...hookSide.cards, ...offline.cards]) {
      expect(card.seqs).not.toContain(4549);
      expect(card.userExcerpts.some((u) => u.seq === 4549 || u.fullText.includes("<compacted-summary>"))).toBe(false);
    }
    // The prior checkpoint is visible on both sides through the stock compaction's summary.
    expect(hookSide.priorCheckpointText).toBe(offline.priorCheckpointText);
    expect(hookSide.priorCheckpointText).toContain("Primary Request and Intent");
    console.log(`[seq-alignment] post-compaction range ${aligned.shadowedRange.start}..${aligned.shadowedRange.end}: `
      + `${hookSide.cards.length} cards each, prior checkpoint present, equal=true`);
  });

  it("alignment refuses an input that does not match the surface (a dropped message)", () => {
    const session = seedSession(parsed, STOCK_COMPACTION.liveUpToSeq);
    const nodes = session.surface.nodes;
    const shadowedSeqs = nodes.slice(1, 1 + 50).map((seq) => Number(seq));
    const input = hookInputFor(session, shadowedSeqs);
    input.messages.splice(3, 1); // drop one interior message
    const events = session.snapshotEvents().map((event) => event as unknown as DshEvent);
    expect(() => alignHookInputToSurface(input, events, STOCK_COMPACTION.liveUpToSeq)).toThrow(/beyond the live surface|does not align/);
  });
});
