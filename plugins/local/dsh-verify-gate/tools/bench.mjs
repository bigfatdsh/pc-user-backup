/**
 * Local benchmarks for dsh-verify-gate (no model calls).
 *
 * Measures:
 *   - bash read-only classifier cost (ns per call)
 *   - real-Cordis event handler overhead (plugin vs bare context)
 *   - gate failure path overhead with a stub shell
 *   - real dsh-bash-local execution overhead, raw vs through runOneCheck
 *   - static prompt/output sizes
 *
 * Run under the Harness runtime so the vendored Cordis and DSH packages in
 * app.asar can be loaded:
 *   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" tools/bench.mjs
 */

import os from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { isReadOnlyBash } from '../lib/classify.js'
import { GUIDANCE_TEXT } from '../lib/guidance.js'
import { buildGateNotice, runOneCheck } from '../lib/shell.js'
import { resolveConfig } from '../lib/schema.js'

const installDir = process.env.DSH_INSTALL_DIR
if (typeof installDir !== 'string' || installDir === '') {
  console.error('DSH_INSTALL_DIR is not set; run through the Harness runtime.')
  process.exit(2)
}
const cordisEntry = path.join(installDir, '..', 'cordis', 'lib', 'index.js')
const { Context, Service } = await import(pathToFileURL(cordisEntry).href)
const plugin = await import(new URL('../index.js', import.meta.url).href)

const cwd = mkdtempSync(path.join(tmpdir(), 'verify-gate-bench-'))
const cleanup = () => rmSync(cwd, { recursive: true, force: true })

const NS_PER_MS = 1e6

function stats(msSamples) {
  const sorted = [...msSamples].sort((a, b) => a - b)
  const sum = sorted.reduce((a, b) => a + b, 0)
  const at = q => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]
  return {
    n: sorted.length,
    meanMs: sum / sorted.length,
    p50Ms: at(0.5),
    p95Ms: at(0.95),
    minMs: sorted[0],
    maxMs: sorted[sorted.length - 1],
  }
}

const print = (name, value) => {
  const fixed = value >= 1 ? value.toFixed(3) : value.toFixed(6)
  console.log(`${name.padEnd(58)} ${fixed}`)
}

// ---------------------------------------------------------------------------
// 1. Classifier
// ---------------------------------------------------------------------------

const safeCommands = [
  'ls -la', 'cat package.json', 'git status', 'git diff --stat HEAD~1', 'echo hello',
  'cat a | grep b | wc -l', 'ls && pwd', 'cd src && ls', 'rg "foo" src',
]
const unsafeCommands = [
  'rm -rf build', 'echo hi > out.txt', 'git commit -am x', 'sed -i "s/a/b/" f',
  'cat $(echo file)', 'echo hi | tee out.txt', 'npm install', 'node script.js',
  'find . -delete', 'python3 -c "open(\'x\',\'w\')"',
]
const commandSuite = [...safeCommands, ...unsafeCommands]
for (let round = 0; round < 500; round++) {
  for (const command of commandSuite) isReadOnlyBash(command)
}
const mixedCalls = 20000
const mixedStart = process.hrtime.bigint()
for (let i = 0; i < mixedCalls; i++) isReadOnlyBash(commandSuite[i % commandSuite.length])
const mixedNs = Number(process.hrtime.bigint() - mixedStart) / mixedCalls

const complexCommand = 'cat a | grep -n "x" | head -5 && git status && echo done'
const classifierSamples = []
for (let i = 0; i < 10000; i++) {
  const start = process.hrtime.bigint()
  isReadOnlyBash(complexCommand)
  classifierSamples.push(Number(process.hrtime.bigint() - start) / NS_PER_MS)
}
const classifierStats = stats(classifierSamples)

// ---------------------------------------------------------------------------
// 2. Real Cordis dispatch overhead
// ---------------------------------------------------------------------------

