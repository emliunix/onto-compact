/**
 * Pure wake/abort handoff model derived from DSH's agent-loop phase contract.
 *
 * A wake that arrives while a driver is already aborted cannot join that
 * activity: it is latched and delivered once, as the next turn, after the
 * aborted driver converges. A late compaction commit after abort is rejected
 * and emits no replacement. This is not a live ACP or Cordis test.
 */

/**
 * Create one idle driver with an explicit abort latch.
 * @returns a state machine whose transitions return the resulting phase.
 */
export function createAbortMachine() {
  const state = {
    phase: 'idle',
    aborted: false,
    wakeRequested: false,
    handoffs: 0,
    replacements: 0,
    rejectedLateCommits: 0,
    turns: 0,
  }

  return {
    snapshot() {
      return { ...state }
    },
    start() {
      if (state.phase !== 'idle') throw new Error('driver is already active')
      state.phase = 'running'
      state.aborted = false
      state.turns += 1
      return this.snapshot()
    },
    abort() {
      if (state.phase !== 'running') throw new Error('abort requires a running driver')
      state.aborted = true
      return this.snapshot()
    },
    /**
     * Request a wake. A request against an aborted driver latches one handoff
     * and does not emit a replacement or continue the aborted turn.
     */
    wake() {
      if (state.phase === 'running' && state.aborted) {
        state.wakeRequested = true
        return this.snapshot()
      }
      if (state.phase === 'idle') {
        state.phase = 'running'
        state.turns += 1
        return this.snapshot()
      }
      return this.snapshot()
    },
    /**
     * Attempt to commit a compaction replacement.
     * @returns whether the replacement was emitted.
     */
    commitReplacement() {
      if (state.aborted || state.phase !== 'running') {
        state.rejectedLateCommits += 1
        return false
      }
      state.replacements += 1
      return true
    },
    /**
     * Converge the aborted driver. A latched wake is handed off exactly once.
     * @returns whether a new turn was opened.
     */
    converge() {
      if (state.phase !== 'running') throw new Error('convergence requires a running driver')
      const handoff = state.aborted && state.wakeRequested
      state.phase = 'idle'
      state.aborted = false
      state.wakeRequested = false
      if (!handoff) return false
      state.handoffs += 1
      state.phase = 'running'
      state.turns += 1
      return true
    },
  }
}
