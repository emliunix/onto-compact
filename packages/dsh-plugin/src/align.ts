/**
 * Seq alignment: map the summarize() hook's message input onto the live session surface.
 *
 * DSH hands the hook `messages` (derived system head first when surface node 0 is a
 * `system/message`, then one derived message per shadowed surface node in surface order) and no
 * seqs. The session log does hold them. `projectLiveSurface` — the core's one projector — folds
 * the log into surface nodes with real seqs; aligning the two sequences by position recovers the
 * shadowed range's seqs. No second, message-based projector is written here (design/13 §2.1).
 */
import type { Message } from "@deepseek-ai/dsh-llm";
import { projectLiveSurface } from "onto-compact";
import type { DshEvent, SurfaceNode } from "onto-compact";

export interface HookMessageInput {
  /** The derived system head, when present, followed by the shadowed region in surface order. */
  readonly messages: readonly Message[];
}

export interface AlignedRegion {
  /** The shadowed surface-node seqs in surface order — real session seqs. */
  readonly shadowedSeqs: number[];
  /** First and last shadowed seq (a surface-position span; `start` may exceed `end` numerically after a prior replacement landed a higher-seq node at an older position). */
  readonly shadowedRange: { start: number; end: number };
  /** The live surface the alignment ran against. */
  readonly liveSurface: readonly SurfaceNode[];
  /** The log prefix length the live surface was projected over (`session.seq` at hook time). */
  readonly liveUpToSeq: number;
  /** How many leading hook messages were the derived system head (0 or 1). */
  readonly systemHeadCount: number;
}

/**
 * Project the live surface from the session's own event log and align the hook's messages to it
 * by position. The hook input's leading `system`-role message corresponds to surface node 0 when
 * that node is a `system/message`; every remaining hook message corresponds to the next surface
 * node whose derived message is non-null. The shadowed region is `[firstAligned, lastAligned]`
 * on the surface, excluding the system head.
 */
export function alignHookInputToSurface(
  input: HookMessageInput,
  events: readonly DshEvent[],
  liveUpToSeq: number,
): AlignedRegion {
  // DSH's surface includes tool-result prune stubs (`applyPrunes`). The hook is handed that
  // surface, so alignment must fold the same replacements or the seqs drift off the stubs.
  const live = projectLiveSurface(events, liveUpToSeq, { applyPrunes: true });
  const surface = live.surface;
  const messages = input.messages;
  if (messages.length === 0) {
    throw new Error("onto-compact-dsh: summarize() received no messages to align");
  }

  // Position 0: the derived system head, when surface node 0 is a system/message and the hook's
  // first message is system-role. A surface whose head is not a system message contributes no
  // leading system message to the hook (region.ts `buildSummarizationInput`).
  let systemHeadCount = 0;
  if (surface[0]?.type === "system/message" && messages[0]?.role === "system") {
    systemHeadCount = 1;
  }

  const shadowedSeqs: number[] = [];
  let messageIndex = systemHeadCount;
  for (let nodeIndex = systemHeadCount; nodeIndex < surface.length && messageIndex < messages.length; ) {
    const node = surface[nodeIndex]!;
    // A surface node whose derived message is null projects to no message and so occupies no
    // hook position. `projectLiveSurface` only emits nodes that produced a message, so every
    // node here does correspond to one hook message; the guard stays for an empty-content node.
    const message = messages[messageIndex]!;
    if (!rolesCompatible(node, message)) {
      throw new Error(
        `onto-compact-dsh: hook input does not align with the live surface at node ${nodeIndex} `
        + `(seq ${node.seq}, surface ${node.type} vs hook ${message.role})`,
      );
    }
    shadowedSeqs.push(node.seq);
    nodeIndex += 1;
    messageIndex += 1;
  }
  if (messageIndex !== messages.length) {
    throw new Error(
      `onto-compact-dsh: hook input carries ${messages.length - messageIndex} message(s) beyond the live surface `
      + `(${surface.length} nodes, up to seq ${liveUpToSeq})`,
    );
  }
  if (shadowedSeqs.length === 0) {
    throw new Error("onto-compact-dsh: hook input aligns to no shadowed surface node");
  }

  return {
    shadowedSeqs,
    shadowedRange: { start: shadowedSeqs[0]!, end: shadowedSeqs[shadowedSeqs.length - 1]! },
    liveSurface: surface,
    liveUpToSeq,
    systemHeadCount,
  };
}

/** Whether a surface node's event type can produce a hook message of this role. */
function rolesCompatible(node: SurfaceNode, message: Message): boolean {
  switch (node.type) {
    case "system/message":
      return message.role === "system";
    case "developer/message":
      return message.role === "developer";
    case "user/message":
      return message.role === "user";
    case "assistant/message":
      return message.role === "assistant";
    case "tool/result":
      return message.role === "tool";
    default:
      return false;
  }
}