const ACTIVE = 2
const FAILED = 3
async function settle(fiber, label) {
  for (let i = 0; i < 500; i++) {
    if (fiber.state === ACTIVE) return
    if (fiber.state === FAILED) throw new Error(`${label} fiber failed`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error(`${label} did not activate`)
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

class StubShell extends Service {
  constructor(ctx) {
    super(ctx, 'shell')
    this.responder = () => result()
  }
  resolve(request) { return { ...request } }
  async execute(spec) {
    const value = this.responder(spec)
    return { result: async () => value }
  }
}
class StubSystemPrompt extends Service {
  constructor(ctx) { super(ctx, 'systemPrompt') }
  section() { return () => {} }
}
class StubCommands extends Service {
  constructor(ctx) { super(ctx, 'commands') }
  register() { return () => {} }
}
class StubWorkingDirectory extends Service {
  constructor(ctx) { super(ctx, 'workingDirectory') }
  get(session) { return session.header.cwd }
}

const signal = new AbortController().signal

async function makePluginContext(pluginConfig) {
  const ctx = new Context()
  await settle(ctx.plugin(StubShell), 'shell')
  await settle(ctx.plugin(StubSystemPrompt), 'systemPrompt')
  await settle(ctx.plugin(StubCommands), 'commands')
  await settle(ctx.plugin(StubWorkingDirectory), 'workingDirectory')
  await settle(ctx.plugin(plugin, pluginConfig), 'verify-gate')
  return ctx
}

async function asyncBench(fn, iterations) {
  const samples = []
  for (let i = 0; i < iterations; i++) {
    const start = process.hrtime.bigint()
    await fn(i)
    samples.push(Number(process.hrtime.bigint() - start) / NS_PER_MS)
  }
  return stats(samples)
}

const hookConfig = {
  enabled: true,
  checks: [{ name: 'stub', command: 'stub-command' }],
  autoDetect: false,
  guidance: false,
  slashCommand: false,
}
const ctx = await makePluginContext(hookConfig)
const baseline = new Context()

const hookOut = {}
{
  const session = { id: 'bench-session', header: { cwd, delegationDepth: 0 } }
  const agent = { id: 'bench-session', session, steer() {}, whenIdle: async () => {} }
  const exec = { name: 'edit', arguments: {}, agent, callId: 'call', signal }
  const target = { displayPath: 'src/a.ts', targetKey: 'target' }

  // pre-execute: plugin maps exec -> session
  hookOut.preExecute = {
    bare: await asyncBench(() => baseline.waterfall('tools/pre-execute', { name: 'read', arguments: {}, agent, callId: 'c', signal }, async () => ({ kind: 'allow' })), 10000),
    plugin: await asyncBench(() => ctx.waterfall('tools/pre-execute', { name: 'read', arguments: {}, agent, callId: 'c', signal }, async () => ({ kind: 'allow' })), 10000),
  }
  // ensure the actor mapping exists for the fs-intent bench
  await ctx.waterfall('tools/pre-execute', exec, async () => ({ kind: 'allow' }))

  hookOut.editIntent = {
    bare: await asyncBench(() => baseline.waterfall('fs/edit-intent', target, exec, async () => ({ version: 'v' })), 10000),
    plugin: await asyncBench(() => ctx.waterfall('fs/edit-intent', target, exec, async () => ({ version: 'v' })), 10000),
  }
  hookOut.postExecuteReadOnlyBash = {
    bare: await asyncBench(() => baseline.waterfall('tools/post-execute', exec, result(), async () => ({ decision: 'accept' })), 2000),
    plugin: await asyncBench(() => ctx.waterfall('tools/post-execute', { ...exec, name: 'bash', arguments: { command: 'git status' } }, result(), async () => ({ decision: 'accept' })), 2000),
  }

  // No-op turn-stopping: the session has no pending changes.
  hookOut.turnStoppingNoop = {
    bare: await asyncBench(() => baseline.serial('agent/turn-stopping', { agent, turn: 1, signal }), 10000),
    plugin: await asyncBench(() => ctx.serial('agent/turn-stopping', { agent, turn: 1, signal }), 10000),
  }

  // Failing gate with an immediately-resolving stub shell.
  const shell = ctx.get('shell')
  shell.responder = () => result({ exitCode: 1, stderr: { text: 'stub failure', truncated: false } })
  let steered = 0
  const gateAgent = {
    id: 'bench-gate',
    session: { id: 'bench-gate', header: { cwd, delegationDepth: 0 } },
    steer() { steered += 1 },
  }
  const gateExec = { name: 'edit', arguments: {}, agent: gateAgent, callId: 'gc', signal }
  await ctx.waterfall('tools/pre-execute', gateExec, async () => ({ kind: 'allow' }))
  const gateTarget = { displayPath: 'src/b.ts', targetKey: 'bt' }
  let counter = 0
  hookOut.gateFailFast = await asyncBench(async () => {
    counter += 1
    await ctx.waterfall('fs/edit-intent', gateTarget, gateExec, async () => ({ version: 'v' }))
    await ctx.serial('agent/turn-stopping', { agent: gateAgent, turn: counter, signal })
  }, 1000)
  hookOut.gateFailFast.steered = steered
}

// ---------------------------------------------------------------------------
// 3. Real shell: raw command vs runOneCheck, and gate with a real failing check
// ---------------------------------------------------------------------------

const realCtx = new Context()
const subprocessModule = await import(pathToFileURL(path.join(installDir, '..', 'dsh-subprocess-local', 'lib', 'index.js')).href)
const bashModule = await import(pathToFileURL(path.join(installDir, '..', 'dsh-bash-local', 'lib', 'index.js')).href)
await settle(realCtx.plugin(subprocessModule.default ?? subprocessModule, {}), 'subprocess-local')
await settle(realCtx.plugin(bashModule.default ?? bashModule, {}), 'bash-local')
const realShell = realCtx.get('shell')

async function rawShell(request) {
  const spec = realShell.resolve(request)
  const execution = await realShell.execute(spec)
  return execution.result()
}

const realOut = {}
{
  for (let i = 0; i < 3; i++) await rawShell({ command: 'true', workdir: cwd, timeoutMs: 60000 })
  const rawSamples = []
  for (let i = 0; i < 30; i++) {
    const start = process.hrtime.bigint()
    await rawShell({ command: 'true', workdir: cwd, timeoutMs: 60000 })
    rawSamples.push(Number(process.hrtime.bigint() - start) / NS_PER_MS)
  }
  realOut.rawTrue = stats(rawSamples)

  const pluginSamples = []
  for (let i = 0; i < 30; i++) {
    const start = process.hrtime.bigint()
    const outcome = await runOneCheck({ name: 'true', command: 'true', workdir: cwd }, { shell: realShell, timeoutMs: 60000, signal })
    pluginSamples.push(Number(process.hrtime.bigint() - start) / NS_PER_MS)
    if (!outcome.ok) throw new Error(`runOneCheck failed: ${outcome.reason ?? outcome.output}`)
  }
  realOut.runOneCheckTrue = stats(pluginSamples)
  realOut.runOneCheckDeltaMeanMs = realOut.runOneCheckTrue.meanMs - realOut.rawTrue.meanMs

  // Gate with a real failing check through the real shell service.
  await settle(realCtx.plugin(plugin, {
    enabled: true,
    checks: [{ name: 'real-fail', command: "sh -c 'exit 1'" }],
    autoDetect: false,
    guidance: false,
    slashCommand: false,
  }), 'verify-gate real')
  const gateSession = { id: 'bench-real', header: { cwd, delegationDepth: 0 } }
  let steered = 0
  const gateAgent = { id: 'bench-real', session: gateSession, steer() { steered += 1 } }
  const gateExec = { name: 'edit', arguments: {}, agent: gateAgent, callId: 'rc', signal }
  await realCtx.waterfall('tools/pre-execute', gateExec, async () => ({ kind: 'allow' }))
  const gateTarget = { displayPath: 'src/c.ts', targetKey: 'ct' }
  const gateSamples = []
  for (let i = 1; i <= 10; i++) {
    await realCtx.waterfall('fs/edit-intent', gateTarget, gateExec, async () => ({ version: 'v' }))
    const start = process.hrtime.bigint()
    await realCtx.serial('agent/turn-stopping', { agent: gateAgent, turn: i, signal })
    gateSamples.push(Number(process.hrtime.bigint() - start) / NS_PER_MS)
  }
  realOut.gateRealFail = stats(gateSamples)
  realOut.gateRealFail.steered = steered
}

// ---------------------------------------------------------------------------
// 4. Static sizes
// ---------------------------------------------------------------------------

const defaultConfig = resolveConfig({})
const longOutput = 'x'.repeat(defaultConfig.maxOutputChars)
const maxNotice = buildGateNotice(
  [{ check: { name: 'typecheck', command: 'npm run typecheck' }, ok: false, unavailable: false, exitCode: 1, timedOut: false, aborted: false, durationMs: 1234, output: longOutput }],
  { attempt: 1, maxAttempts: 2, final: false, maxOutputChars: defaultConfig.maxOutputChars, source: 'project', slashCommand: true },
)
const sizes = {
  guidanceChars: GUIDANCE_TEXT.length,
  guidanceWords: GUIDANCE_TEXT.split(/\s+/).filter(Boolean).length,
  guidanceHeuristicTokensDs: Math.ceil(GUIDANCE_TEXT.length / 4),
  maxNoticeChars: maxNotice.length,
  maxNoticeOverheadChars: maxNotice.length - defaultConfig.maxOutputChars,
  maxNoticeHeuristicTokensDs: Math.ceil(maxNotice.length / 4),
  defaultMaxOutputChars: defaultConfig.maxOutputChars,
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

console.log('\n=== environment ===')
console.log(JSON.stringify({
  platform: process.platform,
  arch: process.arch,
  os: os.release(),
  cpu: os.cpus()[0]?.model,
  node: process.version,
  electron: process.versions.electron,
  dshProfile: process.env.DSH_PROFILE,
  dshVersion: process.env.DSH_VERSION,
}, null, 2))

console.log('\n=== classifier ===')
print('mixed mean per call (ns)', mixedNs)
print('complex p50 (ms)', classifierStats.p50Ms)
print('complex p95 (ms)', classifierStats.p95Ms)
print('complex mean (ms)', classifierStats.meanMs)

console.log('\n=== Cordis hook dispatch (ms per dispatch) ===')
for (const [name, pair] of Object.entries(hookOut)) {
  if (name === 'gateFailFast') {
    console.log(`${name}: mean=${pair.meanMs.toFixed(4)} p50=${pair.p50Ms.toFixed(4)} p95=${pair.p95Ms.toFixed(4)} steered=${pair.steered}`)
    continue
  }
  const delta = pair.plugin.meanMs - pair.bare.meanMs
  console.log(`${name}: bare mean=${pair.bare.meanMs.toFixed(4)} plugin mean=${pair.plugin.meanMs.toFixed(4)} p95=${pair.plugin.p95Ms.toFixed(4)} delta=${delta.toFixed(4)}`)
}

console.log('\n=== real shell (ms) ===')
console.log('raw true:', JSON.stringify(realOut.rawTrue))
console.log('runOneCheck true:', JSON.stringify(realOut.runOneCheckTrue))
console.log('runOneCheck - raw mean:', realOut.runOneCheckDeltaMeanMs.toFixed(3))
console.log('gate real fail:', JSON.stringify(realOut.gateRealFail))

console.log('\n=== static sizes ===')
console.log(JSON.stringify(sizes, null, 2))

console.log('\n=== raw json ===')
console.log(JSON.stringify({ hookOut, realOut, sizes }, null, 2))

cleanup()
