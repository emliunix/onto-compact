/**
 * Dump the 357 projected step cards of `ac193334` (seq 9..3209) to JSONL for human labeling.
 * Uses ONLY the frozen snapshot projector so labels are anchored to the exact card boundaries
 * the L1 run evaluates.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { loadDshSessionFile, projectSessionSpan, serializeStepCardForJev } from "../../snapshot/src/projector.js";

function clip(s: string, n: number): string {
  const t = s.replace(/\r\n/g, "\n");
  return t.length <= n ? t : `${t.slice(0, n)}\n…[+${t.length - n} chars]`;
}

export interface DumpedCard {
  cardId: string;
  turn: number;
  step: number;
  seqs: number[];
  seqRange: { start: number; end: number };
  hasError: boolean;
  cardTokenEstimate: number;
  user: Array<{ seq: number; kind: string; text: string }>;
  assistant: string;
  tools: Array<{ seq: number; name: string; args: string }>;
  ptc: Array<{ seq: number; name: string; args: string; out: string; isError: boolean }>;
  outs: Array<{ seq: number; tool: string; isError: boolean; text: string }>;
  jev: string;
}

export function dumpCards(sessionPath: string, startSeq: number, endSeq: number): DumpedCard[] {
  const session = loadDshSessionFile(sessionPath);
  const span = projectSessionSpan(session, { startSeq, endSeq, liveUpToSeq: endSeq });
  return span.cards.map((c) => ({
    cardId: c.cardId,
    turn: c.turn,
    step: c.step,
    seqs: c.seqs,
    seqRange: c.seqRange,
    hasError: c.hasError,
    cardTokenEstimate: c.cardTokenEstimate,
    user: c.userExcerpts.map((u) => ({ seq: u.seq, kind: u.sourceKind, text: clip(u.fullText, 1800) })),
    assistant: clip(c.assistantText, 1400),
    tools: c.toolCalls.map((t) => ({ seq: t.seq, name: t.name, args: clip(t.rawArguments, 900) })),
    ptc: c.ptcDispatches.map((p) => ({
      seq: p.seq,
      name: p.name,
      args: clip(p.rawArguments ?? p.argsPreview, 900),
      out: clip(p.fullOutput, 700),
      isError: p.isError,
    })),
    outs: c.toolOutputs.map((o) => ({ seq: o.seq, tool: o.toolName ?? "tool", isError: o.isError, text: clip(o.fullText, 500) })),
    jev: serializeStepCardForJev(c),
  }));
}

export function main(): void {
  const [, , sessionPath, outPath, startSeqArg, endSeqArg] = process.argv;
  if (!sessionPath || !outPath) {
    console.error("usage: dump-cards <session.v4.jsonl.zstd> <out.jsonl> [startSeq] [endSeq]");
    process.exit(2);
  }
  const startSeq = Number(startSeqArg ?? 9);
  const endSeq = Number(endSeqArg ?? 3209);
  const cards = dumpCards(sessionPath, startSeq, endSeq);
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, cards.map((c) => JSON.stringify(c)).join("\n") + "\n", "utf8");
  console.log(`dumped ${cards.length} cards -> ${outPath}`);
}

if (process.argv[1] && import.meta.url === `file://${path.resolve(process.argv[1])}`) {
  main();
}
