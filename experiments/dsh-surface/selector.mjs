/**
 * Reference newest-tail selector over a DSH current surface.
 *
 * The initial system node and the newest retained compaction checkpoint are
 * pinned outside the tail budget. Later current-surface nodes are grouped into
 * closed chronological operational units. A unit is one complete `(turn, step)`
 * range, including its nested PTC log events, or one standalone surface node.
 * Tool-call/result linkage is never split. The longest contiguous suffix whose
 * DSH-estimated price is within budget is selected. An oversized newest unit
 * fails closed as `OVERSIZED_NEWEST_STEP`.
 */

const STEP_TYPES = new Set(['step/start', 'step/end'])
const PTC_TYPES = new Set(['tool/ptc-dispatch-start', 'tool/ptc-dispatch'])

/**
 * Select a newest operational-unit suffix under a fixed token budget.
 * @param dsh - loaded DSH runtime from `dsh-runtime.mjs`.
 * @param events - contiguous session events, seq 0 onward.
 * @param budget - maximum selected-tail tokens, exclusive of the pinned prefix.
 * @returns measured prefix, tail, balance, and oversized/incomplete outcome.
 */
export function selectNewestTail(dsh, events, budget) {
  if (!Number.isSafeInteger(budget) || budget < 0) {
    throw new Error(`tail budget must be a non-negative safe integer, got ${budget}`)
  }
  const bySeq = new Map(events.map(event => [event.seq, event]))
  const folded = dsh.foldSurface(events)
  const shadow = foldShadow(dsh, events)
  const session = restoreSession(dsh, events)
  const nodes = folded.nodes.map(seq => analyzeNode(dsh, bySeq.get(seq), folded.projectedMessages))
  const system = nodes[0]?.type === 'system/message' ? nodes[0] : undefined
  const pinned = []
  if (system !== undefined) pinned.push(system)
  const checkpoint = newestCheckpoint(dsh, nodes)
  if (checkpoint !== undefined && checkpoint !== system) pinned.push(checkpoint)
  const pinnedSeqs = new Set(pinned.map(node => node.seq))
  const eligible = nodes.filter(node => !pinnedSeqs.has(node.seq))
  const groups = groupOperations(events, eligible, bySeq)
  const incomplete = groups.find(group => group.complete === false)
  const complete = groups.filter(group => group.complete)
  const priced = complete.map(group => ({
    ...group,
    tokens: group.nodes.reduce((total, node) => total + node.tokens, 0),
  }))

  let selected = []
  let selectedTokens = 0
  let outcome = 'SELECTED'
  if (priced.length > 0 && priced.at(-1).tokens > budget) {
    outcome = 'OVERSIZED_NEWEST_STEP'
  } else {
    for (let index = priced.length - 1; index >= 0; index -= 1) {
      const next = priced[index].tokens
      if (selectedTokens + next > budget) break
      selected.unshift(priced[index])
      selectedTokens += next
    }
  }

  const selectedNodes = selected.flatMap(group => group.nodes)
  const balance = validateSelection(dsh, session, selectedNodes)
  return {
    outcome,
    budget,
    prefix: {
      nodes: pinned.map(publicNode),
      tokens: pinned.reduce((total, node) => total + node.tokens, 0),
      systemTokens: system?.tokens ?? 0,
      checkpointTokens: checkpoint?.tokens ?? 0,
      checkpointSeq: checkpoint?.seq ?? null,
    },
    tail: {
      tokens: selectedTokens,
      nodes: selectedNodes.map(publicNode),
      seqs: selectedNodes.map(node => node.seq),
      steps: selected.map(publicGroup),
      withinBudget: selectedTokens <= budget,
    },
    eligible: {
      units: priced.length,
      tokens: priced.reduce((total, group) => total + group.tokens, 0),
    },
    oversizedNewest: outcome === 'OVERSIZED_NEWEST_STEP'
      ? {
        tokens: priced.at(-1).tokens,
        overflow: priced.at(-1).tokens - budget,
        step: publicGroup(priced.at(-1)),
      }
      : null,
    incompleteNewest: incomplete === undefined ? null : {
      reason: incomplete.reason,
      turn: incomplete.turn,
      step: incomplete.step,
      eventSeqs: incomplete.eventSeqs,
    },
    balance,
    shadow,
    surface: {
      nodes: folded.nodes.length,
      replacements: folded.replacements.length,
    },
  }
}

