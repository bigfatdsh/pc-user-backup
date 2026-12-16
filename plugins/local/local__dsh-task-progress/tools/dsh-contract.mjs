/**
 * Static verification of the DeepSeek Harness 0.3.0-rc.2 client contract that
 * this bundle depends on. It reads the installed application's `app.asar`
 * (overridable with `DSH_APP_ASAR`) and checks the real package sources instead
 * of trusting the test harness's stubs.
 */
import { closeSync, existsSync, openSync, readSync } from 'node:fs'

const DEFAULT_ASAR = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar'
const DSH_VERSION = '0.3.0-rc.2'
const REQUIRED_PACKAGES = [
  '@deepseek-ai/dsh-api-session-controller',
  '@deepseek-ai/dsh-client-locale',
  '@deepseek-ai/dsh-client-ui-approval',
  '@deepseek-ai/dsh-client-ui-conversation',
  '@deepseek-ai/dsh-client-ui-renderer',
  '@deepseek-ai/dsh-client-ui-session',
  '@deepseek-ai/dsh-client-ui-session-status',
  '@deepseek-ai/dsh-tool-todo',
  '@deepseek-ai/dsh-session-projection',
]

function findAsar(explicit) {
  const candidates = [explicit, process.env.DSH_APP_ASAR, DEFAULT_ASAR].filter((value) => typeof value === 'string' && value !== '')
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(`DSH app.asar not found (tried: ${candidates.join(', ')}); set DSH_APP_ASAR to verify the host contract`)
}

