import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDocument, createStorage, mount, pure, session } from './harness.mjs'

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

const todo = (content, status) => ({ content, status })

function seedHistory(storage, data) {
  storage.setItem('dsh-task-progress.eta.v2', JSON.stringify({
    version: 2,
    global: data.global ?? [],
    sessions: data.sessions ?? {},
  }))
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

function runSuccessfulTurn(view, ctx, now, setNow, durationMs) {
  ctx.setFlags({ running: true })
  view.settle()
  setNow(now() + durationMs)
  view.fireIntervals()
  view.settle()
  ctx.setFlags({ running: false })
  return view.settle()
}

test('cold start shows learning and sample progress, never a fake duration', () => {
  const { props, setFlags } = setup({ running: false })
  const view = mount(props)
  view.settle()
  setFlags({ running: true })
  const node = view.settle()
  assert.equal(node.props.className, 'dsh-rp is-learning is-indeterminate')
  assert.equal(labelOf(node), '预计耗时学习中 · 样本 0/3')
  assert.equal(node.props['aria-valuenow'], undefined)
  assert.equal(labelOf(node).includes('已用时'), false)
  assert.equal(labelOf(node).includes('预计 '), false)
  view.dispose()
})

test('three successful turns build a session/global prediction with total and remaining', () => {
  withClock(1_000_000, (now, setNow) => {
    const storage = createStorage()
    const { props, setFlags } = setup({ running: false })
    const view = mount(props, createDocument(), { storage })
    view.settle()
    for (const duration of [10_000, 20_000, 30_000]) {
      runSuccessfulTurn(view, { setFlags }, now, setNow, duration)
    }
    const stored = JSON.parse(storage.data.get('dsh-task-progress.eta.v2'))
    assert.deepEqual(stored.sessions.s1, [10_000, 20_000, 30_000])
    assert.deepEqual(stored.global, [10_000, 20_000, 30_000])
    assert.equal(stored.version, 2)

    setFlags({ running: true })
    const node = view.settle()
    assert.equal(node.props.className, 'dsh-rp is-predicting is-indeterminate')
    assert.match(labelOf(node), /^预计 0:20 · 剩余 0:20 · 常见 \d+:\d+–\d+:\d+ · 本会话 3 样本$/)
    assert.equal(node.props['aria-valuenow'], undefined)
    assert.match(node.props.title, /本会话 3 样本/)
    assert.match(node.props.title, /全局 3 样本/)
    view.dispose()
  })
})

test('remaining time counts down and switches to overrun with an updated range', () => {
  withClock(2_000_000, (now, setNow) => {
    const storage = createStorage()
    seedHistory(storage, { global: [20_000, 20_000, 20_000], sessions: { s1: [20_000, 20_000, 20_000] } })
    const { props, setFlags } = setup({ running: false })
    const view = mount(props, createDocument(), { storage })
    view.settle()
    setFlags({ running: true })
    view.settle()
    setNow(now() + 5_000)
    view.fireIntervals()
    let node = view.settle()
    assert.match(labelOf(node), /^预计 0:20 · 剩余 0:15 · /)
    setNow(now() + 20_000)
    view.fireIntervals()
    node = view.settle()
    assert.equal(node.props.className, 'dsh-rp is-overrun is-indeterminate')
    assert.match(labelOf(node), /^比预计更久 · 预计还需 \d+:\d+–\d+:\d+ · 预计总 \d+:\d+–\d+:\d+ · 本会话 3 样本$/)
    assert.match(node.props.title, /比预计更久/)
    assert.equal(node.props['aria-valuenow'], undefined)
    view.dispose()
  })
})

test('waiting freezes remaining time and its minutes are excluded from the learned sample', () => {
  withClock(3_000_000, (now, setNow) => {
    const storage = createStorage()
    seedHistory(storage, { global: [20_000, 20_000, 20_000], sessions: { s1: [20_000, 20_000, 20_000] } })
    const { props, setFlags, setStatus } = setup({ running: false })
    const view = mount(props, createDocument(), { storage })
    view.settle()
    setFlags({ running: true })
    view.settle()
    setNow(now() + 5_000)
    view.fireIntervals()
    assert.match(labelOf(view.settle()), /^预计 0:20 · 剩余 0:15/)

    const approval = { kind: 'approval', key: 'approval:1', displayReason: { en: 'Approve?' } }
    setStatus(new Map([['s1', { pendingInteraction: approval }]]))
    const blocked = view.settle()
    assert.equal(blocked.props.className, 'dsh-rp is-blocked is-indeterminate')
    assert.match(labelOf(blocked), /^等待你确认 · 预计 0:20 · 剩余 0:15/)
    setNow(now() + 30_000)
    const stillFrozen = view.settle()
    assert.match(labelOf(stillFrozen), /^等待你确认 · 预计 0:20 · 剩余 0:15/)

    setStatus(new Map())
    view.settle()
    setNow(now() + 5_000)
    view.fireIntervals()
    assert.match(labelOf(view.settle()), /^预计 0:20 · 剩余 0:10/)
    setFlags({ running: false })
    view.settle()
    const stored = JSON.parse(storage.data.get('dsh-task-progress.eta.v2'))
    assert.equal(stored.global[stored.global.length - 1], 10_000)
    assert.equal(stored.sessions.s1[stored.sessions.s1.length - 1], 10_000)
    view.dispose()
  })
})

test('failed turns are excluded from learned history', () => {
  withClock(4_000_000, (now, setNow) => {
    const storage = createStorage()
    const { props, setFlags } = setup({ running: false })
    const view = mount(props, createDocument(), { storage })
    view.settle()
    runSuccessfulTurn(view, { setFlags }, now, setNow, 10_000)
    let stored = JSON.parse(storage.data.get('dsh-task-progress.eta.v2'))
    assert.deepEqual(stored.global, [10_000])

    setFlags({ running: true })
    view.settle()
    setNow(now() + 20_000)
    setFlags({ running: false, lastAgentError: 'boom' })
    const failed = view.settle()
    assert.equal(failed.props.className, 'dsh-rp is-failed is-indeterminate')
    stored = JSON.parse(storage.data.get('dsh-task-progress.eta.v2'))
    assert.deepEqual(stored.global, [10_000])
    view.dispose()
  })
})

test('host outcome excludes aborted turns and learns only completed ones', () => {
  withClock(5_000_000, (now, setNow) => {
    const storage = createStorage()
    const { props, setFlags, setTurnProjection } = setup({ running: false })
    const view = mount(props, createDocument(), { storage })
    view.settle()

    // Turn 1: aborted and excluded.
    setTurnProjection({ running: true, turn: 1, startedAt: now(), endedCount: 0, lastKind: null, lastEndedAt: null })
    setFlags({ running: true })
    view.settle()
    setNow(now() + 10_000)
    setTurnProjection({ running: false, turn: 1, startedAt: null, endedCount: 1, lastKind: 'aborted', lastEndedAt: now() })
    setFlags({ running: false })
    view.settle()
    assert.equal(storage.data.has('dsh-task-progress.eta.v2'), false)

    // Turn 2: completed and learned.
    setTurnProjection({ running: true, turn: 2, startedAt: now(), endedCount: 1, lastKind: 'aborted', lastEndedAt: null })
    setFlags({ running: true })
    view.settle()
    setNow(now() + 12_000)
    setTurnProjection({ running: false, turn: 2, startedAt: null, endedCount: 2, lastKind: 'completed', lastEndedAt: now() })
    setFlags({ running: false })
    view.settle()
    const stored = JSON.parse(storage.data.get('dsh-task-progress.eta.v2'))
    assert.deepEqual(stored.global, [12_000])
    assert.deepEqual(stored.sessions.s1, [12_000])

    // A later turn whose delayed outcome is aborted is dropped, not learned.
    setTurnProjection({ running: true, turn: 2, startedAt: now(), endedCount: 1, lastKind: 'completed', lastEndedAt: now() })
    setFlags({ running: true })
    view.settle()
    setNow(now() + 8_000)
    setFlags({ running: false })
    view.settle()
    setTurnProjection({ running: false, turn: 2, startedAt: null, endedCount: 2, lastKind: 'aborted', lastEndedAt: now() })
    view.settle()
    assert.deepEqual(JSON.parse(storage.data.get('dsh-task-progress.eta.v2')).global, [12_000])
    view.dispose()
  })
})

test('a late host outcome resolves the pending sample exactly once', () => {
  withClock(6_000_000, (now, setNow) => {
    const storage = createStorage()
    const { props, setFlags, setTurnProjection } = setup({ running: false })
    const view = mount(props, createDocument(), { storage })
    view.settle()
    setTurnProjection({ running: true, turn: 1, startedAt: now(), endedCount: 0, lastKind: null, lastEndedAt: null })
    setFlags({ running: true })
    view.settle()
    setNow(now() + 12_000)
    setFlags({ running: false })
    view.settle()
    assert.equal(storage.data.has('dsh-task-progress.eta.v2'), false, 'not learned until outcome arrives')

    setTurnProjection({ running: false, turn: 1, startedAt: null, endedCount: 1, lastKind: 'completed', lastEndedAt: now() })
    view.settle()
    const stored = JSON.parse(storage.data.get('dsh-task-progress.eta.v2'))
    assert.deepEqual(stored.global, [12_000])
    assert.deepEqual(stored.sessions.s1, [12_000])
    view.dispose()
  })
})

test('background turns learn from summary projection outcomes and exclude aborted ones', () => {
  withClock(7_000_000, (now, setNow) => {
    const storage = createStorage()
    const { props, setFlags } = setup({ running: false })
    const view = mount(props, createDocument(), {
      sessionsById: { s1: { running: false }, s2: { running: false }, s3: { running: false } },
      storage,
    })
    view.settle()
    const projection = (running, endedCount, lastKind) => ({
      taskProgressTurn: { running, turn: null, startedAt: null, endedCount, lastKind, lastEndedAt: null },
    })
    view.setSessions({
      s1: { running: false },
      s2: { running: true, projectionValues: projection(true, 0, null) },
      s3: { running: false },
    })
    view.settle()
    setNow(now() + 15_000)
    view.setSessions({
      s1: { running: false },
      s2: { running: false, projectionValues: projection(false, 1, 'completed') },
      s3: { running: false },
    })
    view.settle()
    let stored = JSON.parse(storage.data.get('dsh-task-progress.eta.v2'))
    assert.deepEqual(stored.global, [15_000])
    assert.deepEqual(stored.sessions.s2, [15_000])

    // Background aborted turn: excluded.
    setNow(now() + 1_000)
    view.setSessions({
      s1: { running: false },
      s2: { running: false },
      s3: { running: true, projectionValues: projection(true, 1, 'completed') },
    })
    view.settle()
    setNow(now() + 9_000)
    view.setSessions({
      s1: { running: false },
      s2: { running: false },
      s3: { running: false, projectionValues: projection(false, 2, 'aborted') },
    })
    view.settle()
    stored = JSON.parse(storage.data.get('dsh-task-progress.eta.v2'))
    assert.deepEqual(stored.global, [15_000])
    assert.equal(stored.sessions.s3, undefined)
    view.dispose()
  })
})

test('prediction history persists across remounts through localStorage', () => {
  withClock(8_000_000, (now, setNow) => {
    const storage = createStorage()
    const first = setup({ running: false })
    const view1 = mount(first.props, createDocument(), { storage })
    view1.settle()
    for (const duration of [10_000, 20_000, 30_000]) {
      runSuccessfulTurn(view1, first, now, setNow, duration)
    }
    view1.dispose()

    const second = setup({ running: false })
    const view2 = mount(second.props, createDocument(), { storage })
    view2.settle()
    second.setFlags({ running: true })
    const node = view2.settle()
    assert.match(labelOf(node), /^预计 0:20 · 剩余 0:20 · .*本会话 3 样本$/)
    view2.dispose()
  })
})

test('legacy eta.v1 history migrates into bounded v2 samples and removes the old key', () => {
  const storage = createStorage({
    'dsh-task-progress.eta.v1': JSON.stringify({
      '*': { avg: 120_000, slow: 180_000 },
      s1: { avg: 90_000, slow: 120_000 },
      s2: 45_000,
      broken: { avg: 'nope' },
    }),
  })
  const { props, setFlags } = setup({ running: false })
  const view = mount(props, createDocument(), { storage })
  view.settle()
  setFlags({ running: true })
  const node = view.settle()
  assert.equal(storage.data.has('dsh-task-progress.eta.v1'), false)
  const stored = JSON.parse(storage.data.get('dsh-task-progress.eta.v2'))
  assert.deepEqual(stored.global, [120_000])
  assert.deepEqual(stored.sessions.s1, [90_000])
  assert.deepEqual(stored.sessions.s2, [45_000])
  assert.equal(stored.sessions.broken, undefined)
  assert.match(labelOf(node), /样本 1\/3/)
  view.dispose()
})

test('learned storage is numeric-only, bounded and excludes todo/message content', () => {
  withClock(9_000_000, (now, setNow) => {
    const storage = createStorage()
    const { props, setFlags, setTodos } = setup({ running: false })
    const view = mount(props, createDocument(), { storage })
    view.settle()
    setFlags({ running: true })
    view.settle()
    setTodos([todo('TOP-SECRET-TODO-CONTENT', 'in_progress')])
    view.settle()
    setNow(now() + 3_000)
    setFlags({ running: false })
    view.settle()

    const raw = storage.data.get('dsh-task-progress.eta.v2')
    assert.equal(raw.includes('TOP-SECRET-TODO-CONTENT'), false)
    const stored = JSON.parse(raw)
    assert.deepEqual(Object.keys(stored).sort(), ['global', 'sessions', 'version'])
    assert.deepEqual(stored.global, [3_000])
    assert.deepEqual(stored.sessions.s1, [3_000])

    const api = view.module.__test
    for (let i = 0; i < 200; i += 1) api.history.add('s1', 1000 + i)
    assert.ok(api.history.snapshot().sessions.s1.length <= api.SESSION_SAMPLE_LIMIT)
    for (let i = 0; i < 40; i += 1) api.history.add(`extra${i}`, 1000 + i)
    const snapshot = api.history.snapshot()
    assert.equal(snapshot.global.length, api.GLOBAL_SAMPLE_LIMIT)
    assert.ok(Object.keys(snapshot.sessions).length <= api.SESSION_HISTORY_LIMIT)
    for (const list of Object.values(snapshot.sessions)) {
      assert.ok(list.length <= api.SESSION_SAMPLE_LIMIT)
    }
    const persisted = JSON.parse(storage.data.get('dsh-task-progress.eta.v2'))
    assert.equal(persisted.global.length, api.GLOBAL_SAMPLE_LIMIT)
    for (const value of persisted.global) assert.equal(typeof value, 'number')
    view.dispose()
  })
})

test('unavailable or quota-failing storage falls back to in-memory history without throwing', () => {
  withClock(10_000_000, (now, setNow) => {
    const broken = {
      getItem() { throw new Error('blocked') },
      setItem() { throw new Error('quota') },
      removeItem() { throw new Error('blocked') },
    }
    const { props, setFlags } = setup({ running: false })
    const view = mount(props, createDocument(), { storage: broken })
    view.settle()
    setFlags({ running: true })
    view.settle()
    setNow(now() + 2_000)
    setFlags({ running: false })
    const done = view.settle()
    assert.equal(labelOf(done), '完成')
    const snapshot = view.module.__test.history.snapshot()
    assert.deepEqual(snapshot.global, [2_000])
    view.dispose()
  })
})

test('todos stay secondary while the main label remains the time prediction', () => {
  withClock(11_000_000, () => {
    const storage = createStorage()
    seedHistory(storage, { global: [20_000, 20_000, 20_000], sessions: { s1: [20_000, 20_000, 20_000] } })
    const { props, setFlags, setTodos } = setup({ running: false })
    const view = mount(props, createDocument(), { storage })
    view.settle()
    setFlags({ running: true })
    view.settle()
    setTodos([
      todo('a', 'completed'), todo('b', 'completed'), todo('c', 'in_progress'),
      todo('d', 'pending'), todo('e', 'pending'),
    ])
    const node = view.settle()
    assert.equal(node.props.className, 'dsh-rp is-predicting')
    assert.equal(node.props['aria-valuenow'], 40)
    assert.match(labelOf(node), /^预计 0:20 · 剩余 0:20 · 常见 .*本会话 3 样本 · 2\/5 · 进行中 1$/)
    view.dispose()
  })
})

test('offline rolling accuracy has sane MAE, relative error and 80% interval coverage', () => {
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
    const historySamples = durations.slice(Math.max(0, i - 30), i)
    const prediction = api.predictFromSamples(historySamples, [])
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
  assert.ok(count >= 230, `evaluated ${count}`)
  assert.ok(mae < 15_000, `MAE ${mae.toFixed(1)}ms`)
  assert.ok(medianRelative < 0.35, `median relative ${medianRelative.toFixed(3)}`)
  assert.ok(coverage >= 0.78 && coverage <= 0.92, `coverage ${coverage.toFixed(3)}`)
})

test('subagent sessions are filtered from background and row learning', () => {
  withClock(12_000_000, (now, setNow) => {
    const storage = createStorage()
    const { props } = setup({ running: false })
    const view = mount(props, createDocument(), {
      sessionsById: {
        s1: { running: false },
        s2: { running: false, origin: 'subagent' },
      },
      storage,
    })
    view.settle()
    const projection = (running, endedCount, lastKind) => ({
      taskProgressTurn: { running, turn: null, startedAt: null, endedCount, lastKind, lastEndedAt: null },
    })
    view.setSessions({
      s1: { running: false },
      s2: { running: true, origin: 'subagent', projectionValues: projection(true, 0, null) },
    })
    view.settle()
    setNow(now() + 7_000)
    view.setSessions({
      s1: { running: false },
      s2: { running: false, origin: 'subagent', projectionValues: projection(false, 1, 'completed') },
    })
    view.settle()
    assert.equal(storage.data.has('dsh-task-progress.eta.v2'), false)
    assert.equal(view.module.__test.tracker.peek('s2'), null)
    view.dispose()

    const rowStorage = createStorage()
    const row = setup({
      running: true,
      subagent: { address: { kind: 'agent', id: 'sub-1' } },
    })
    const rowView = mount(row.props, createDocument(), {
      sessionsById: { s1: { running: true, origin: 'subagent' } },
      storage: rowStorage,
    })
    assert.equal(rowView.settle(), null, 'a subagent row is not shown at all')
    assert.equal(rowView.timeouts().length, 0)
    assert.equal(rowView.module.__test.tracker.stats().records, 0)
    row.setFlags({ running: false, subagent: { address: { kind: 'agent', id: 'sub-1' } } })
    assert.equal(rowView.settle(), null)
    assert.equal(rowStorage.data.has('dsh-task-progress.eta.v2'), false)
    rowView.dispose()
  })
})

test('session history uses true LRU eviction on new samples', () => {
  const { props } = setup({ running: false })
  const view = mount(props)
  view.settle()
  const api = view.module.__test
  for (let i = 1; i <= 32; i += 1) api.history.add(`s${i}`, 1_000 + i)
  // Touch the oldest session, then add a 33rd: s2 (not s1) must be evicted.
  api.history.add('s1', 5_000)
  api.history.add('s33', 4_000)
  const snapshot = api.history.snapshot()
  const keys = Object.keys(snapshot.sessions)
  assert.equal(keys.length, api.SESSION_HISTORY_LIMIT)
  assert.ok(keys.includes('s1'), 'recently used session survives')
  assert.equal(keys.includes('s2'), false, 'least recently used session is evicted')
  assert.equal(keys[keys.length - 1], 's33')
  const persisted = JSON.parse(view.storage.data.get('dsh-task-progress.eta.v2'))
  assert.deepEqual(Object.keys(persisted.sessions), keys, 'persisted object order is LRU order')
  view.dispose()
})

test('v1 migration keeps the legacy key when v2 save fails and retries on the next mount', () => {
  const base = createStorage({
    'dsh-task-progress.eta.v1': JSON.stringify({
      '*': { avg: 120_000, slow: 180_000 },
      s1: { avg: 90_000, slow: 120_000 },
    }),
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
  const learning = view1.settle()
  assert.match(labelOf(learning), /样本 1\/3/)
  assert.equal(storage.data.has('dsh-task-progress.eta.v1'), true, 'legacy key survives a failed save')
  assert.equal(storage.data.has('dsh-task-progress.eta.v2'), false)
  assert.deepEqual(view1.module.__test.history.snapshot().global, [120_000], 'in-memory migration still works')
  view1.dispose()

  fail = false
  const second = setup({ running: true })
  const view2 = mount(second.props, createDocument(), { storage })
  view2.settle()
  assert.equal(storage.data.has('dsh-task-progress.eta.v1'), false, 'retry removes the legacy key after success')
  const stored = JSON.parse(storage.data.get('dsh-task-progress.eta.v2'))
  assert.deepEqual(stored.global, [120_000])
  assert.deepEqual(stored.sessions.s1, [90_000])
  view2.dispose()
})

test('small-sample 80% intervals stay calibrated across seeds, sample sizes and dispersions', () => {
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
  let lowest = 1
  let highest = 0
  for (const sigmaTrue of [0.25, 0.45, 0.7]) {
    for (const n of [3, 5, 10, 20]) {
      let covered = 0
      let total = 0
      for (let seedIndex = 0; seedIndex < 5; seedIndex += 1) {
        const rng = lcg(0x5eed0000 + seedIndex * 7919 + Math.round(sigmaTrue * 100) * 101 + n)
        for (let dataset = 0; dataset < 240; dataset += 1) {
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
      lowest = Math.min(lowest, coverage)
      highest = Math.max(highest, coverage)
      assert.ok(
        coverage >= 0.75 && coverage <= 0.92,
        `sigma=${sigmaTrue} n=${n} coverage=${coverage.toFixed(3)}`,
      )
    }
  }
  assert.ok(lowest >= 0.79, `lowest stratum coverage ${lowest.toFixed(3)}`)
  assert.ok(highest <= 0.90, `highest stratum coverage ${highest.toFixed(3)}`)
})