/** Price every current surface node with DSH's own message derivation and estimator. */
function analyzeNode(dsh, event, projectedMessages) {
  const message = dsh.deriveEventMessage(event, projectedMessages)
  const content = message?.content ?? []
  return {
    seq: event.seq,
    type: event.type,
    turn: event.data?.turn,
    step: event.data?.step,
    tokens: message === null ? 0 : dsh.estimateMessage(message),
    toolCalls: content.filter(block => block.type === 'tool-call').length,
    sourceKind: event.type === 'user/message' ? event.data?.source?.kind : undefined,
  }
}

function publicNode(node) {
  return {
    seq: node.seq,
    type: node.type,
    tokens: node.tokens,
    ...(node.turn === undefined ? {} : { turn: node.turn, step: node.step }),
  }
}

function publicGroup(group) {
  return {
    kind: group.kind,
    turn: group.turn ?? null,
    step: group.step ?? null,
    tokens: group.tokens,
    nodeSeqs: group.nodes.map(node => node.seq),
    eventSeqs: group.eventSeqs,
    ptc: group.ptc,
  }
}

/** Newest current user node whose source satisfies DSH's checkpoint predicate. */
function newestCheckpoint(dsh, nodes) {
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index]
    if (node.sourceKind !== undefined && dsh.isCompactCheckpointSource({ kind: node.sourceKind })) return node
  }
  return undefined
}

/**
 * Group eligible surface nodes into closed operational units.
 * Step and PTC records are log-only, so membership is the closed log range
 * rather than surface adjacency alone.
 */
function groupOperations(events, eligible, bySeq) {
  const steps = new Map()
  const ptcBySubCall = new Map()
  for (const event of events) {
    if (STEP_TYPES.has(event.type)) {
      const key = `${event.data.turn}:${event.data.step}`
      const step = steps.get(key) ?? {
        kind: 'step',
        turn: event.data.turn,
        step: event.data.step,
        startSeq: undefined,
        endSeq: undefined,
        eventSeqs: [],
        ptc: [],
      }
      step.eventSeqs.push(event.seq)
      if (event.type === 'step/start') step.startSeq = event.seq
      if (event.type === 'step/end') step.endSeq = event.seq
      steps.set(key, step)
    }
    if (PTC_TYPES.has(event.type)) {
      const id = event.data.subCallId
      const trace = ptcBySubCall.get(id) ?? { subCallId: id, startSeq: undefined, endSeq: undefined }
      if (event.type === 'tool/ptc-dispatch-start') trace.startSeq = event.seq
      if (event.type === 'tool/ptc-dispatch') trace.endSeq = event.seq
      ptcBySubCall.set(id, trace)
    }
  }

  const groups = []
  const open = []
  for (const node of eligible) {
    const key = node.turn === undefined || node.step === undefined ? undefined : `${node.turn}:${node.step}`
    const step = key === undefined ? undefined : steps.get(key)
    if (step === undefined) {
      groups.push({
        kind: 'standalone',
        complete: true,
        nodes: [node],
        eventSeqs: [node.seq],
        ptc: [],
      })
      continue
    }
    let group = open.find(candidate => candidate.key === key)
    if (group === undefined) {
      const ptc = [...ptcBySubCall.values()].filter(trace =>
        trace.startSeq !== undefined && trace.endSeq !== undefined
        && step.startSeq !== undefined && step.endSeq !== undefined
        && trace.startSeq >= step.startSeq && trace.endSeq <= step.endSeq)
      group = {
        key,
        kind: 'step',
        turn: step.turn,
        step: step.step,
        complete: step.startSeq !== undefined && step.endSeq !== undefined && step.startSeq < step.endSeq,
        reason: step.startSeq === undefined
          ? 'MISSING_STEP_START'
          : step.endSeq === undefined ? 'OPEN_STEP' : undefined,
        nodes: [],
        eventSeqs: rangeSeqs(events, step.startSeq, step.endSeq),
        ptc: ptc.map(trace => ({
          subCallId: trace.subCallId,
          startSeq: trace.startSeq,
          endSeq: trace.endSeq,
          paired: true,
        })),
      }
      if (!group.complete) {
        group.eventSeqs = events
          .filter(event => event.data?.turn === step.turn && event.data?.step === step.step)
          .map(event => event.seq)
      } else if (!contiguous(group.eventSeqs)) {
        group.complete = false
        group.reason = 'NONCONTIGUOUS_STEP'
      }
      const ptcEvents = group.eventSeqs.map(seq => bySeq.get(seq)).filter(event => PTC_TYPES.has(event?.type))
      const seen = new Map()
      for (const event of ptcEvents) {
        const trace = seen.get(event.data.subCallId) ?? { subCallId: event.data.subCallId, startSeq: undefined, endSeq: undefined }
        if (event.type === 'tool/ptc-dispatch-start') trace.startSeq = event.seq
        if (event.type === 'tool/ptc-dispatch') trace.endSeq = event.seq
        seen.set(event.data.subCallId, trace)
      }
      const broken = [...seen.values()].filter(trace => trace.startSeq === undefined || trace.endSeq === undefined)
      if (broken.length > 0) {
        group.complete = false
        group.reason = 'OPEN_PTC_BOUNDARY'
        group.ptc = [...seen.values()].map(trace => ({
          ...trace,
          paired: trace.startSeq !== undefined && trace.endSeq !== undefined,
        }))
      }
      open.push(group)
      groups.push(group)
    }
    group.nodes.push(node)
  }
  return groups
}

