/**
 * Executable DSH surface/tail conformance kit.
 *
 * Runs entirely against the loaded local DSH 0.2.2-rc.5 installation and the
 * read-only ac193334 artifact. Desktop 0.2.3-alpha.2, live ACP silence, live
 * Cordis integration, route-priced images, and provider cache behavior stay
 * NOT_TESTED. Every invocation rewrites the two evidence receipts.
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createAbortMachine } from './abort-state.mjs'
import { decompressZstd, loadDshRuntime } from './dsh-runtime.mjs'
import { closedAssistantStep, closedPtcStep, closedToolStep, createFixture } from './fixtures.mjs'
import { selectNewestTail } from './selector.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '../..')
const ARTIFACT = resolve(REPO, 'worklog/evidence/ac193334/session.v4.jsonl.zstd')
const EVIDENCE = resolve(REPO, 'worklog/evidence/dsh-surface')
const EXPECTED_ARTIFACT_SHA = 'c77e5130130d3111b6d67263bada67414451aa7b2d98838d355c46d2d5ac02c8'
const IDLE_BUDGET = 10_000
const ACTIVE_BUDGET = 28_000

const tests = []

/** Record one local assertion. A thrown body is a FAIL with its message. */
function check(id, body) {
  tests.push({ id, body })
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function same(actual, expected, label) {
  assert(actual === expected, `${label}: expected ${expected}, got ${actual}`)
}

/** Text whose DSH user-message price is exactly `tokens`, found against the estimator. */
function charsForTokens(dsh, tokens) {
  const price = chars => dsh.estimateMessage(dsh.createUserMessage({
    content: [{ type: 'text', text: 'x'.repeat(chars) }],
    source: { kind: 'user' },
  }))
  let lo = 0
  let hi = tokens * 8
  while (price(hi) < tokens) hi *= 2
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (price(mid) < tokens) lo = mid + 1
    else hi = mid
  }
  if (price(lo) !== tokens) throw new Error(`token fixture drifted: ${price(lo)} !== ${tokens}`)
  return 'x'.repeat(lo)
}

