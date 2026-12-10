/**
 * Small durable-event fixtures built through DSH constructors and append.
 *
 * Every message, checkpoint source, and token price comes from the loaded
 * runtime. Builders append through `Session` so surface metadata, contiguity,
 * and tool-result identity rules are DSH's, not a local reconstruction.
 */

const TIME = 1_700_000_000_000

/**
 * Create one detached session and a monotonic event clock.
 * @param dsh - loaded DSH runtime.
 * @param id - session identity.
 * @returns append helpers bound to that session.
 */
export function createFixture(dsh, id = '00000000-0000-4000-8000-000000000010') {
  const session = dsh.Session.create(dsh.SessionId(id), undefined, {
    version: 4,
    id: dsh.SessionId(id),
    createdAt: TIME,
    isSeeded: false,
  })
  let clock = TIME
  const events = () => {
    const snapshot = [...session.snapshotEvents()]
    snapshot.meta = {
      id,
      createdAt: TIME,
    }
    return snapshot
  }

  function append(type, data, intent) {
    const event = intent === undefined
      ? session.append(type, data)
      : session.append(type, data, intent)
    return event
  }

  return {
    session,
    events,
    text(chars) {
      return 'x'.repeat(chars)
    },
    system(text) {
      return append('system/message', {
        turn: 1,
        step: 1,
        message: dsh.createSystemMessage(text),
      }, { surfaceOp: 'append' })
    },
    user(text, source = { kind: 'user' }, intent = { surfaceOp: 'append' }) {
      return append('user/message', dsh.createUserMessage({
        content: [{ type: 'text', text }],
        source,
      }), intent)
    },
    assistant(text, position, blocks = []) {
      return append('assistant/message', {
        turn: position.turn,
        step: position.step,
        message: dsh.createAssistantMessage({
          content: [...(text === undefined ? [] : [{ type: 'text', text }]), ...blocks],
          source: { provider: 'fixture', model: 'fixture' },
        }),
        stream: [],
      }, { surfaceOp: 'append' })
    },
    toolCallEvent(callId, name, position, args = '{}') {
      return append('tool/call', {
        turn: position.turn,
        step: position.step,
        callId: dsh.ToolCallId(callId),
        name,
        arguments: args,
      })
    },
    toolResult(callId, text, position, sources) {
      return append('tool/result', {
        turn: position.turn,
        step: position.step,
        message: dsh.createToolResultMessage({
          callId: dsh.ToolCallId(callId),
          content: [{ type: 'text', text }],
          isError: false,
        }),
      }, {
        surfaceOp: 'append',
        ...(sources === undefined ? {} : { sourceEventSeqs: sources.map(seq => dsh.SessionSeq(seq)) }),
      })
    },
    step(turn, step) {
      const start = append('step/start', { turn, step })
      return {
        start,
        end() {
          return append('step/end', { turn, step })
        },
      }
    },
    ptc(bounds) {
      const start = append('tool/ptc-dispatch-start', {
        rootCallId: dsh.ToolCallId(bounds.rootCallId),
        parentCallId: dsh.ToolCallId(bounds.parentCallId),
        subCallId: dsh.ToolCallId(bounds.subCallId),
        name: bounds.name,
        arguments: bounds.arguments ?? {},
      })
      const end = append('tool/ptc-dispatch', {
        rootCallId: dsh.ToolCallId(bounds.rootCallId),
        parentCallId: dsh.ToolCallId(bounds.parentCallId),
        subCallId: dsh.ToolCallId(bounds.subCallId),
        name: bounds.name,
        arguments: bounds.arguments ?? {},
        isError: false,
        content: [{ type: 'text', text: bounds.result ?? 'ok' }],
      })
      return { start, end }
    },
    toolCall(name, callId, args = '{}') {
      return {
        type: 'tool-call',
        id: dsh.ToolCallId(callId),
        name,
        arguments: args,
      }
    },
    checkpoint(text, range, sources, compactionId = '00000000-0000-4000-8000-0000000000cc') {
      const source = dsh.compactCheckpointSource(dsh.CompactionId(compactionId))
      return append('user/message', dsh.createUserMessage({
        content: [{ type: 'text', text }],
        source,
      }), {
        surfaceOp: {
          op: 'replace',
          startSeq: dsh.SessionSeq(range.start),
          endSeq: dsh.SessionSeq(range.end),
        },
        sourceEventSeqs: sources.map(seq => dsh.SessionSeq(seq)),
      })
    },
    summary(range, shadowedSeqs, tokens, summary = 'kept fact') {
      return append('compaction/summary', {
        compactionId: dsh.CompactionId('00000000-0000-4000-8000-0000000000cc'),
        summary: [{ type: 'text', text: summary }],
        shadowedRange: {
          start: dsh.SessionSeq(range.start),
          end: dsh.SessionSeq(range.end),
        },
        shadowedSeqs: shadowedSeqs.map(seq => dsh.SessionSeq(seq)),
        shadowedTokenCount: tokens,
        provider: 'fixture',
        model: 'fixture',
      })
    },
    price(text, role = 'user') {
      const message = role === 'system'
        ? dsh.createSystemMessage(text)
        : dsh.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
      return dsh.estimateMessage(message)
    },
    clock: () => clock,
  }
}

/**
 * Build a closed step whose only priced node is an assistant message.
 * @param fx - fixture builder.
 * @param position - turn and step numbers.
 * @param chars - assistant text length.
 * @returns the assistant event.
 */
export function closedAssistantStep(fx, position, chars) {
  const step = fx.step(position.turn, position.step)
  const assistant = fx.assistant(fx.text(chars), position)
  step.end()
  return assistant
}

/**
 * Build a closed native tool step: assistant tool call, tool result, step end.
 * @param fx - fixture builder.
 * @param position - turn and step numbers.
 * @param call - call id, name, and text sizes.
 * @returns both surface events.
 */
export function closedToolStep(fx, position, call) {
  const step = fx.step(position.turn, position.step)
  const assistant = fx.assistant(undefined, position, [
    fx.toolCall(call.name, call.id, call.arguments ?? '{}'),
  ])
  const result = fx.toolResult(call.id, fx.text(call.resultChars), position, [assistant.seq])
  step.end()
  return { assistant, result }
}

/**
 * Build a closed step containing one nested PTC dispatch inside its log range.
 * @param fx - fixture builder.
 * @param position - turn and step numbers.
 * @param call - parent tool call and nested sub-call identity.
 * @returns the surface pair and PTC bounds.
 */
export function closedPtcStep(fx, position, call) {
  const step = fx.step(position.turn, position.step)
  const assistant = fx.assistant(undefined, position, [
    fx.toolCall(call.name, call.id, call.arguments ?? '{}'),
  ])
  const ptc = fx.ptc({
    rootCallId: call.id,
    parentCallId: call.id,
    subCallId: call.subCallId,
    name: call.nestedName,
    result: call.nestedResult,
  })
  const result = fx.toolResult(call.id, fx.text(call.resultChars), position, [assistant.seq])
  step.end()
  return { assistant, result, ptc }
}