function rangeSeqs(events, startSeq, endSeq) {
  if (startSeq === undefined || endSeq === undefined) return []
  return events.filter(event => event.seq >= startSeq && event.seq <= endSeq).map(event => event.seq)
}

function contiguous(seqs) {
  return seqs.every((seq, index) => index === 0 || seq === seqs[index - 1] + 1)
}

/** Replay DSH's own before/after balance predicates across the selected cut. */
function validateSelection(dsh, session, selectedNodes) {
  if (selectedNodes.length === 0) {
    return { before: true, after: true, toolCalls: 0, toolResults: 0 }
  }
  const first = selectedNodes[0].seq
  const last = selectedNodes.at(-1).seq
  const toolCalls = selectedNodes.reduce((total, node) => total + (node.toolCalls ?? 0), 0)
  return {
    before: dsh.toolPairingBalancedBefore(session, dsh.SessionSeq(first)),
    after: dsh.toolPairingBalancedAfter(session, dsh.SessionSeq(last)),
    firstSeq: first,
    lastSeq: last,
    toolCalls,
    toolResults: selectedNodes.filter(node => node.type === 'tool/result').length,
  }
}

/** Restore a detached Session so DSH's pairing cache can read `eventAt`. */
function restoreSession(dsh, events) {
  const meta = events.meta ?? {}
  return dsh.Session.fromRestore(
    dsh.SessionId(meta.id ?? '00000000-0000-4000-8000-000000000000'),
    events,
    {
      version: 4,
      id: dsh.SessionId(meta.id ?? '00000000-0000-4000-8000-000000000000'),
      createdAt: meta.createdAt ?? 0,
      isSeeded: false,
      ...(meta.cwd === undefined ? {} : { cwd: meta.cwd }),
      ...(meta.delegationDepth === undefined ? {} : { delegationDepth: meta.delegationDepth }),
    },
    dsh.SessionSeq(0),
    'detached',
  )
}

/** Run DSH's O(1) shadow-price fold without interpreting unmarked history as priced. */
function foldShadow(dsh, events) {
  let claim
  let tokens = 0
  let adjacentClaims = 0
  let unmarkedReplacements = 0
  for (const event of events) {
    const armed = claim
    const folded = dsh.foldSurfaceProjection(claim, event)
    if (event.type === 'compaction/summary' || event.type === 'compaction/prune') adjacentClaims += 1
    if (event.surfaceOp !== undefined && event.surfaceOp !== 'append' && armed === undefined) {
      unmarkedReplacements += 1
    }
    tokens += folded.deltaTokens
    claim = folded.claim
  }
  return { tokens, adjacentClaims, unmarkedReplacements, armedClaim: claim === undefined }
}