function runChecks(dsh) {
  check('estimator-is-dsh', () => {
    const message = dsh.createUserMessage({
      content: [{ type: 'text', text: 'abcd' }],
      source: { kind: 'user' },
    })
    same(dsh.estimateMessage(message), 9, 'abcd user message')
    same(dsh.version, '0.2.2-rc.5', 'local version')
    assert(dsh.runtime.startsWith('bun '), `runtime ${dsh.runtime}`)
  })

  check('normal-idle-10k-and-active-28k', () => {
    const fx = createFixture(dsh, '00000000-0000-4000-8000-000000000011')
    fx.system('system prompt')
    const older = closedAssistantStep(fx, { turn: 1, step: 1 }, 40_000)
    const newer = closedAssistantStep(fx, { turn: 1, step: 2 }, 4_000)
    const idle = selectNewestTail(dsh, fx.events(), IDLE_BUDGET)
    const active = selectNewestTail(dsh, fx.events(), ACTIVE_BUDGET)
    same(idle.outcome, 'SELECTED', 'idle outcome')
    same(idle.tail.nodes.length, 1, 'idle keeps only the newest step')
    same(idle.tail.nodes[0].seq, newer.seq, 'idle newest seq')
    assert(idle.tail.tokens <= IDLE_BUDGET, 'idle budget')
    assert(idle.tail.seqs.includes(newer.seq) && !idle.tail.seqs.includes(older.seq), 'idle suffix')
    same(active.tail.nodes.length, 2, 'active keeps both steps')
    assert(active.tail.tokens <= ACTIVE_BUDGET, 'active budget')
    same(active.tail.seqs[0], older.seq, 'active chronological first')
    same(active.tail.seqs[1], newer.seq, 'active chronological last')
    same(active.prefix.nodes[0].type, 'system/message', 'system pinned')
    assert(active.prefix.tokens > 0 && !active.tail.seqs.includes(active.prefix.nodes[0].seq), 'prefix outside tail')
  })

  check('exact-and-one-token-boundaries', () => {
    const fx = createFixture(dsh, '00000000-0000-4000-8000-000000000012')
    fx.system('s')
    const text = charsForTokens(dsh, 100)
    const step = fx.step(1, 1)
    const assistant = fx.assistant(text, { turn: 1, step: 1 })
    step.end()
    const events = fx.events()
    const exact = selectNewestTail(dsh, events, 100)
    const over = selectNewestTail(dsh, events, 99)
    same(exact.outcome, 'SELECTED', 'exact outcome')
    same(exact.tail.tokens, 100, 'exact tokens')
    same(exact.tail.nodes[0].seq, assistant.seq, 'exact node')
    same(over.outcome, 'OVERSIZED_NEWEST_STEP', 'one-over outcome')
    same(over.tail.nodes.length, 0, 'one-over selects nothing')
    same(over.oversizedNewest.tokens, 100, 'one-over measurement')
    same(over.oversizedNewest.overflow, 1, 'one-over overflow')
  })

  check('native-tool-pair-is-atomic', () => {
    const fx = createFixture(dsh, '00000000-0000-4000-8000-000000000013')
    fx.system('s')
    const pair = closedToolStep(fx, { turn: 1, step: 1 }, {
      id: 'call-1',
      name: 'bash',
      resultChars: 400,
    })
    const events = fx.events()
    const selected = selectNewestTail(dsh, events, ACTIVE_BUDGET)
    same(selected.tail.nodes.length, 2, 'pair stays together')
    same(selected.tail.seqs[0], pair.assistant.seq, 'call precedes result')
    same(selected.tail.seqs[1], pair.result.seq, 'result follows call')
    assert(selected.balance.before && selected.balance.after, 'DSH balance')
    const splitBudget = selected.tail.nodes[1].tokens
    const refused = selectNewestTail(dsh, events, splitBudget)
    same(refused.outcome, 'OVERSIZED_NEWEST_STEP', 'pair cannot be split at the result price')
    same(refused.tail.nodes.length, 0, 'split refusal is empty')
    assert(refused.tail.tokens <= splitBudget, 'refusal respects budget')
  })

  check('nested-ptc-boundaries-stay-inside-step', () => {
    const fx = createFixture(dsh, '00000000-0000-4000-8000-000000000014')
    fx.system('s')
    const step = closedPtcStep(fx, { turn: 2, step: 1 }, {
      id: 'parent-1',
      name: 'run_code',
      subCallId: 'parent-1:ptc:1',
      nestedName: 'bash',
      resultChars: 20,
    })
    const selected = selectNewestTail(dsh, fx.events(), ACTIVE_BUDGET)
    const unit = selected.tail.steps[0]
    same(unit.kind, 'step', 'ptc unit')
    same(unit.ptc.length, 1, 'one nested trace')
    assert(unit.ptc[0].startSeq > step.assistant.seq && unit.ptc[0].endSeq < step.result.seq, 'ptc between call and result')
    assert(unit.eventSeqs[0] < unit.ptc[0].startSeq && unit.eventSeqs.at(-1) > unit.ptc[0].endSeq, 'ptc inside step range')
    assert(unit.eventSeqs.every((seq, index) => index === 0 || seq === unit.eventSeqs[index - 1] + 1), 'contiguous step')
  })

  check('prior-checkpoint-plus-tail', () => {
    const fx = createFixture(dsh, '00000000-0000-4000-8000-000000000015')
    fx.system('s')
    const old = closedAssistantStep(fx, { turn: 1, step: 1 }, 2_000)
    const checkpoint = fx.checkpoint('condensed history', {
      start: old.seq,
      end: old.seq,
    }, [old.seq])
    const kept = closedAssistantStep(fx, { turn: 2, step: 1 }, 200)
    const selected = selectNewestTail(dsh, fx.events(), 1_000)
    same(selected.prefix.checkpointSeq, checkpoint.seq, 'checkpoint pinned')
    assert(!selected.tail.seqs.includes(checkpoint.seq), 'checkpoint outside budget')
    assert(!selected.tail.seqs.includes(old.seq), 'shadowed node absent')
    same(selected.tail.seqs[0], kept.seq, 'tail is post-checkpoint')
    assert(selected.prefix.checkpointTokens > 0, 'checkpoint priced')
  })

  check('oversized-newest-step-is-deterministic-and-empty', () => {
    const fx = createFixture(dsh, '00000000-0000-4000-8000-000000000016')
    fx.system('s')
    const small = closedAssistantStep(fx, { turn: 1, step: 1 }, 40)
    const huge = closedAssistantStep(fx, { turn: 1, step: 2 }, 80_000)
    const first = selectNewestTail(dsh, fx.events(), IDLE_BUDGET)
    const second = selectNewestTail(dsh, fx.events(), IDLE_BUDGET)
    same(first.outcome, 'OVERSIZED_NEWEST_STEP', 'outcome')
    same(JSON.stringify(first), JSON.stringify(second), 'deterministic')
    same(first.tail.nodes.length, 0, 'empty tail')
    assert(!first.tail.seqs.includes(small.seq), 'does not skip the newest step')
    assert(first.oversizedNewest.tokens > IDLE_BUDGET, 'measured overflow')
    same(first.oversizedNewest.step.nodeSeqs[0], huge.seq, 'overflow identifies the newest step')
  })

  check('open-newest-step-is-rejected', () => {
    const fx = createFixture(dsh, '00000000-0000-4000-8000-000000000017')
    fx.system('s')
    fx.step(1, 1)
    fx.assistant('partial', { turn: 1, step: 1 })
    const selected = selectNewestTail(dsh, fx.events(), ACTIVE_BUDGET)
    same(selected.incompleteNewest.reason, 'OPEN_STEP', 'open step')
    same(selected.tail.nodes.length, 0, 'open step contributes nothing')
  })

  check('chronological-order-and-untouched-input', () => {
    const fx = createFixture(dsh, '00000000-0000-4000-8000-000000000018')
    fx.system('s')
    closedAssistantStep(fx, { turn: 1, step: 1 }, 20)
    closedAssistantStep(fx, { turn: 1, step: 2 }, 20)
    const before = JSON.stringify(fx.events())
    const selected = selectNewestTail(dsh, fx.events(), ACTIVE_BUDGET)
    same(JSON.stringify(fx.events()), before, 'input events unchanged')
    const seqs = selected.tail.seqs
    assert(seqs.every((seq, index) => index === 0 || seq > seqs[index - 1]), 'surface order preserved')
    same(selected.tail.steps[0].step, 1, 'older step first')
    same(selected.tail.steps[1].step, 2, 'newer step last')
  })

  check('unmarked-summary-adjacency-strict-shrink-and-shadow-parity', () => {
    const fx = createFixture(dsh, '00000000-0000-4000-8000-000000000019')
    fx.system('s')
    const dropped = closedAssistantStep(fx, { turn: 1, step: 1 }, 4_000)
    const before = selectNewestTail(dsh, fx.events(), ACTIVE_BUDGET)
    const shadowedTokens = before.tail.tokens
    const summaryText = 'short'
    const framed = dsh.frameSummary([{ type: 'text', text: summaryText }])
    const framedMessage = dsh.createUserMessage({
      content: framed,
      source: dsh.compactCheckpointSource(dsh.CompactionId('00000000-0000-4000-8000-0000000000cc')),
    })
    const framedTokens = dsh.estimateMessage(framedMessage)
    assert(framedTokens < shadowedTokens, `fixture summary must shrink (${framedTokens} < ${shadowedTokens})`)
    const summary = fx.summary({ start: dropped.seq, end: dropped.seq }, [dropped.seq], shadowedTokens, summaryText)
    const replacement = fx.checkpoint(
      framed.map(block => block.text).join(''),
      { start: dropped.seq, end: dropped.seq },
      [summary.seq, dropped.seq],
    )
    assert(replacement.seq === summary.seq + 1, 'summary is immediately adjacent to its replacement')
    const after = selectNewestTail(dsh, fx.events(), ACTIVE_BUDGET)
    same(after.shadow.unmarkedReplacements, 0, 'adjacent claim is consumed')
    same(after.shadow.adjacentClaims, 1, 'one summary claim')
    const nodeSum = after.prefix.tokens + after.eligible.tokens
    same(after.shadow.tokens, nodeSum, 'DSH shadow fold matches explicit node prices')
    assert(after.prefix.checkpointTokens < shadowedTokens, 'strict shrink against the selected span')
    same(after.surface.replacements, 1, 'exactly one replacement')
    const summaries = fx.events().filter(event => event.type === 'compaction/summary')
    const rewrites = fx.events().filter(event => event.type === 'tool/result' && event.surfaceOp !== 'append')
    same(summaries.length, 1, 'one summary')
    same(rewrites.length, 0, 'no tool-result rewrite')
    const seqs = fx.events().map(event => event.seq)
    same(new Set(seqs).size, seqs.length, 'no duplicate event seq')
  })

  check('unclaimed-historical-replacement-folds-neutrally', () => {
    const fx = createFixture(dsh, '00000000-0000-4000-8000-00000000001a')
    fx.system('s')
    const dropped = closedAssistantStep(fx, { turn: 1, step: 1 }, 400)
    const marked = selectNewestTail(dsh, fx.events(), ACTIVE_BUDGET)
    fx.checkpoint('unmarked', { start: dropped.seq, end: dropped.seq }, [dropped.seq])
    const folded = selectNewestTail(dsh, fx.events(), ACTIVE_BUDGET)
    same(folded.shadow.unmarkedReplacements, 1, 'replacement has no adjacent claim')
    same(folded.shadow.tokens, marked.shadow.tokens, 'unclaimed replacement contributes zero delta')
  })

  check('token-meter-plan-matches-estimator', () => {
    const fx = createFixture(dsh, '00000000-0000-4000-8000-00000000001b')
    const system = fx.system(fx.text(12))
    const assistant = closedAssistantStep(fx, { turn: 1, step: 1 }, 15)
    const events = fx.events()
    const surfaceEvents = events.filter(event => event.seq === system.seq || event.seq === assistant.seq)
    const nodes = []
    let total = 0
    for (const event of surfaceEvents) {
      const plan = dsh.planSurfaceTokens(nodes, event)
      dsh.commitSurfaceTokens(nodes, plan)
      total += plan.deltaTokens
    }
    const selected = selectNewestTail(dsh, events, ACTIVE_BUDGET)
    same(total, selected.prefix.tokens + selected.tail.tokens, 'meter plan parity')
  })

  check('jsonl-loader-round-trip', () => {
    const fx = createFixture(dsh, '00000000-0000-4000-8000-00000000001c')
    fx.events().constructor
    const turn = fx.session.append('turn/start', { turn: 1 })
    const step = fx.step(1, 1)
    fx.system('round trip')
    const assistant = fx.assistant(undefined, { turn: 1, step: 1 }, [
      fx.toolCall('bash', 'call-rt', '{}'),
    ])
    fx.toolCallEvent('call-rt', 'bash', { turn: 1, step: 1 })
    fx.toolResult('call-rt', 'ok', { turn: 1, step: 1 }, [assistant.seq])
    step.end()
    fx.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    assert(turn.seq === 0, 'turn opens the fixture')
    const original = [...fx.events()]
    const header = {
      type: 'session',
      version: 4,
      id: '00000000-0000-4000-8000-00000000001c',
      createdAt: 1_700_000_000_000,
      cwd: '/tmp/dsh-surface-fixture',
      isSeeded: false,
      delegationDepth: 0,
    }
    const encoded = `${JSON.stringify(header)}\n${dsh.eventLines(original)}\n`
    const loaded = dsh.scanLog(Buffer.from(encoded))
    same(loaded.events.length, original.length, 'event count')
    same(JSON.stringify(loaded.events), JSON.stringify(original), 'loader round trip')
    const again = `${JSON.stringify(header)}\n${dsh.eventLines(loaded.events)}\n`
    same(again, encoded, 're-encode stable')
  })

  check('duplicate-event-is-rejected-by-dsh-fold', () => {
    const fx = createFixture(dsh, '00000000-0000-4000-8000-00000000001d')
    fx.system('s')
    const events = [...fx.events()]
    events.push({ ...events[0], seq: 0 })
    let rejected = false
    try {
      dsh.foldSurface(events)
    } catch (error) {
      rejected = /not contiguous/.test(error.message)
    }
    assert(rejected, 'duplicate seq fails DSH contiguity')
  })

  check('prefix-binding-retains-or-strips-signed-thinking', () => {
    const thinking = { type: 'thinking', thinking: 'secret', thinkingSignature: 'sig' }
    const assistant = {
      role: 'assistant',
      api: 'anthropic-messages',
      content: [thinking, { type: 'text', text: 'hi' }],
    }
    const context = { systemPrompt: 's', tools: [], messages: [assistant] }
    const seed = 'dsh-llm-pi-ai/prefix-binding/v1'
    const prefix = createHash('sha256')
      .update(seed)
      .update('\0')
      .update(JSON.stringify({ systemPrompt: 's', tools: [] }))
      .digest('hex')
    let omitted = 0
    const kept = dsh.bindThinkingToPrefix(context, 'anthropic-messages', new Map([[assistant, prefix]]), false, count => {
      omitted = count
    })
    same(omitted, 0, 'matching digest omits nothing')
    assert(kept.context === context, 'unchanged context is reused')
    omitted = 0
    const changed = dsh.bindThinkingToPrefix(context, 'anthropic-messages', new Map([[assistant, 'changed']]), false, count => {
      omitted = count
    })
    same(omitted, 1, 'changed digest strips')
    same(changed.context.messages[0].content.some(block => block.type === 'thinking'), false, 'thinking removed')
    omitted = 0
    dsh.bindThinkingToPrefix(context, 'anthropic-messages', new Map(), false, count => {
      omitted = count
    })
    same(omitted, 1, 'missing digest strips')
  })

  check('pure-abort-wake-handoff', () => {
    const machine = createAbortMachine()
    machine.start()
    machine.abort()
    machine.wake()
    assert(machine.commitReplacement() === false, 'late commit rejected')
    assert(machine.converge() === true, 'handoff occurs once')
    const snap = machine.snapshot()
    same(snap.handoffs, 1, 'one handoff')
    same(snap.replacements, 0, 'abort emits no replacement')
    same(snap.rejectedLateCommits, 1, 'one rejected commit')
    same(snap.phase, 'running', 'handoff opens the next turn')
    machine.abort()
    machine.wake()
    machine.wake()
    machine.converge()
    same(machine.snapshot().handoffs, 2, 'second aborted wake still hands off once')
  })

  check('acp-codec-maps-abort-without-a-live-notification', () => {
    same(dsh.turnEndToStopReason({ kind: 'aborted', reason: { kind: 'hook' } }), 'end_turn', 'aborted')
    same(dsh.turnEndToStopReason({ kind: 'interrupted' }), 'cancelled', 'interrupted')
    same(dsh.turnEndToStopReason({ kind: 'completed' }), 'end_turn', 'completed')
  })
}