function openAsar(path) {
  const fd = openSync(path, 'r')
  try {
    const head = Buffer.alloc(16)
    if (readSync(fd, head, 0, 16, 0) < 16) throw new Error('app.asar header is truncated')
    const headerPickleSize = head.readUInt32LE(4)
    if (!Number.isFinite(headerPickleSize) || headerPickleSize <= 8) throw new Error('app.asar header size is invalid')
    const header = Buffer.alloc(headerPickleSize)
    if (readSync(fd, header, 0, headerPickleSize, 8) < headerPickleSize) throw new Error('app.asar header is truncated')
    const jsonLength = header.readUInt32LE(4)
    const tree = JSON.parse(header.subarray(8, 8 + jsonLength).toString('utf8'))
    const dataBase = 8 + headerPickleSize

    const lookup = (relativePath) => {
      let node = tree
      for (const part of relativePath.split('/').filter(Boolean)) {
        if (node === null || typeof node !== 'object' || node.files === undefined || node.files[part] === undefined) return null
        node = node.files[part]
      }
      return node
    }
    const has = (relativePath) => lookup(relativePath) !== null
    const read = (relativePath) => {
      const meta = lookup(relativePath)
      if (meta === null || meta === undefined || meta.offset === undefined) {
        throw new Error(`app.asar entry is missing: ${relativePath}`)
      }
      const size = Number(meta.size)
      const offset = dataBase + Number(meta.offset)
      const buffer = Buffer.alloc(size)
      if (readSync(fd, buffer, 0, size, offset) < size) throw new Error(`app.asar entry is truncated: ${relativePath}`)
      return buffer.toString('utf8')
    }
    return { read, has, close: () => closeSync(fd) }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

/**
 * Read and assert the installed DSH client contract.
 * @param explicitAsar - optional `app.asar` path for non-default installs.
 */
export function verifyDshContract(explicitAsar = undefined) {
  const asarPath = findAsar(explicitAsar)
  const asar = openAsar(asarPath)
  const checks = []
  const pass = (name, condition, detail = '') => {
    if (!condition) throw new Error(`DSH contract check failed: ${name}${detail === '' ? '' : ` (${detail})`}`)
    checks.push(name)
  }
  try {
    for (const pkg of REQUIRED_PACKAGES) {
      const manifestPath = `dsh/node_modules/${pkg}/package.json`
      pass(`${pkg} is installed`, asar.has(manifestPath))
      const manifest = JSON.parse(asar.read(manifestPath))
      pass(`${pkg}@${DSH_VERSION}`, manifest.version === DSH_VERSION, `found ${manifest.version}`)
    }

    const snapshot = asar.read('dsh/node_modules/@deepseek-ai/dsh-api-session-controller/src/client/contract/snapshot.ts')
    pass('SessionSnapshot.running field', /readonly running: boolean/.test(snapshot))
    pass('SessionSnapshot.awaitingFirstTurn field', /readonly awaitingFirstTurn: boolean/.test(snapshot))
    pass('SessionSnapshot.lastAgentError field', /readonly lastAgentError: string \| null/.test(snapshot))

    const session = asar.read('dsh/node_modules/@deepseek-ai/dsh-api-session-controller/src/client/sessions/session.ts')
    pass('handleRunning clears awaitingFirstTurn', session.includes('if (running) this.firstPromptPendingTurn = false'))
    pass('awaitingFirstTurn is pending-first-turn && !blank', /awaitingFirstTurn:\s*this\.firstPromptPendingTurn && !this\.blankBit/.test(session))
    pass('Session.prompt clears lastAgentError', session.includes('this.lastAgentError = null'))

    const status = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-session-status/src/client/status.ts')
    pass('SessionStatusSnapshot is a ReadonlyMap', /ReadonlyMap<SessionId, SessionStatus>/.test(status))
    pass('SessionStatus.pendingInteraction field', /readonly pendingInteraction: SessionPendingInteraction \| undefined/.test(status))
    pass('useSessionStatus global hook', /useSessionStatus:\s*UseSessionStatus/.test(status))

    const locale = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-locale/src/client/index.ts')
    pass('ctx.locale resolveText', /resolveText\(text: LocalizedText\): string/.test(locale))
    pass('ctx.locale snapshot active locale', /active: LocaleId/.test(locale))
    pass('ctx.locale subscribe', /subscribe\(fn: \(\) => void\)/.test(locale))

    const todo = asar.read('dsh/node_modules/@deepseek-ai/dsh-tool-todo/src/index.ts')
    pass('todos projection init null', /init:\s*\(\)\s*=>\s*null/.test(todo))
    pass('todos projection cleared on turn/start', /event\.type === 'turn\/start'\) return null/.test(todo))

    const slots = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-conversation/src/client/contract/slots.ts')
    pass('conversation.input.dock session list slot', /'conversation\.input\.dock': \{ kind: 'list'; scope: 'session'/.test(slots))
    const todoPanel = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/TodoPanel.tsx')
    pass('built-in Todo dock order 0', /name: 'conversation\.input\.dock', id: 'todo', order: 0/.test(todoPanel))

    const approval = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-approval/src/client/contract/slots.ts')
    pass('approval displayReason localized map', /displayReason\?: \{ readonly en: string; readonly \[locale: string\]: string \}/.test(approval))

    const pendingQuestions = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-user-questions/src/client/contract/slots.ts')
    pass('question pending interaction has no displayReason', !/displayReason/.test(pendingQuestions))

    const sessionTypes = asar.read('dsh/node_modules/@deepseek-ai/dsh-session/src/types.ts')
    pass('turn/start event schema', /'turn\/start': \{ turn: number \}/.test(sessionTypes))
    pass('turn/end event schema carries reason', /'turn\/end': \{ turn: number; reason: TurnEndReason \}/.test(sessionTypes))
    for (const kind of ['completed', 'aborted', 'error', 'blocked']) {
      pass(`TurnEndReason ${kind}`, new RegExp(`${kind}: \\{ kind: '${kind}'`).test(sessionTypes))
    }
    for (const kind of ['max-tokens', 'interrupted', 'forked']) {
      const escaped = kind.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')
      pass(`TurnEndReason ${kind}`, new RegExp(`'?${escaped}'?: \\{ kind: '${escaped}'`).test(sessionTypes))
    }
    pass('SessionEvent carries epoch time', /readonly time: number/.test(sessionTypes))
    pass('SessionOrigin includes subagent', /export type SessionOrigin = 'subagent' \| 'side' \| 'rewind'/.test(sessionTypes))
    const snapshotContract = asar.read('dsh/node_modules/@deepseek-ai/dsh-api-session-controller/src/client/contract/snapshot.ts')
    pass('SessionSnapshot exposes subagent address/null', /readonly subagent: \{\s*readonly address: SubagentAddress\s*\} \| null/.test(snapshotContract))
    const sessionList = asar.read('dsh/node_modules/@deepseek-ai/dsh-api-session-controller/src/list.ts')
    pass('session list carries origin for subagent filtering', /readonly origin\?: SessionOrigin/.test(sessionList))

    const projectionIndex = asar.read('dsh/node_modules/@deepseek-ai/dsh-session-projection/src/index.ts')
    pass('ProjectionDefinition stateSchema contract', /stateSchema: ZodType<S>/.test(projectionIndex))
    pass('ProjectionDefinition pure apply', /apply\(state: NoInfer<S>, event: SessionEvent\): NoInfer<S>/.test(projectionIndex))
    const sessionDataState = asar.read('dsh/node_modules/@deepseek-ai/dsh-session-data/src/state.ts')
    pass('projection stateSchema.parse runtime contract', /stateSchema\.parse\(row\.val\)/.test(sessionDataState))
    pass('projection viewSchema.parse runtime contract', /wire\.viewSchema\.parse\(/.test(projectionIndex))

    return { asarPath, version: DSH_VERSION, checks }
  } finally {
    asar.close()
  }
}
