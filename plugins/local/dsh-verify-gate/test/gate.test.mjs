import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { abortSignal, createAgent, createFakeCtx, createFakeShell, editExec, runResult } from './harness.mjs'

const cwd = mkdtempSync(path.join(tmpdir(), 'verify-gate-gate-'))
test.after(() => rmSync(cwd, { recursive: true, force: true }))

function baseConfig(overrides = {}) {
  return {
    enabled: true,
    checks: [{ name: 'lint', command: 'lint-cmd' }],
    autoDetect: false,
    guidance: false,
    slashCommand: false,
    ...overrides,
  }
}

async function markEdit(ctx, agent) {
  const exec = editExec(agent)
  await ctx.fireWaterfall('tools/pre-execute', exec, async () => ({ kind: 'allow' }))
  await ctx.fireWaterfall('fs/edit-intent', { displayPath: 'src/a.ts', targetKey: 't1' }, exec, async () => ({ version: 'v2' }))
  return exec
}

async function markPathEdit(ctx, agent, displayPath) {
  const exec = editExec(agent)
  await ctx.fireWaterfall('tools/pre-execute', exec, async () => ({ kind: 'allow' }))
  await ctx.fireWaterfall('fs/edit-intent', { displayPath, targetKey: displayPath }, exec, async () => ({ version: 'v2' }))
  return exec
}

test('a changed turn runs the check and steers with bounded diagnostics; a later pass allows the turn to finish', async () => {
  let failing = true
  const shell = createFakeShell(() => failing
    ? runResult({ exitCode: 1, stderr: 'AssertionError: boom' })
    : runResult({ exitCode: 0 }))
  const ctx = createFakeCtx({ shell })
  apply(ctx, baseConfig())
  const { agent, steered } = createAgent({ cwd })
  await markEdit(ctx, agent)
  await ctx.fireSerial('agent/turn-stopping', { agent, turn: 1, signal: abortSignal() })
  assert.equal(shell.commands().length, 1)
  const request = shell.calls[0].request
  assert.equal(request.command, 'lint-cmd')
  assert.equal(request.workdir, cwd)
  assert.equal(request.timeoutMs, 120000)
  assert.equal(steered.length, 1)
  const [message] = steered
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'verify-gate')
  assert.equal(message.source.form, 'notice')
  assert.match(message.content[0].text, /\[verify-gate\] Automatic verification failed \(attempt 1 of 2\)/)
  assert.match(message.content[0].text, /AssertionError: boom/)
  assert.match(message.content[0].text, /source: plugin config/)
  assert.match(message.content[0].text, /Fix the failures above/)

  failing = false
  await markEdit(ctx, agent)
  await ctx.fireSerial('agent/turn-stopping', { agent, turn: 1, signal: abortSignal() })
  assert.equal(shell.commands().length, 2)
  assert.equal(steered.length, 1)

  await ctx.fireSerial('agent/turn-stopping', { agent, turn: 1, signal: abortSignal() })
  assert.equal(shell.commands().length, 2)
  assert.equal(steered.length, 1)
})

test('maxAttempts exhaustion asks for a report and stops retrying in that turn', async () => {
  const shell = createFakeShell(() => runResult({ exitCode: 2, stdout: 'error: still broken' }))
  const ctx = createFakeCtx({ shell })
  apply(ctx, baseConfig({ maxAttempts: 2 }))
  const { agent, steered } = createAgent({ cwd })

  await markEdit(ctx, agent)
  await ctx.fireSerial('agent/turn-stopping', { agent, turn: 1, signal: abortSignal() })
  assert.equal(steered.length, 1)
  assert.match(steered[0].content[0].text, /Fix the failures above/)

  await markEdit(ctx, agent)
  await ctx.fireSerial('agent/turn-stopping', { agent, turn: 1, signal: abortSignal() })
  assert.equal(steered.length, 2)
  assert.match(steered[1].content[0].text, /No further automatic retry is allowed this turn/)
  assert.match(steered[1].content[0].text, /Report the remaining failures to the user/)
  assert.equal(steered[1].source.summary, 'Verification failed (limit reached): 1 check')

  await markEdit(ctx, agent)
  await ctx.fireSerial('agent/turn-stopping', { agent, turn: 1, signal: abortSignal() })
  assert.equal(shell.commands().length, 2)
  assert.equal(steered.length, 2)

  await markEdit(ctx, agent)
  await ctx.fireSerial('agent/turn-stopping', { agent, turn: 2, signal: abortSignal() })
  assert.equal(shell.commands().length, 3)
  assert.equal(steered.length, 3)
})