function replayArtifact(dsh) {
  const compressed = readFileSync(ARTIFACT)
  const decoded = decompressZstd(ARTIFACT)
  if (decoded.sha256 !== EXPECTED_ARTIFACT_SHA) {
    throw new Error(`ac193334 sha256 changed: ${decoded.sha256}`)
  }
  const scanned = dsh.scanLog(decoded.bytes)
  scanned.events.meta = scanned.meta
  const idle = selectNewestTail(dsh, scanned.events, IDLE_BUDGET)
  const active = selectNewestTail(dsh, scanned.events, ACTIVE_BUDGET)
  const after = readFileSync(ARTIFACT)
  if (!after.equals(compressed)) throw new Error('ac193334 bytes changed during replay')
  return {
    artifact: {
      path: 'worklog/evidence/ac193334/session.v4.jsonl.zstd',
      sha256: decoded.sha256,
      compressedBytes: decoded.compressedBytes,
      decodedBytes: decoded.bytes.length,
      events: scanned.events.length,
      untouched: true,
    },
    surface: idle.surface,
    shadow: idle.shadow,
    prefix: idle.prefix,
    budgets: {
      idle: summarizeReplay(idle),
      active: summarizeReplay(active),
    },
  }
}

function summarizeReplay(selection) {
  return {
    outcome: selection.outcome,
    budget: selection.budget,
    selectedTailTokens: selection.tail.tokens,
    withinBudget: selection.tail.withinBudget,
    selectedSeqs: selection.tail.seqs,
    selectedSteps: selection.tail.steps.map(step => ({
      kind: step.kind,
      turn: step.turn,
      step: step.step,
      tokens: step.tokens,
      nodeSeqs: step.nodeSeqs,
      ptcCount: step.ptc.length,
    })),
    prefixTokens: selection.prefix.tokens,
    systemTokens: selection.prefix.systemTokens,
    checkpointTokens: selection.prefix.checkpointTokens,
    checkpointSeq: selection.prefix.checkpointSeq,
    eligibleTokens: selection.eligible.tokens,
    eligibleUnits: selection.eligible.units,
    oversized: selection.oversizedNewest,
    incomplete: selection.incompleteNewest,
    balance: selection.balance,
  }
}

