/**
 * Real-Cordis assembly verification.
 *
 * Loads the vendored Cordis runtime from the running Desktop installation
 * (app.asar) and mounts this plugin through the real `ctx.plugin()` lifecycle.
 * It checks the contracts that pure unit tests cannot: fiber activation,
 * event dispatch (serial / waterfall), `ctx.inject` callback timing and
 * disposal, and the `agent.steer` hand-off.
 *
 * Run with the Harness runtime:
 *   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" tools/live-verify.mjs
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const installDir = process.env.DSH_INSTALL_DIR
if (typeof installDir !== 'string' || installDir === '') {
  console.error('DSH_INSTALL_DIR is not set. Run through the Harness runtime.')
  process.exit(2)
}

const cordisEntry = path.join(installDir, '..', 'cordis', 'lib', 'index.js')
const { Context, Service } = await import(pathToFileURL(cordisEntry).href)
const plugin = await import(new URL('../index.js', import.meta.url).href)

const cwd = mkdtempSync(path.join(tmpdir(), 'verify-gate-live-'))
const cleanup = () => rmSync(cwd, { recursive: true, force: true })
const results = []

async function check(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`✔ ${name}`)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.log(`✖ ${name}\n${error?.stack ?? error}\n`)
  }
}

function result(overrides = {}) {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    timeoutMs: 1000,
    stdout: { text: '', truncated: false },
    stderr: { text: '', truncated: false },
    ...overrides,
  }
}

class FakeShell extends Service {
  constructor(ctx) {
    super(ctx, 'shell')
    this.calls = []
    this.responder = () => result()
  }
  resolve(request) {
    this.calls.push({ phase: 'resolve', request })
    return { ...request, resolved: true }
  }
  async execute(spec) {
    this.calls.push({ phase: 'execute', spec })
    const value = this.responder(spec)
    return { result: async () => value }
  }
}

class FakeSystemPrompt extends Service {
  constructor(ctx) {
    super(ctx, 'systemPrompt')
    this.sections = []
    this.removed = 0
  }
  section(definition) {
    this.sections.push(definition)
    return () => { this.removed += 1 }
  }
}

class FakeCommands extends Service {
  constructor(ctx) {
    super(ctx, 'commands')
    this.definitions = []
    this.removed = 0
  }
  register(definition) {
    this.definitions.push(definition)
    return () => { this.removed += 1 }
  }
}

class FakeWorkingDirectory extends Service {
  constructor(ctx) {
    super(ctx, 'workingDirectory')
    this.dir = undefined
  }
  get(session) {
    return this.dir ?? session.header.cwd
  }
}

class FakeWorkspaceChanges extends Service {
  constructor(ctx) {
    super(ctx, 'workspaceChanges')
    this.summaries = new Map()
  }
  summary(sessionId, seq) {
    return this.summaries.get(sessionId)?.get(seq)
  }
}

class FakeSessionProjections extends Service {
  constructor(ctx) {
    super(ctx, 'sessionProjections')
    this.definitions = new Map()
    this.disposed = 0
  }
  register(definition) {
    this.definitions.set(definition.key, definition)
    return Promise.resolve({
      dispose: async () => {
        this.disposed += 1
      },
    })
  }
}

const ACTIVE = 2
const FAILED = 3

async function settle(fiber, label) {
  for (let i = 0; i < 300; i++) {
    if (fiber.state === ACTIVE) return
    if (fiber.state === FAILED) throw new Error(`${label} fiber failed`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`${label} fiber did not become active`)
}

const ctx = new Context()
await settle(ctx.plugin(FakeShell), 'FakeShell')
await settle(ctx.plugin(FakeSystemPrompt), 'FakeSystemPrompt')
await settle(ctx.plugin(FakeCommands), 'FakeCommands')
await settle(ctx.plugin(FakeWorkingDirectory), 'FakeWorkingDirectory')
await settle(ctx.plugin(FakeWorkspaceChanges), 'FakeWorkspaceChanges')
await settle(ctx.plugin(FakeSessionProjections), 'FakeSessionProjections')

const config = {
  enabled: true,
  checks: [{ name: 'live-check', command: 'echo live' }],
  autoDetect: false,
}
const fiber = ctx.plugin(plugin, config)
await settle(fiber, 'verify-gate')

const shell = ctx.get('shell')
const systemPrompt = ctx.get('systemPrompt')
const commands = ctx.get('commands')
const workingDirectory = ctx.get('workingDirectory')
const workspaceChanges = ctx.get('workspaceChanges')
const sessionProjections = ctx.get('sessionProjections')

const session = { id: 'live-session', header: { cwd, delegationDepth: 0 } }
const agent = {
  id: 'live-session',
  session,
  steered: [],
  steer(message) {
    this.steered.push(message)
  },
}
const signal = new AbortController().signal
const exec = { name: 'edit', arguments: {}, agent, callId: 'live-call', signal }
const target = { displayPath: 'src/a.ts', targetKey: 'live-target' }

async function markEdit() {
  const decision = await ctx.waterfall('tools/pre-execute', exec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow', 'tools/pre-execute must pass through')
  const intent = await ctx.waterfall('fs/edit-intent', target, exec, async () => ({ version: 'v2' }))
  assert.deepEqual(intent, { version: 'v2' }, 'fs/edit-intent must pass through')
}

await check('the plugin fiber activates and provides no service conflicts', async () => {
  assert.equal(fiber.state, ACTIVE)
})

await check('the verifyGate session projection registers with a client-visible view', async () => {
  await Promise.resolve()
  const definition = sessionProjections.definitions.get('verifyGate')
  assert.ok(definition)
  assert.equal(definition.wire.summary, false)
  const value = {
    status: 'passed', source: 'gate', attempt: 1, passed: 1,
    failed: [], skipped: [], total: 1, at: 1, turn: 1,
  }
  assert.equal(definition.apply(null, { type: 'verify-gate/result', data: value }), value)
  assert.equal(definition.apply(value, { type: 'turn/start' }), null)
  assert.equal(definition.stateSchema.parse(value), value)
  assert.equal(definition.wire.view(value), value)
})

await check('ctx.inject registers the guidance section and the /verify command', async () => {
  assert.equal(systemPrompt.sections.length, 1)
  assert.equal(systemPrompt.sections[0].name, 'verify-gate:guidance')
  assert.equal(typeof systemPrompt.sections[0].text, 'string')
  assert.equal(commands.definitions.length, 1)
  assert.equal(commands.definitions[0].name, 'verify')
  assert.equal(typeof commands.definitions[0].handler, 'function')
})

await check('the /verify command handler runs and reports through the real service instance', async () => {
  const outcome = await commands.definitions[0].handler({
    agent,
    rawInput: '',
    attachments: [],
    commandId: 'live-cmd',
    signal,
  })
  assert.equal(outcome.kind, 'success')
  assert.match(outcome.text, /Verification passed/)
  assert.ok(shell.calls.some(call => call.phase === 'resolve' && call.request.command === 'echo live'))
})

await check('a changed turn runs the check and steers the model', async () => {
  shell.calls.length = 0
  shell.responder = () => result({ exitCode: 1, stderr: { text: 'live failure', truncated: false } })
  await markEdit()
  await ctx.serial('agent/turn-stopping', { agent, turn: 1, signal })
  assert.equal(agent.steered.length, 1)
  const message = agent.steered[0]
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'verify-gate')
  assert.match(message.content[0].text, /live failure/)
  assert.equal(shell.calls[0].request.workdir, cwd)
})

await check('a passed re-run allows the turn to finish without another steer', async () => {
  shell.responder = () => result({ exitCode: 0 })
  await markEdit()
  await ctx.serial('agent/turn-stopping', { agent, turn: 1, signal })
  assert.equal(agent.steered.length, 1)
})

await check('a workspace/changes event triggers the gate without fs intents', async () => {
  const summary = {
    turn: 7,
    cwd,
    files: [{ path: 'src/a.ts', display: 'src/a.ts', added: 1, deleted: 0 }],
    total: 1,
    added: 1,
    deleted: 0,
  }
  workspaceChanges.summaries.set('live-workspace-session', new Map([[700, summary]]))
  const workspaceSession = { id: 'live-workspace-session', header: { cwd, delegationDepth: 0 } }
  const workspaceAgent = {
    id: 'live-workspace-session',
    session: workspaceSession,
    steered: [],
    steer(message) {
      this.steered.push(message)
    },
  }
  shell.calls.length = 0
  shell.responder = () => result({ exitCode: 1, stderr: { text: 'workspace failure', truncated: false } })
  await ctx.serial('session/event', workspaceSession, {
    type: 'workspace/changes',
    seq: 700,
    data: { turn: 7 },
  })
  await ctx.serial('agent/turn-stopping', { agent: workspaceAgent, turn: 7, signal })
  assert.equal(workspaceAgent.steered.length, 1)
  assert.match(workspaceAgent.steered[0].content[0].text, /workspace failure/)
  assert.equal(shell.calls[0].request.workdir, cwd)
})

await check('disposing the plugin fiber unregisters hooks, guidance and the command', async () => {
  await fiber.dispose()
  await Promise.resolve()
  assert.equal(commands.removed, 1)
  assert.equal(systemPrompt.removed, 1)
  assert.equal(sessionProjections.disposed, 1)
  shell.responder = () => result({ exitCode: 1, stderr: { text: 'after dispose', truncated: false } })
  await markEdit()
  await ctx.serial('agent/turn-stopping', { agent, turn: 2, signal })
  assert.equal(agent.steered.length, 1, 'disposed plugin must not steer')
})

// ---------------------------------------------------------------------------
// Real shell integration: mount the shipped subprocess + bash executors and
// let the gate run actual commands.
// ---------------------------------------------------------------------------

const { runOneCheck } = await import(new URL('../lib/shell.js', import.meta.url).href)
const { resolveBundledRuntime } = await import(new URL('../lib/toolchain.js', import.meta.url).href)

const realCtx = new Context()
const subprocessModule = await import(pathToFileURL(path.join(installDir, '..', 'dsh-subprocess-local', 'lib', 'index.js')).href)
const bashModule = await import(pathToFileURL(path.join(installDir, '..', 'dsh-bash-local', 'lib', 'index.js')).href)
await settle(realCtx.plugin(subprocessModule.default ?? subprocessModule, {}), 'dsh-subprocess-local')
await settle(realCtx.plugin(bashModule.default ?? bashModule, {}), 'dsh-bash-local')
await settle(realCtx.plugin(plugin, {
  enabled: true,
  checks: [{ name: 'real-fail', command: "sh -c 'echo real-failure 1>&2; exit 3'" }],
  autoDetect: false,
  guidance: false,
  slashCommand: false,
}), 'verify-gate (real shell)')

await check('a real bash check failure steers with its stderr and exit code', async () => {
  const realShell = realCtx.get('shell')
  assert.ok(realShell, 'real shell service must be mounted')
  const realSession = { id: 'live-real-session', header: { cwd, delegationDepth: 0 } }
  const realAgent = {
    id: 'live-real-session',
    session: realSession,
    steered: [],
    steer(message) {
      this.steered.push(message)
    },
  }
  const realExec = { name: 'edit', arguments: {}, agent: realAgent, callId: 'live-real-call', signal }
  await realCtx.waterfall('tools/pre-execute', realExec, async () => ({ kind: 'allow' }))
  await realCtx.waterfall('fs/edit-intent', target, realExec, async () => ({ version: 'v3' }))
  await realCtx.serial('agent/turn-stopping', { agent: realAgent, turn: 1, signal })
  assert.equal(realAgent.steered.length, 1)
  const text = realAgent.steered[0].content[0].text
  assert.match(text, /real-failure/)
  assert.match(text, /exit 3/)
})

await check('the bundled Harness Node toolchain can run a Node verification command', async () => {
  const runtime = resolveBundledRuntime()
  if (runtime === undefined) {
    console.log('  (skipped: not running inside the Desktop app with a bundled Node)')
    return
  }
  const realShell = realCtx.get('shell')
  const outcome = await runOneCheck(
    { name: 'node', command: 'node -e "process.exit(0)"', workdir: cwd },
    { shell: realShell, timeoutMs: 60000, signal },
  )
  assert.equal(outcome.unavailable, false, outcome.reason ?? outcome.output)
  assert.equal(outcome.ok, true, outcome.output)
})

cleanup()
const failed = results.filter(item => !item.ok).length
console.log(`\n${results.length - failed}/${results.length} checks passed`)
process.exit(failed === 0 ? 0 : 1)