test('a turn without changes does not run checks', async () => {
  const shell = createFakeShell(() => runResult({ exitCode: 0 }))
  const ctx = createFakeCtx({ shell })
  apply(ctx, baseConfig())
  const { agent, steered } = createAgent({ cwd })
  await ctx.fireSerial('agent/turn-stopping', { agent, turn: 1, signal: abortSignal() })
  assert.equal(shell.commands().length, 0)
  assert.equal(steered.length, 0)
})

test('read-only bash calls are not changes; mutating commands are', async () => {
  const shell = createFakeShell(() => runResult({ exitCode: 0 }))
  const ctx = createFakeCtx({ shell })
  apply(ctx, baseConfig())
  const { agent } = createAgent({ cwd })

  const exec = { name: 'bash', arguments: { command: 'git status' }, agent, callId: 'c1', signal: abortSignal() }
  await ctx.fireWaterfall('tools/post-execute', exec, runResult({ exitCode: 0 }), async () => ({ decision: 'accept' }))
  await ctx.fireSerial('agent/turn-stopping', { agent, turn: 1, signal: abortSignal() })
  assert.equal(shell.commands().length, 0)

  const mutating = { name: 'bash', arguments: { command: 'npm install' }, agent, callId: 'c2', signal: abortSignal() }
  await ctx.fireWaterfall('tools/post-execute', mutating, runResult({ exitCode: 0 }), async () => ({ decision: 'accept' }))
  await ctx.fireSerial('agent/turn-stopping', { agent, turn: 1, signal: abortSignal() })
  assert.equal(shell.commands().length, 1)

  const pwsh = { name: 'pwsh', arguments: { command: 'Get-ChildItem' }, agent, callId: 'c3', signal: abortSignal() }
  await ctx.fireWaterfall('tools/post-execute', pwsh, runResult({ exitCode: 0 }), async () => ({ decision: 'accept' }))
  await ctx.fireSerial('agent/turn-stopping', { agent, turn: 1, signal: abortSignal() })
  assert.equal(shell.commands().length, 2)
})

test('unavailable checks are skipped without steering', async () => {
  const shell = createFakeShell(() => runResult({ exitCode: 127, stderr: 'sh: 1: lint-cmd: not found' }))
  const ctx = createFakeCtx({ shell })
  apply(ctx, baseConfig())
  const { agent, steered } = createAgent({ cwd })
  await markEdit(ctx, agent)
  await ctx.fireSerial('agent/turn-stopping', { agent, turn: 1, signal: abortSignal() })
  assert.equal(shell.commands().length, 1)
  assert.equal(steered.length, 0)
})

test('subagent sessions are gated or skipped according to the subagents option', async () => {
  for (const subagents of [false, true]) {
    const shell = createFakeShell(() => runResult({ exitCode: 0 }))
    const ctx = createFakeCtx({ shell })
    apply(ctx, baseConfig({ subagents }))
    const { agent } = createAgent({ cwd, delegationDepth: 1 })
    await markEdit(ctx, agent)
    await ctx.fireSerial('agent/turn-stopping', { agent, turn: 1, signal: abortSignal() })
    assert.equal(shell.commands().length, subagents ? 1 : 0)
  }
})

test('an aborted turn does not run checks', async () => {
  const shell = createFakeShell(() => runResult({ exitCode: 0 }))
  const ctx = createFakeCtx({ shell })
  apply(ctx, baseConfig())
  const { agent, steered } = createAgent({ cwd })
  await markEdit(ctx, agent)
  const controller = new AbortController()
  controller.abort()
  await ctx.fireSerial('agent/turn-stopping', { agent, turn: 1, signal: controller.signal })
  assert.equal(shell.commands().length, 0)
  assert.equal(steered.length, 0)
})

test('disabled config installs no listeners', () => {
  const ctx = createFakeCtx({})
  apply(ctx, baseConfig({ enabled: false }))
  assert.equal(ctx.listeners.size, 0)
})