function notTested() {
  return [
    {
      id: 'desktop-0.2.3-alpha.2',
      status: 'NOT_TESTED',
      detail: 'Recorded desktop differs from local 0.2.2-rc.5: system-message estimation trims and joins nonempty system blocks; SessionSurface gains systemNodes; validateSurfaceRegion adds an explicit protected-initial-system guard and compaction ID branding imports change. Tool pairing, prefix binding, and JSONL format hashes were identical. This runner does not execute desktop code.',
    },
    {
      id: 'live-cordis-integration',
      status: 'NOT_TESTED',
      detail: 'No Cordis host, service graph, or live compaction engine was loaded.',
    },
    {
      id: 'live-acp-notification-silence',
      status: 'NOT_TESTED',
      detail: 'The pure ACP stop-reason codec was mapped locally. No ACP transport or notification stream was observed.',
    },
    {
      id: 'route-priced-image-measurement',
      status: 'NOT_TESTED',
      detail: 'Image and file request prices remain route-owned. This zero-route kit uses DSH fixed-heuristic prices only.',
    },
    {
      id: 'provider-cache-behavior',
      status: 'NOT_TESTED',
      detail: 'No provider request or prompt-cache observation was made.',
    },
  ]
}

function adapterChecklist() {
  return [
    'Load DSH 0.2.2-rc.5 through Bun, importing built estimator/surface/compaction ESM and shipped TypeScript scanLog, eventLines, prefix binding, and ACP codec. Fail if the package version or export is absent.',
    'Decompress ac193334 with zstd, then parse and re-encode only through DSH scanLog and eventLines. Do not claim compression parity.',
    'Fold the complete durable log with DSH foldSurface before selection. Replacement order is positional and need not be monotonic.',
    'Pin the initial system/message and the newest isCompactCheckpointSource user node outside the tail budget.',
    'Group closed contiguous (turn, step) ranges, including nested tool/ptc-dispatch-start and tool/ptc-dispatch boundaries. Reject an open or noncontiguous newest step instead of dropping it.',
    'Price every current node with estimateMessage(deriveEventMessage(event, projectedMessages)). Select the longest newest contiguous suffix whose sum is <= budget.',
    'When the newest complete unit alone exceeds budget, return OVERSIZED_NEWEST_STEP, an empty tail, and the exact overflow. Never split it, skip it, exceed budget, or mutate the log.',
    'Validate the cut with DSH toolPairingBalancedBefore and toolPairingBalancedAfter.',
    'Consume compaction/summary or compaction/prune as a shadow price only when it is immediately adjacent to the matching replacement. Compare framed checkpoint tokens strictly below the span heuristic price.',
    'Treat desktop 0.2.3-alpha.2 system-estimation, systemNodes, and protected-initial-system differences as untested until that build is executed.',
    'Leave live ACP notification silence, Cordis service integration, route-priced images, and provider cache behavior NOT_TESTED until a live host observes them.',
  ]
}

