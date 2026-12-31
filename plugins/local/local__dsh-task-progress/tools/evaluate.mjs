#!/usr/bin/env node
/**
 * Contract verifier for the task-progress bundle.
 *
 * No numeric quality score: every check is mechanical and either passes or
 * fails. Behaviour checks execute the real `client.js` through the shared
 * test harness; the installed DSH `app.asar` sources are read statically for
 * the host/client contract; the full test suite runs as the last check.
 *
 *   node tools/evaluate.mjs           # print checks, exit 1 on any failure
 *   node tools/evaluate.mjs --json    # machine-readable report
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDocument, createStorage, loadModule, mount, pure, session, SOURCE } from '../test/harness.mjs'
import { verifyDshContract } from './dsh-contract.mjs'
import * as taskProgressHost from '../index.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const json = process.argv.includes('--json')
const read = (path) => readFileSync(join(ROOT, path), 'utf8')
const PKG = JSON.parse(read('package.json'))

const results = []
function check(name, fn) {
  try {
    fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}

function withClock(start, fn) {
  const realNow = Date.now
  let now = start
  Date.now = () => now
  try {
    return fn(() => now, (next) => { now = next })
  } finally {
    Date.now = realNow
  }
}

function textOf(value) {
  if (value === null || value === undefined || value === false) return ''
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  if (Array.isArray(value)) return value.map(textOf).join('')
  if (value.props !== undefined) return textOf(value.props.children)
  return ''
}

function labelOf(node) {
  if (node === null || node === undefined) return null
  const children = node.props?.children
  if (!Array.isArray(children)) return textOf(children)
  return textOf(children[children.length - 1])
}

function setup(flags = { running: false }, options = {}) {
  const state = {
    todos: options.todos ?? null,
    status: options.status ?? new Map(),
    turnProjection: options.turnProjection,
  }
  const props = {
    useSession: session(flags),
    useProjection: (key) => {
      if (key === 'todos') return state.todos
      if (key === 'taskProgressTurn') return state.turnProjection
      return undefined
    },
    useSessionStatus: (selector) => selector(state.status),
    sessionId: options.sessionId ?? 's1',
    t: options.t,
  }
  return {
    props,
    state,
    setFlags(next) { props.useSession = session(next) },
    setTodos(value) { state.todos = value },
    setStatus(value) { state.status = value },
    setTurnProjection(value) { state.turnProjection = value },
  }
}

function seedHistory(storage, data) {
  storage.setItem('dsh-task-progress.eta.v2', JSON.stringify({
    version: 2,
    global: data.global ?? [],
    sessions: data.sessions ?? {},
  }))
}

const todo = (content, status) => ({ content, status })
const turnProjection = (running, endedCount, lastKind) => ({
  running,
  turn: endedCount + 1,
  startedAt: null,
  endedCount,
  lastKind,
  lastEndedAt: null,
})

/* Static contract ------------------------------------------------------- */
check('installed DSH 0.4.0-rc.2 client/host sources match the required contract', () => {
  const result = verifyDshContract()
  assert.ok(result.checks.length >= 40, `only ${result.checks.length} contract checks ran`)
})