test('guidance section and /verify command are registered through ctx.inject', async () => {
  const sections = []
  const commands = []
  let fail = false
  const shell = createFakeShell(() => fail
    ? runResult({ exitCode: 1, stdout: 'one failure' })
    : runResult({ exitCode: 0 }))
  const services = {
    shell,
    systemPrompt: {
      section(definition) {
        sections.push(definition)
        return () => {}
      },
    },
    commands: {
      register(definition) {
        commands.push(definition)
        return () => {}
      },
    },
  }
  const ctx = createFakeCtx(services)
  apply(ctx, baseConfig({ guidance: true, slashCommand: true }))
  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, 'verify-gate:guidance')
  assert.match(sections[0].text, /verify-gate/)
  assert.equal(commands.length, 1)
  assert.equal(commands[0].name, 'verify')
  assert.equal(typeof commands[0].handler, 'function')

  const { agent } = createAgent({ cwd })
  const invocation = { agent, rawInput: '', attachments: [], commandId: 'cmd-1', signal: abortSignal() }
  const emptyStatus = await commands[0].handler({ ...invocation, rawInput: ' status' })
  assert.equal(emptyStatus.kind, 'success')
  assert.match(emptyStatus.text, /No verification has run/)
  const passed = await commands[0].handler(invocation)
  assert.equal(passed.kind, 'success')
  assert.match(passed.text, /Verification passed/)
  const passedStatus = await commands[0].handler({ ...invocation, rawInput: ' status' })
  assert.equal(passedStatus.kind, 'success')
  assert.match(passedStatus.text, /Last verification: passed \(1 passed, 0 failed, 0 skipped\)/)

  fail = true
  const failed = await commands[0].handler(invocation)
  assert.equal(failed.kind, 'error')
  assert.match(failed.text, /Verification failed/)
  assert.match(failed.text, /one failure/)
  const failedStatus = await commands[0].handler({ ...invocation, rawInput: ' status' })
  assert.equal(failedStatus.kind, 'error')
  assert.match(failedStatus.text, /Last verification: failed \(0 passed, 1 failed, 0 skipped\)/)
})

test('the working-directory service overrides the session header cwd', async () => {
  const actual = mkdtempSync(path.join(tmpdir(), 'verify-gate-wd-'))
  try {
    const shell = createFakeShell(() => runResult({ exitCode: 0 }))
    const ctx = createFakeCtx({
      shell,
      workingDirectory: { get: () => actual },
    })
    apply(ctx, baseConfig())
    const { agent } = createAgent({ cwd: '/does/not/exist' })
    await markEdit(ctx, agent)
    await ctx.fireSerial('agent/turn-stopping', { agent, turn: 1, signal: abortSignal() })
    assert.equal(shell.calls[0].request.workdir, actual)
  } finally {
    rmSync(actual, { recursive: true, force: true })
  }
})

test('workspace/changes events trigger the gate without fs intents', async () => {
  const summary = {
    turn: 1,
    cwd,
    files: [{ path: 'src/a.ts', display: 'src/a.ts', added: 1, deleted: 0 }],
    total: 1,
    added: 1,
    deleted: 0,
  }
  const shell = createFakeShell(() => runResult({ exitCode: 1, stderr: 'workspace failure' }))
  const ctx = createFakeCtx({
    shell,
    workspaceChanges: { summary: () => summary },
  })
  apply(ctx, baseConfig({ checks: [{ name: 'workspace check', command: 'workspace-cmd', files: ['src/**/*.ts'] }] }))
  const { agent, session, steered } = createAgent({ cwd })
  await ctx.fireSerial('session/event', session, { type: 'workspace/changes', seq: 9, data: { turn: 1 } })
  await ctx.fireSerial('agent/turn-stopping', { agent, turn: 1, signal: abortSignal() })
  assert.equal(shell.commands().length, 1)
  assert.equal(steered.length, 1)
  assert.match(steered[0].content[0].text, /workspace failure/)
})

test('an empty workspace/changes summary does not run checks', async () => {
  const summary = { turn: 1, cwd, files: [], total: 0, added: 0, deleted: 0 }
  const shell = createFakeShell(() => runResult({ exitCode: 0 }))
  const ctx = createFakeCtx({ shell, workspaceChanges: { summary: () => summary } })
  apply(ctx, baseConfig())
  const { agent, session } = createAgent({ cwd })
  await ctx.fireSerial('session/event', session, { type: 'workspace/changes', seq: 10, data: { turn: 1 } })
  await ctx.fireSerial('agent/turn-stopping', { agent, turn: 1, signal: abortSignal() })
  assert.equal(shell.commands().length, 0)
})