function renderReport(results) {
  const local = results.tests.filter(test => test.track === 'local')
  const passed = local.filter(test => test.status === 'PASS').length
  const failed = local.filter(test => test.status === 'FAIL')
  const lines = [
    '# DSH surface/tail conformance',
    '',
    `Local ${results.dsh.version} on ${results.dsh.runtime}: ${passed}/${local.length} PASS.`,'',
    'Desktop 0.2.3-alpha.2 was not executed. Live ACP silence, live Cordis integration, route-priced image measurement, and provider cache behavior are NOT_TESTED.',
    '',
    '## ac193334 replay',
    '',
    `Artifact sha256 ${results.replay.artifact.sha256}, ${results.replay.artifact.events} events, untouched=${results.replay.artifact.untouched}.`,
    `Current surface ${results.replay.surface.nodes} nodes, ${results.replay.surface.replacements} replacements. DSH shadow fold ${results.replay.shadow.tokens} tokens, ${results.replay.shadow.adjacentClaims} adjacent claims, ${results.replay.shadow.unmarkedReplacements} unmarked replacement.`,
    '',
    '| Budget | Outcome | Selected tail tokens | Prefix tokens | Checkpoint | Units | Selected seqs | Steps |',
    '|---:|---|---:|---:|---|---:|---|---|',
  ]
  for (const [name, budget] of [['idle', results.replay.budgets.idle], ['active', results.replay.budgets.active]]) {
    const first = budget.selectedSeqs[0]
    const last = budget.selectedSeqs.at(-1)
    const firstStep = budget.selectedSteps.find(step => step.kind === 'step')
    const lastStep = [...budget.selectedSteps].reverse().find(step => step.kind === 'step')
    lines.push(`| ${name} ${budget.budget} | ${budget.outcome} | ${budget.selectedTailTokens} | ${budget.prefixTokens} | seq ${budget.checkpointSeq} / ${budget.checkpointTokens} | ${budget.selectedSteps.length} | ${first}..${last} | turn ${firstStep.turn} step ${firstStep.step} through turn ${lastStep.turn} step ${lastStep.step} |`)
  }
  lines.push('', '## Local tests', '')
  for (const test of local) {
    lines.push(`- ${test.status} ${test.id}${test.detail ? `: ${test.detail}` : ''}`)
  }
  if (failed.length > 0) {
    lines.push('', '## Failures', '')
    for (const test of failed) lines.push(`- ${test.id}: ${test.detail}`)
  }
  lines.push('', '## Not tested', '')
  for (const item of results.notTested) lines.push(`- ${item.status} ${item.id}: ${item.detail}`)
  lines.push('', '## Future Cordis adapter checklist', '')
  results.adapterChecklist.forEach((item, index) => lines.push(`${index + 1}. ${item}`))
  lines.push('')
  return lines.join('\n')
}

