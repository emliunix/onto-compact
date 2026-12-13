/**
 * Resolve and import local DeepSeek Harness 0.2.2-rc.5 without mutating it.
 *
 * Public estimator, surface, compaction, and message constructors come from
 * built ESM. Internal-but-shipped TypeScript (`scanLog`, `eventLines`,
 * prefix binding, ACP codec) is loaded by Bun, which can import the shipped
 * `src/*.ts` subpath. Node's type stripping refuses that layout under
 * `node_modules`; this module fails loudly rather than substituting another
 * estimator.
 */

import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

/** Plugin and evaluation target runtime (design/21). This loader does not import it. */
export const TARGET_RUNTIME_VERSION = '0.3.0-rc.1'
/** Local install the executable checks actually load. */
export const EXPECTED_VERSION = '0.2.2-rc.5'
/** Recorded desktop build left `NOT_TESTED`. Not the target runtime. */
export const DESKTOP_VERSION = '0.2.3-alpha.2'

const require = createRequire('/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/package.json')

/** Absolute package root of one installed `@deepseek-ai/*` package. */
function packageRoot(name) {
  return require.resolve(`@deepseek-ai/${name}/package.json`).replace(/\/package\.json$/, '')
}

function readVersion(root) {
  return JSON.parse(readFileSync(`${root}/package.json`, 'utf8')).version
}

/**
 * Load the pinned local installation and refuse a version or export mismatch.
 * @returns frozen runtime handles used by the selector and conformance runner.
 */
export async function loadDshRuntime() {
  const runtime = typeof Bun === 'undefined' ? undefined : `bun ${Bun.version}`
  if (runtime === undefined) {
    throw new Error('DSH shipped TypeScript requires Bun; refusing to substitute another loader or estimator')
  }

  const roots = {
    meter: packageRoot('dsh-token-meter'),
    session: packageRoot('dsh-session'),
    compaction: packageRoot('dsh-compaction'),
    compactionBasic: packageRoot('dsh-compaction-basic'),
    persistence: packageRoot('dsh-session-persistence-jsonl'),
    llm: packageRoot('dsh-llm'),
    piAi: packageRoot('dsh-llm-pi-ai'),
    acp: packageRoot('dsh-acp'),
  }
  const versions = Object.fromEntries(Object.entries(roots).map(([name, root]) => [name, readVersion(root)]))
  const mismatch = Object.entries(versions).filter(([, version]) => version !== EXPECTED_VERSION)
  if (mismatch.length > 0) {
    throw new Error(`DSH version mismatch: ${mismatch.map(([name, version]) => `${name}=${version}`).join(', ')}`)
  }

  const [
    estimate,
    surface,
    surfaceFold,
    surfaceProjection,
    compaction,
    persistence,
    llm,
    llmBrand,
    compactionBrand,
    sessionBrand,
    prefixBinding,
    codec,
    summarizer,
  ] = await Promise.all([
    import(`${roots.meter}/lib/types/estimate.js`),
    import(`${roots.session}/lib/types/surface.js`),
    import(`${roots.meter}/lib/types/surface-fold.js`),
    import(`${roots.meter}/lib/types/surface-projection.js`),
    import(`${roots.compaction}/lib/index.js`),
    import(`${roots.persistence}/src/format.ts`),
    import(`${roots.llm}/lib/types/message.js`),
    import(`${roots.llm}/lib/types/brand.js`),
    import(`${roots.compaction}/lib/types/brand.js`),
    import(`${roots.session}/lib/index.js`),
    import(`${roots.piAi}/src/prefix-binding.ts`),
    import(`${roots.acp}/src/codec.ts`),
    import(`${roots.compactionBasic}/src/summarizer.ts`),
  ])

  const required = {
    estimateMessage: estimate.estimateMessage,
    foldSurface: surface.foldSurface,
    deriveEventMessage: surface.deriveEventMessage,
    planSurfaceTokens: surfaceFold.planSurfaceTokens,
    commitSurfaceTokens: surfaceFold.commitSurfaceTokens,
    foldSurfaceProjection: surfaceProjection.foldSurfaceProjection,
    toolPairingBalancedBefore: compaction.toolPairingBalancedBefore,
    toolPairingBalancedAfter: compaction.toolPairingBalancedAfter,
    isCompactCheckpointSource: compaction.isCompactCheckpointSource,
    compactCheckpointSource: compaction.compactCheckpointSource,
    scanLog: persistence.scanLog,
    eventLines: persistence.eventLines,
    SessionLogScanner: persistence.SessionLogScanner,
    createUserMessage: llm.createUserMessage,
    createAssistantMessage: llm.createAssistantMessage,
    createSystemMessage: llm.createSystemMessage,
    createToolResultMessage: llm.createToolResultMessage,
    frameSummary: summarizer.frameSummary,
    bindThinkingToPrefix: prefixBinding.bindThinkingToPrefix,
    turnEndToStopReason: codec.turnEndToStopReason,
    Session: sessionBrand.Session,
    SessionId: sessionBrand.SessionId,
    SessionSeq: sessionBrand.SessionSeq,
    ToolCallId: llmBrand.ToolCallId,
    CompactionId: compactionBrand.CompactionId,
  }
  const missing = Object.entries(required).filter(([, value]) => typeof value !== 'function').map(([name]) => name)
  if (missing.length > 0) throw new Error(`DSH exports missing: ${missing.join(', ')}`)

  return Object.freeze({
    ...required,
    runtime,
    version: EXPECTED_VERSION,
    targetRuntimeVersion: TARGET_RUNTIME_VERSION,
    desktopVersion: DESKTOP_VERSION,
    roots,
    versions,
  })
}

/**
 * Decompress one zstd artifact with the installed CLI. Compression itself is
 * not claimed as DSH parity; event parsing uses DSH `scanLog`.
 * @param path - filesystem path of the compressed log.
 * @returns raw bytes plus the compressed artifact's sha256.
 */
export function decompressZstd(path) {
  const compressed = readFileSync(path)
  const decoded = spawnSync('zstd', ['-dc', '--', path], {
    maxBuffer: 128 * 1024 * 1024,
    encoding: 'buffer',
  })
  if (decoded.status !== 0) {
    throw new Error(`zstd decode failed for ${path}: ${Buffer.from(decoded.stderr ?? []).toString('utf8')}`)
  }
  return {
    bytes: decoded.stdout,
    sha256: createHash('sha256').update(compressed).digest('hex'),
    compressedBytes: compressed.length,
  }
}