check('package.json metadata and version 0.6.1', () => {
  assert.equal(PKG.name, '@local/dsh-task-progress')
  assert.equal(PKG.version, '0.6.1')
  assert.equal(PKG.type, 'module')
  assert.equal(PKG.engines?.dsh, '^0.3.0-rc.2 || ^0.4.0-rc.1')
  assert.equal(PKG.scripts?.test, 'node --test "test/*.test.mjs"')
  assert.equal(PKG.scripts?.verify, 'node tools/evaluate.mjs')
  assert.equal(PKG.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(PKG.dsh?.client?.platform, 'web')
  assert.equal(PKG.dsh?.client?.immediately, true)
})

check('client module and host projection declare the 0.4.0-rc.2 contract services', () => {
  const entry = loadModule()
  assert.equal(entry.id, PKG.name)
  const module = entry.factory(() => ({
    createElement: () => null,
    useEffect: () => {},
    useRef: () => ({}),
    useState: () => [0, () => {}],
  }))
  assert.deepEqual(module.inject, ['slots', 'locale', 'sessions', 'uiSession'])
  assert.equal(module.__test.VERSION, PKG.version)
  assert.equal(module.__test.PROJECTION_KEY, 'taskProgressTurn')
  const host = read('index.js')
  assert.match(host, /export const inject = \['sessionProjections'\]/)
  assert.match(host, /ctx\.sessionProjections\.register/)
  for (const pkg of [
    '@deepseek-ai/dsh-api-session-controller',
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-conversation',
    '@deepseek-ai/dsh-client-ui-renderer',
    '@deepseek-ai/dsh-client-ui-session',
    '@deepseek-ai/dsh-client-ui-session-status',
  ]) {
    assert.ok(PKG.dsh.client.inject.includes(pkg), `dsh.client.inject misses ${pkg}`)
  }
})

check('exports, files, locale and cordis patch resolve', () => {
  for (const key of ['.', './client', './cordis.patch.yml', './icon', './package.json']) {
    const target = PKG.exports?.[key]
    assert.equal(typeof target, 'string', `missing export ${key}`)
    assert.ok(existsSync(join(ROOT, target)), `export ${key} -> ${target} is missing`)
  }
  for (const file of ['index.js', 'client.js', 'README.md', 'CHANGELOG.md', 'docs/DETAIL.md', 'docs/DETAIL.en.md', 'test', 'tools']) {
    assert.ok(existsSync(join(ROOT, file)), `files entry missing: ${file}`)
    assert.ok(
      PKG.files.some((entry) => entry === file || file.startsWith(`${entry}/`)),
      `package files misses ${file}`,
    )
  }
  assert.match(read('cordis.patch.yml'), /@local\/dsh-task-progress/)
  assert.match(SOURCE, /id: '@local\/dsh-task-progress'/)
  assert.match(read('CHANGELOG.md'), /^# Changelog\n\n## 0\.6\.1/m)
  for (const locale of ['zh', 'en']) {
    const meta = JSON.parse(read(`locale/${locale}.json`)).meta
    assert.equal(typeof meta.title, 'string')
    assert.equal(typeof meta.description, 'string')
    assert.ok(existsSync(join(ROOT, meta.detail)), `locale/${locale}.json detail is missing`)
    assert.equal(/已用时|elapsed|average turn|约/.test(meta.description), false, `locale/${locale}.json should describe time prediction`)
  }
})

check('dictionaries cover the same keys and prediction copy exists', () => {
  const view = mount({ useSession: () => false, useProjection: () => undefined, sessionId: 's1' })
  const { zh, en } = view.dictionaries[0].dict
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  for (const key of [
    'progress.learning', 'progress.time', 'progress.timeUnknown', 'progress.overrun',
    'progress.range', 'progress.cancelled', 'progress.blockedEnded', 'progress.ended',
  ]) {
    assert.ok(key in zh && key in en, `missing dictionary key ${key}`)
  }
  for (const stale of [
    'progress.approx', 'progress.eta', 'progress.stalled', 'progress.finishing',
    'progress.percent', 'progress.working', 'progress.elapsed',
  ]) {
    assert.equal(stale in zh, false, `stale key ${stale}`)
  }
  view.dispose()
})

check('no fake 99% cap, fixed 15-minute budget or content-bearing storage', () => {
  for (const forbidden of [
    'localStorage.setItem(\'dsh-task-progress.eta.v1',
    'TOOL_TIMEOUT_BUDGET', 'ETA_SLOW_FACTOR', 'STALL_FACTOR', 'RUNNING_CAP',
    'progress.approx', 'progress.stalled', 'progress.finishing',
  ]) {
    assert.equal(SOURCE.includes(forbidden), false, `forbidden token: ${forbidden}`)
  }
  assert.equal(SOURCE.includes('已用时'), false)
})

/* Behaviour ------------------------------------------------------------- */
check('cold start shows learning with sample progress and no elapsed label', () => {
  const { props, setFlags } = setup()
  const view = mount(props)
  view.settle()
  setFlags({ running: true })
  const node = view.settle()
  assert.equal(node.props.className, 'dsh-rp is-learning is-indeterminate')
  assert.equal(labelOf(node), '预计耗时学习中 · 样本 0/3')
  assert.equal(node.props['aria-valuenow'], undefined)
  view.dispose()
})

check('successful turns are learned per session + globally and yield total + remaining', () => {
  withClock(1_000_000, (now, setNow) => {
    const storage = createStorage()
    const { props, setFlags } = setup()
    const view = mount(props, createDocument(), { storage })
    view.settle()
    for (const duration of [10_000, 20_000, 30_000]) {
      setFlags({ running: true })
      view.settle()
      setNow(now() + duration)
      view.fireIntervals()
      view.settle()
      setFlags({ running: false })
      view.settle()
    }
    const stored = JSON.parse(storage.data.get('dsh-task-progress.eta.v2'))
    assert.deepEqual(stored.global, [10_000, 20_000, 30_000])
    assert.deepEqual(stored.sessions.s1, [10_000, 20_000, 30_000])
    setFlags({ running: true })
    const node = view.settle()
    assert.equal(node.props.className, 'dsh-rp is-predicting is-indeterminate')
    assert.match(labelOf(node), /^预计 0:20 · 剩余 0:20 · 常见 \d+:\d+–\d+:\d+ · 本会话 3 样本$/)
    view.dispose()
  })
})

check('waiting freezes remaining and subtracts wait time from the learned sample', () => {
  withClock(3_000_000, (now, setNow) => {
    const storage = createStorage()
    seedHistory(storage, { global: [20_000, 20_000, 20_000], sessions: { s1: [20_000, 20_000, 20_000] } })
    const { props, setFlags, setStatus } = setup()
    const view = mount(props, createDocument(), { storage })
    view.settle()
    setFlags({ running: true })
    view.settle()
    setNow(now() + 5_000)
    view.fireIntervals()
    assert.match(labelOf(view.settle()), /^预计 0:20 · 剩余 0:15/)
    setStatus(new Map([['s1', {
      pendingInteraction: { kind: 'approval', key: 'approval:1', displayReason: { en: 'Approve?' } },
    }]]))
    assert.match(labelOf(view.settle()), /^等待你确认 · 预计 0:20 · 剩余 0:15/)
    setNow(now() + 30_000)
    assert.match(labelOf(view.settle()), /^等待你确认 · 预计 0:20 · 剩余 0:15/)
    setStatus(new Map())
    view.settle()
    setNow(now() + 5_000)
    view.fireIntervals()
    assert.match(labelOf(view.settle()), /^预计 0:20 · 剩余 0:10/)
    setFlags({ running: false })
    view.settle()
    const stored = JSON.parse(storage.data.get('dsh-task-progress.eta.v2'))
    assert.equal(stored.global[stored.global.length - 1], 10_000)
    view.dispose()
  })
})

check('failed and aborted turns are excluded; completed outcome is learned', () => {
  withClock(4_000_000, (now, setNow) => {
    const storage = createStorage()
    const { props, setFlags, setTurnProjection } = setup()
    const view = mount(props, createDocument(), { storage })
    view.settle()
    // local error exclusion (no host outcome in this host)
    setFlags({ running: true })
    view.settle()
    setNow(now() + 10_000)
    setFlags({ running: false, lastAgentError: 'boom' })
    assert.equal(view.settle().props.className, 'dsh-rp is-failed is-indeterminate')
    assert.equal(storage.data.has('dsh-task-progress.eta.v2'), false)
    view.dispose()

    const storage2 = createStorage()
    const second = setup()
    const view2 = mount(second.props, createDocument(), { storage: storage2 })
    view2.settle()
    second.setTurnProjection({ running: true, turn: 1, startedAt: now(), endedCount: 0, lastKind: null, lastEndedAt: null })
    second.setFlags({ running: true })
    view2.settle()
    setNow(now() + 10_000)
    second.setTurnProjection({ running: false, turn: 1, startedAt: null, endedCount: 1, lastKind: 'aborted', lastEndedAt: now() })
    second.setFlags({ running: false })
    view2.settle()
    assert.equal(storage2.data.has('dsh-task-progress.eta.v2'), false)
    second.setTurnProjection({ running: true, turn: 2, startedAt: now(), endedCount: 1, lastKind: 'aborted', lastEndedAt: null })
    second.setFlags({ running: true })
    view2.settle()
    setNow(now() + 12_000)
    second.setTurnProjection({ running: false, turn: 2, startedAt: null, endedCount: 2, lastKind: 'completed', lastEndedAt: now() })
    second.setFlags({ running: false })
    view2.settle()
    assert.deepEqual(JSON.parse(storage2.data.get('dsh-task-progress.eta.v2')).global, [12_000])
    view2.dispose()
  })
})

check('todos stay secondary while the main label predicts time', () => {
  withClock(5_000_000, () => {
    const storage = createStorage()
    seedHistory(storage, { global: [20_000, 20_000, 20_000], sessions: { s1: [20_000, 20_000, 20_000] } })
    const { props, setFlags, setTodos } = setup()
    const view = mount(props, createDocument(), { storage })
    view.settle()
    setFlags({ running: true })
    view.settle()
    setTodos([todo('a', 'completed'), todo('b', 'completed'), todo('c', 'in_progress'), todo('d', 'pending')])
    const node = view.settle()
    assert.equal(node.props.className, 'dsh-rp is-predicting')
    assert.equal(node.props['aria-valuenow'], 50)
    assert.match(labelOf(node), /^预计 0:20 · 剩余 0:20 · .*2\/4 · 进行中 1$/)
    view.dispose()
  })
})

check('overrun state shows 比预计更久 with an updated range', () => {
  withClock(6_000_000, (now, setNow) => {
    const storage = createStorage()
    seedHistory(storage, { global: [20_000, 20_000, 20_000], sessions: { s1: [20_000, 20_000, 20_000] } })
    const { props, setFlags } = setup()
    const view = mount(props, createDocument(), { storage })
    view.settle()
    setFlags({ running: true })
    view.settle()
    setNow(now() + 25_000)
    view.fireIntervals()
    const node = view.settle()
    assert.equal(node.props.className, 'dsh-rp is-overrun is-indeterminate')
    assert.match(labelOf(node), /^比预计更久 · 预计还需 \d+:\d+–\d+:\d+ · 预计总 \d+:\d+–\d+:\d+ · 本会话 3 样本$/)
    view.dispose()
  })
})

check('legacy eta.v1 migration and persistence across mounts', () => {
  const storage = createStorage({
    'dsh-task-progress.eta.v1': JSON.stringify({
      '*': { avg: 120_000, slow: 180_000 },
      s1: { avg: 90_000, slow: 120_000 },
    }),
  })
  const { props, setFlags } = setup()
  const view = mount(props, createDocument(), { storage })
  view.settle()
  setFlags({ running: true })
  assert.match(labelOf(view.settle()), /样本 1\/3/)
  assert.equal(storage.data.has('dsh-task-progress.eta.v1'), false)
  const stored = JSON.parse(storage.data.get('dsh-task-progress.eta.v2'))
  assert.deepEqual(stored.global, [120_000])
  assert.deepEqual(stored.sessions.s1, [90_000])
  view.dispose()
})

check('learned storage is numeric-only and bounded', () => {
  withClock(7_000_000, (now, setNow) => {
    const storage = createStorage()
    const { props, setFlags, setTodos } = setup()
    const view = mount(props, createDocument(), { storage })
    view.settle()
    setFlags({ running: true })
    view.settle()
    setTodos([todo('PRIVATE-CONTENT', 'in_progress')])
    view.settle()
    setNow(now() + 3_000)
    setFlags({ running: false })
    view.settle()
    const raw = storage.data.get('dsh-task-progress.eta.v2')
    assert.equal(raw.includes('PRIVATE-CONTENT'), false)
    const stored = JSON.parse(raw)
    assert.deepEqual(Object.keys(stored).sort(), ['global', 'sessions', 'version'])
    const api = view.module.__test
    for (let i = 0; i < 200; i += 1) api.history.add('s1', 1000 + i)
    assert.ok(api.history.snapshot().global.length <= api.GLOBAL_SAMPLE_LIMIT)
    assert.ok(api.history.snapshot().sessions.s1.length <= api.SESSION_SAMPLE_LIMIT)
    view.dispose()
  })
})

check('host terminal outcomes are distinct: completed/error/aborted/blocked/other', () => {
  withClock(20_000_000, (now, setNow) => {
    const cases = [
      ['aborted', '已取消', 'is-cancelled'],
      ['blocked', '已停止 · 等待受限', 'is-stopped'],
      ['error', '出错', 'is-failed'],
      ['max-tokens', '已结束', 'is-ended'],
      ['interrupted', '已结束', 'is-ended'],
    ]
    for (const [lastKind, label, stateClass] of cases) {
      const storage = createStorage()
      const ctx = setup()
      const view = mount(ctx.props, createDocument(), { storage })
      view.settle()
      ctx.setTurnProjection(turnProjection(true, 0, null))
      ctx.setFlags({ running: true })
      view.settle()
      setNow(now() + 1_000)
      view.fireIntervals()
      ctx.setTurnProjection(turnProjection(false, 1, lastKind))
      ctx.setFlags({ running: false })
      const node = view.settle()
      assert.ok(node.props.className.includes(stateClass), `${lastKind}: ${node.props.className}`)
      assert.equal(node.props.className.includes('is-done'), false, `${lastKind} must not look done`)
      assert.equal(labelOf(node), label, lastKind)
      assert.equal(node.props['aria-live'], 'polite')
      assert.equal(node.props['aria-valuenow'], undefined, lastKind)
      assert.equal(storage.data.has('dsh-task-progress.eta.v2'), false, `${lastKind} must not be learned`)
      view.dispose()
    }
  })
})

check('host completed outcome overrides a local error for display and learning', () => {
  withClock(21_000_000, (now, setNow) => {
    const storage = createStorage()
    const ctx = setup({ running: false, lastAgentError: null })
    const view = mount(ctx.props, createDocument(), { storage })
    view.settle()
    ctx.setTurnProjection(turnProjection(true, 0, null))
    ctx.setFlags({ running: true })
    view.settle()
    setNow(now() + 5_000)
    view.fireIntervals()
    ctx.setTurnProjection(turnProjection(false, 1, 'completed'))
    ctx.setFlags({ running: false, lastAgentError: 'local boom' })
    const node = view.settle()
    assert.equal(node.props.className, 'dsh-rp is-done')
    assert.equal(labelOf(node), '完成')
    assert.deepEqual(JSON.parse(storage.data.get('dsh-task-progress.eta.v2')).global, [5_000])
    view.dispose()
  })
})

check('coalesced endedCount jumps do not learn while terminal copy stays neutral/latest', () => {
  withClock(22_000_000, (now, setNow) => {
    const storage = createStorage()
    const ctx = setup()
    const view = mount(ctx.props, createDocument(), { storage })
    view.settle()
    ctx.setTurnProjection(turnProjection(true, 0, null))
    ctx.setFlags({ running: true })
    view.settle()
    setNow(now() + 7_000)
    view.fireIntervals()
    ctx.setTurnProjection(turnProjection(false, 3, 'completed'))
    ctx.setFlags({ running: false })
    const node = view.settle()
    assert.equal(node.props.className, 'dsh-rp is-done')
    assert.equal(node.props.className.includes('is-failed'), false)
    assert.equal(storage.data.has('dsh-task-progress.eta.v2'), false)
    view.dispose()
  })
})

check('subagent sessions never enter global/session prediction history', () => {
  withClock(23_000_000, (now, setNow) => {
    const storage = createStorage()
    const { props } = setup({ running: false })
    const view = mount(props, createDocument(), {
      sessionsById: { s1: { running: false }, s2: { running: false, origin: 'subagent' } },
      storage,
    })
    view.settle()
    const values = (running, endedCount, lastKind) => ({
      taskProgressTurn: turnProjection(running, endedCount, lastKind),
    })
    view.setSessions({
      s1: { running: false },
      s2: { running: true, origin: 'subagent', projectionValues: values(true, 0, null) },
    })
    view.settle()
    setNow(now() + 7_000)
    view.setSessions({
      s1: { running: false },
      s2: { running: false, origin: 'subagent', projectionValues: values(false, 1, 'completed') },
    })
    view.settle()
    assert.equal(storage.data.has('dsh-task-progress.eta.v2'), false)
    assert.equal(view.module.__test.tracker.peek('s2'), null)
    view.dispose()
  })
})

check('legacy migration deletes v1 only after a successful v2 save', () => {
  const base = createStorage({
    'dsh-task-progress.eta.v1': JSON.stringify({ '*': { avg: 120_000, slow: 180_000 } }),
  })
  let fail = true
  const storage = {
    data: base.data,
    getItem: (key) => base.getItem(key),
    removeItem: (key) => base.removeItem(key),
    setItem: (key, value) => {
      if (fail && key === 'dsh-task-progress.eta.v2') throw new Error('quota')
      base.setItem(key, value)
    },
  }
  const first = setup({ running: true })
  const view1 = mount(first.props, createDocument(), { storage })
  view1.settle()
  assert.equal(storage.data.has('dsh-task-progress.eta.v1'), true)
  assert.equal(storage.data.has('dsh-task-progress.eta.v2'), false)
  view1.dispose()
  fail = false
  const second = setup({ running: true })
  const view2 = mount(second.props, createDocument(), { storage })
  view2.settle()
  assert.equal(storage.data.has('dsh-task-progress.eta.v1'), false)
  assert.deepEqual(JSON.parse(storage.data.get('dsh-task-progress.eta.v2')).global, [120_000])
  view2.dispose()
})

check('session history is true LRU (touching the oldest keeps it alive)', () => {
  const { props } = setup()
  const view = mount(props)
  view.settle()
  const api = view.module.__test
  for (let i = 1; i <= 32; i += 1) api.history.add(`s${i}`, 1_000 + i)
  api.history.add('s1', 5_000)
  api.history.add('s33', 4_000)
  const keys = Object.keys(api.history.snapshot().sessions)
  assert.equal(keys.length, api.SESSION_HISTORY_LIMIT)
  assert.ok(keys.includes('s1'))
  assert.equal(keys.includes('s2'), false)
  view.dispose()
})

check('real Cordis runtime registers, reads and unregisters the projection', () => {
  const result = spawnSync(process.execPath, [join(ROOT, 'tools', 'cordis-probe.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const report = JSON.parse(result.stdout)
  assert.equal(report.ok, true)
})

check('host projection folds outcomes with strict schema', () => {
  const definition = taskProgressHost.createTaskProgressProjection()
  assert.equal(definition.key, 'taskProgressTurn')
  assert.equal(definition.wire.summary, true)
  const start = definition.apply(definition.init(), { type: 'turn/start', time: 1000, data: { turn: 1 } })
  assert.equal(start.running, true)
  const end = definition.apply(start, { type: 'turn/end', time: 4000, data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(end.endedCount, 1)
  assert.equal(end.lastKind, 'completed')
  assert.throws(() => definition.stateSchema.parse({ ...end, extra: true }))
})

check('offline deterministic accuracy: MAE, median relative error and 80% coverage', () => {
  const api = pure(createDocument())
  let seed = 0x2f6e2b1
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
  const normal = () => {
    const u = Math.max(1e-9, random())
    const v = random()
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
  }
  const durations = Array.from({ length: 240 }, () => (
    Math.max(1000, Math.round(Math.exp(Math.log(30_000) + 0.45 * normal())))
  ))
  let absolute = 0
  let covered = 0
  let count = 0
  const relatives = []
  for (let i = 3; i < durations.length; i += 1) {
    const prediction = api.predictFromSamples(durations.slice(Math.max(0, i - 30), i), [])
    if (!prediction.available) continue
    const actual = durations[i]
    absolute += Math.abs(prediction.center - actual)
    relatives.push(Math.abs(prediction.center - actual) / actual)
    if (actual >= prediction.low && actual <= prediction.high) covered += 1
    count += 1
  }
  relatives.sort((left, right) => left - right)
  const mae = absolute / count
  const medianRelative = relatives[Math.floor(relatives.length / 2)]
  const coverage = covered / count
  assert.ok(count >= 230)
  assert.ok(mae < 15_000, `MAE ${mae}`)
  assert.ok(medianRelative < 0.35, `median relative ${medianRelative}`)
  assert.ok(coverage >= 0.78 && coverage <= 0.92, `coverage ${coverage}`)
})

check('small-sample interval coverage is stratified across seeds/sizes/dispersions', () => {
  const api = pure(createDocument())
  const lcg = (seed) => () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
  const normal = (rng) => {
    const u = Math.max(1e-9, rng())
    const v = rng()
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
  }
  for (const sigmaTrue of [0.25, 0.45, 0.7]) {
    for (const n of [3, 5, 10, 20]) {
      let covered = 0
      let total = 0
      for (let seedIndex = 0; seedIndex < 3; seedIndex += 1) {
        const rng = lcg(0x5eed0000 + seedIndex * 7919 + Math.round(sigmaTrue * 100) * 101 + n)
        for (let dataset = 0; dataset < 120; dataset += 1) {
          const samples = Array.from({ length: n }, () => (
            Math.max(1000, Math.round(Math.exp(Math.log(30_000) + sigmaTrue * normal(rng))))
          ))
          const actual = Math.max(1000, Math.round(Math.exp(Math.log(30_000) + sigmaTrue * normal(rng))))
          const prediction = api.predictFromSamples(samples, [])
          if (!prediction.available) continue
          if (actual >= prediction.low && actual <= prediction.high) covered += 1
          total += 1
        }
      }
      const coverage = covered / total
      assert.ok(
        coverage >= 0.75 && coverage <= 0.92,
        `sigma=${sigmaTrue} n=${n} coverage=${coverage.toFixed(3)}`,
      )
    }
  }
})

check('test suite passes', () => {
  const files = readdirSync(join(ROOT, 'test'))
    .filter((name) => name.endsWith('.test.mjs'))
    .map((name) => join('test', name))
  const result = spawnSync(process.execPath, ['--test', ...files], { cwd: ROOT, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || result.stdout)
})

const failed = results.filter((result) => !result.ok)
if (json) {
  console.log(JSON.stringify({ checks: results, passed: results.length - failed.length, failed: failed.length }, null, 2))
} else {
  for (const result of results) {
    console.log(`${result.ok ? '✔' : '✖'} ${result.name}${result.ok ? '' : `\n    ${result.error}`}`)
  }
  console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length === 0 ? '' : `, ${failed.length} failed`}`)
}
process.exit(failed.length === 0 ? 0 : 1)