async function main() {
  const dsh = await loadDshRuntime()
  runChecks(dsh)
  const executed = []
  for (const test of tests) {
    try {
      test.body()
      executed.push({ id: test.id, track: 'local', status: 'PASS' })
    } catch (error) {
      executed.push({
        id: test.id,
        track: 'local',
        status: 'FAIL',
        detail: error instanceof Error ? error.message : String(error),
      })
    }
  }
  const replay = replayArtifact(dsh)
  const results = {
    generatedAt: new Date().toISOString(),
    dsh: {
      version: dsh.version,
      desktopVersion: dsh.desktopVersion,
      runtime: dsh.runtime,
      estimator: 'DSH estimateMessage',
      versions: dsh.versions,
    },
    tests: executed,
    replay,
    notTested: notTested(),
    adapterChecklist: adapterChecklist(),
  }
  mkdirSync(EVIDENCE, { recursive: true })
  writeFileSync(resolve(EVIDENCE, 'conformance-results.json'), `${JSON.stringify(results, null, 2)}\n`)
  writeFileSync(resolve(EVIDENCE, 'conformance-report.md'), renderReport(results))
  const failed = executed.filter(test => test.status === 'FAIL')
  console.log(`${executed.length - failed.length}/${executed.length} local tests passed`)
  console.log(`ac193334 idle tail ${replay.budgets.idle.selectedTailTokens}/${IDLE_BUDGET} outcome ${replay.budgets.idle.outcome}`)
  console.log(`ac193334 active tail ${replay.budgets.active.selectedTailTokens}/${ACTIVE_BUDGET} outcome ${replay.budgets.active.outcome}`)
  if (failed.length > 0) {
    for (const test of failed) console.error(`${test.id}: ${test.detail}`)
    process.exitCode = 1
  }
}

await main()