test('per-check files globs select checks by changed path', async () => {
  const shell = createFakeShell(() => runResult({ exitCode: 0 }))
  const ctx = createFakeCtx({ shell })
  apply(ctx, baseConfig({
    checks: [
      { name: 'ts', command: 'ts-cmd', files: ['src/**/*.ts'] },
      { name: 'py', command: 'py-cmd', files: ['**/*.py'] },
    ],
  }))

  const first = createAgent({ id: 'filter-ts', cwd })
  await markPathEdit(ctx, first.agent, 'src/a.ts')
  await ctx.fireSerial('agent/turn-stopping', { agent: first.agent, turn: 1, signal: abortSignal() })
  assert.deepEqual(shell.commands(), ['ts-cmd'])

  const second = createAgent({ id: 'filter-doc', cwd })
  await markPathEdit(ctx, second.agent, 'docs/readme.md')
  await ctx.fireSerial('agent/turn-stopping', { agent: second.agent, turn: 1, signal: abortSignal() })
  assert.deepEqual(shell.commands(), ['ts-cmd'])

  const third = createAgent({ id: 'filter-py', cwd })
  await markPathEdit(ctx, third.agent, 'pkg/tool.py')
  await ctx.fireSerial('agent/turn-stopping', { agent: third.agent, turn: 1, signal: abortSignal() })
  assert.deepEqual(shell.commands(), ['ts-cmd', 'py-cmd'])
})

test('a check command already run successfully through bash is not repeated', async () => {
  const shell = createFakeShell(() => runResult({ exitCode: 0 }))
  const ctx = createFakeCtx({ shell })
  apply(ctx, baseConfig({ checks: [{ name: 'unit', command: 'npm test' }] }))
  const { agent, steered } = createAgent({ cwd })
  const exec = {
    name: 'bash',
    arguments: { command: 'npm test' },
    agent,
    callId: 'bash-1',
    signal: abortSignal(),
  }
  await ctx.fireWaterfall('tools/post-execute', exec, {
    isError: false,
    value: { kind: 'foreground', cwd, exitCode: 0 },
    content: [],
  }, async () => ({ kind: 'accept' }))
  await ctx.fireSerial('agent/turn-stopping', { agent, turn: 1, signal: abortSignal() })
  assert.equal(shell.commands().length, 0)
  assert.equal(steered.length, 0)

  await markEdit(ctx, agent)
  await ctx.fireSerial('agent/turn-stopping', { agent, turn: 1, signal: abortSignal() })
  assert.equal(shell.commands().length, 1)
})

test('verification results become durable session events and drive the verifyGate projection', async () => {
  let definition
  const sessionProjections = {
    async register(candidate) {
      definition = candidate
      return { async dispose() {} }
    },
  }
  const shell = createFakeShell(() => runResult({ exitCode: 0 }))
  const ctx = createFakeCtx({ shell, sessionProjections })
  apply(ctx, baseConfig())
  await Promise.resolve()
  assert.equal(definition.key, 'verifyGate')
  assert.equal(definition.apply(null, { type: 'turn/start' }), null)
  const { agent, session } = createAgent({ cwd })
  await markEdit(ctx, agent)
  await ctx.fireSerial('agent/turn-stopping', { agent, turn: 1, signal: abortSignal() })
  const event = session.events.find(entry => entry.type === 'verify-gate/result')
  assert.ok(event)
  assert.equal(event.data.status, 'passed')
  assert.equal(event.data.source, 'gate')
  assert.equal(event.data.passed, 1)
  assert.equal(event.data.attempt, 1)
  assert.equal(event.data.turn, 1)
  assert.deepEqual(definition.apply(null, { type: 'verify-gate/result', data: event.data }), event.data)
  assert.equal(definition.wire.view(event.data), event.data)
  assert.equal(definition.stateSchema.parse(event.data), event.data)
  assert.equal(definition.apply(event.data, { type: 'session/title', data: {} }), event.data)
  assert.equal(definition.apply(event.data, { type: 'turn/start', data: { turn: 2 } }), null)
})
