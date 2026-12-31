/**
 * Hardening tests for the task-progress state machine and time-prediction
 * integration: turn boundaries, stale todo lists, Session switching,
 * background tracking, reloads, pending interactions, learning outcomes and
 * cleanup. Each test drives the real `client.js` through the shared harness.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import { createDocument, createStorage, mount, session } from './harness.mjs'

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

const todo = (content, status) => ({ content, status })

test('a new turn inside the done or failed hold never flashes the old outcome', () => {
  withClock(10_000_000, (now, setNow) => {
    const { props, setFlags } = setup()
    const view = mount(props)
    view.settle()
    setFlags({ running: true })
    view.settle()
    setFlags({ running: false })
    const done = view.settle()
    assert.equal(labelOf(done), '完成')
    assert.deepEqual(view.timeouts().map((timer) => timer.ms), [3_000])
    const firstKey = view.module.__test.tracker.turnKeyOf('s1')
    assert.match(firstKey, /^s1\|\d+\|10000000$/)

    setNow(now() + 1_000)
    setFlags({ running: true })
    const restarted = view.settle()
    assert.equal(restarted.props.className.includes('is-done'), false)
    assert.equal(labelOf(restarted).includes('完成'), false)
    assert.equal(labelOf(restarted), '预计耗时学习中 · 样本 0/3')
    assert.equal(view.timeouts().length, 0, 'the old done hold timer was cleared')
    const secondKey = view.module.__test.tracker.turnKeyOf('s1')
    assert.notEqual(secondKey, firstKey, 'the turn key changed with the new start time/turn id')
    assert.match(secondKey, /^s1\|\d+\|10001000$/)

    setFlags({ running: false, lastAgentError: 'boom' })
    const failed = view.settle()
    assert.equal(failed.props.className.includes('is-failed'), true)
    assert.equal(labelOf(failed), '出错')
    assert.deepEqual(view.timeouts().map((timer) => timer.ms), [5_000])
    setNow(now() + 500)
    setFlags({ running: true, lastAgentError: null })
    const recovered = view.settle()
    assert.equal(recovered.props.className.includes('is-failed'), false)
    assert.equal(labelOf(recovered).includes('出错'), false)
    assert.equal(recovered.props.className.includes('is-done'), false)
    assert.equal(labelOf(recovered), '预计耗时学习中 · 样本 0/3')
    assert.equal(view.timeouts().length, 0, 'the old failure hold timer was cleared')
    view.dispose()
  })
})

test('a partial list from the previous turn is not trusted as this turn', () => {
  const { props, setFlags, setTodos } = setup()
  const view = mount(props)
  view.settle()

  setFlags({ running: true })
  view.settle()
  const oldList = [
    todo('a', 'completed'), todo('b', 'completed'), todo('c', 'in_progress'),
    todo('d', 'pending'), todo('e', 'pending'),
  ]
  setTodos(oldList)
  let node = view.settle()
  assert.match(labelOf(node), /2\/5 · 进行中 1/)
  assert.equal(node.props['aria-valuenow'], 40)
  setFlags({ running: false })
  view.settle()

  setFlags({ running: true })
  node = view.settle()
  assert.equal(node.props.className, 'dsh-rp is-learning is-indeterminate')
  assert.equal(node.props['aria-valuenow'], undefined)
  assert.equal(labelOf(node).includes('2/5'), false)
  assert.equal(labelOf(node).includes('40%'), false)

  setTodos(null)
  node = view.settle()
  assert.equal(node.props.className, 'dsh-rp is-learning is-indeterminate')
  setTodos([todo('x', 'in_progress'), todo('y', 'pending'), todo('z', 'pending')])
  node = view.settle()
  assert.equal(node.props['aria-valuenow'], 0)
  assert.match(labelOf(node), /0\/3 · 进行中 1/)

  setTodos(oldList)
  node = view.settle()
  assert.equal(node.props['aria-valuenow'], 40)
  assert.match(labelOf(node), /2\/5 · 进行中 1/)
  view.dispose()
})

test('a leftover all-done list does not flash 100% for the next turn', () => {
  const { props, setFlags, setTodos } = setup()
  const view = mount(props)
  view.settle()
  const doneList = [todo('a', 'completed'), todo('b', 'completed')]
  setFlags({ running: true })
  view.settle()
  setTodos(doneList)
  view.settle()
  setFlags({ running: false })
  view.settle()

  setFlags({ running: true })
  let node = view.settle()
  assert.equal(node.props.className.includes('is-done'), false)
  assert.equal(node.props['aria-valuenow'], undefined)
  assert.equal(labelOf(node).includes('100%'), false)
  assert.equal(labelOf(node).includes('2/2'), false)

  setTodos([todo('a', 'completed'), todo('b', 'pending')])
  node = view.settle()
  assert.equal(node.props['aria-valuenow'], 50)
  assert.match(labelOf(node), /1\/2/)
  view.dispose()
})

test('switching Sessions keeps a known start and never leaks a hold', () => {
  withClock(20_000_000, (now, setNow) => {
    const storage = createStorage()
    seedHistory(storage, {
      global: [20_000, 20_000, 20_000],
      sessions: { s1: [20_000, 20_000, 20_000], s2: [20_000, 20_000, 20_000] },
    })
    const { props, setFlags } = setup({ running: false })
    const view = mount(props, createDocument(), {
      sessionsById: { s1: { running: false }, s2: { running: false } },
      storage,
    })
    view.settle()
    setFlags({ running: true })
    view.settle()
    setNow(now() + 5_000)
    view.fireIntervals()
    let node = view.settle()
    assert.match(labelOf(node), /^预计 0:20 · 剩余 0:15/)

    props.sessionId = 's2'
    setFlags({ running: false })
    assert.equal(view.settle(), null)
    assert.equal(view.intervals().length, 0)
    setNow(now() + 10_000)

    props.sessionId = 's1'
    setFlags({ running: true })
    node = view.settle()
    assert.equal(node.props.className, 'dsh-rp is-predicting is-indeterminate')
    assert.match(labelOf(node), /^预计 0:20 · 剩余 0:05/)
    view.dispose()
  })
})

test('the global sessions snapshot times background turns and switching back shows them', () => {
  withClock(30_000_000, (now, setNow) => {
    const storage = createStorage()
    seedHistory(storage, { global: [20_000, 20_000, 20_000], sessions: { s2: [20_000, 20_000, 20_000] } })
    const { props, setFlags } = setup({ running: false })
    const view = mount(props, createDocument(), {
      sessionsById: { s1: { running: false }, s2: { running: false } },
      storage,
    })
    view.settle()
    setNow(now() + 3_000)
    view.setSessions({ s1: { running: false }, s2: { running: true } })
    view.settle()
    assert.equal(view.settle(), null)

    setNow(now() + 7_000)
    props.sessionId = 's2'
    setFlags({ running: true })
    const node = view.settle()
    assert.match(labelOf(node), /^预计 0:20 · 剩余 0:13/)
    view.dispose()
  })
})

test('a page loaded mid-turn shows remaining unknown and never invents a start', () => {
  withClock(40_000_000, (now, setNow) => {
    const storage = createStorage()
    seedHistory(storage, {
      global: [20_000, 20_000, 20_000],
      sessions: { s1: [20_000, 20_000, 20_000] },
    })
    const { props, setFlags } = setup({ running: true })
    const view = mount(props, createDocument(), {
      sessionsById: { s1: { running: true } },
      storage,
    })
    const node = view.settle()
    assert.equal(node.props.className, 'dsh-rp is-predicting is-indeterminate')
    assert.match(labelOf(node), /^预计 0:20 · 剩余未知/)
    assert.equal(labelOf(node).includes('已用时'), false)
    assert.equal(view.intervals().length, 0, 'an unknown start needs no repaint timer')

    setNow(now() + 20_000)
    const later = view.settle()
    assert.match(labelOf(later), /^预计 0:20 · 剩余未知/)

    // The turn start was not observed, so ending it must not produce a sample.
    setFlags({ running: false })
    view.settle()
    const stored = JSON.parse(storage.data.get('dsh-task-progress.eta.v2'))
    assert.equal(stored.global.length, 3)
    assert.equal(stored.sessions.s1.length, 3)
    view.dispose()
  })
})

test('separately mounted modules with separate storage keep independent histories', () => {
  // This tests module isolation only. Two real tabs on the same origin/profile
  // share one localStorage; last-write-wins there is a documented limitation.
  withClock(50_000_000, (now, setNow) => {
    const storageA = createStorage()
    const storageB = createStorage()
    const a = setup({ running: false })
    const b = setup({ running: false })
    const viewA = mount(a.props, createDocument(), { storage: storageA })
    const viewB = mount(b.props, createDocument(), { storage: storageB })
    viewA.settle()
    viewB.settle()
    a.setFlags({ running: true })
    b.setFlags({ running: true })
    viewA.settle()
    viewB.settle()
    setNow(now() + 4_000)
    viewA.fireIntervals()
    a.setFlags({ running: false })
    viewA.settle()
    assert.deepEqual(JSON.parse(storageA.data.get('dsh-task-progress.eta.v2')).global, [4_000])
    assert.equal(storageB.data.has('dsh-task-progress.eta.v2'), false)
    b.setFlags({ running: false })
    viewB.settle()
    assert.deepEqual(JSON.parse(storageB.data.get('dsh-task-progress.eta.v2')).global, [4_000])
    viewA.dispose()
    viewB.dispose()
  })
})

test('row unmount clears its timers/listeners and dispose clears plugin subscriptions and style', () => {
  withClock(60_000_000, (now, setNow) => {
    const doc = createDocument({ hidden: false })
    const { props, setFlags } = setup()
    const view = mount(props, doc)
    view.settle()
    setFlags({ running: true })
    let node = view.settle()
    assert.equal(node.props.className, 'dsh-rp is-learning is-indeterminate')
    assert.equal(labelOf(node), '预计耗时学习中 · 样本 0/3')
    assert.equal(view.intervals().length, 1)
    assert.equal(doc.listeners.get('visibilitychange')?.size, 1)
    assert.equal(view.localeListenerCount(), 1)

    doc.setHidden(true)
    assert.equal(view.intervals().length, 0, 'no interval while hidden')
    setNow(now() + 30_000)
    node = view.settle()
    assert.equal(labelOf(node), '预计耗时学习中 · 样本 0/3')

    doc.setHidden(false)
    view.settle()
    assert.equal(view.intervals().length, 1)
    assert.equal(doc.listeners.get('visibilitychange')?.size, 1)

    view.unmount()
    assert.equal(view.intervals().length, 0, 'unmount clears the interval')
    assert.equal(doc.listeners.get('visibilitychange')?.size, 0, 'unmount removes the listener')
    assert.equal(view.localeListenerCount(), 0, 'unmount removes the locale subscription')
    assert.equal(view.sessionsListenerCount(), 1, 'plugin observation stays until dispose')
    view.dispose()
    assert.equal(view.styles.size, 0, 'dispose removes the style node')
    assert.equal(view.sessionsListenerCount(), 0, 'dispose unsubscribes sessions')
    assert.equal(view.pendingListenerCount(), 0, 'dispose unsubscribes pending interactions')
    assert.equal(view.localeListenerCount(), 0, 'dispose leaves no locale listener')
    assert.equal(view.timers.size, 0, 'no timer survives dispose')
  })
})

test('unmounting during a hold clears the hold timer', () => {
  withClock(70_000_000, () => {
    const { props, setFlags } = setup()
    const view = mount(props)
    view.settle()
    setFlags({ running: true })
    view.settle()
    setFlags({ running: false })
    view.settle()
    assert.equal(view.timeouts().length, 1)
    view.unmount()
    assert.equal(view.timeouts().length, 0)
    view.dispose()
    assert.equal(view.styles.size, 0)
  })
})

test('global pending interactions freeze the clock even across Session switches', () => {
  withClock(80_000_000, (now, setNow) => {
    const storage = createStorage()
    seedHistory(storage, {
      global: [20_000, 20_000, 20_000],
      sessions: { s1: [20_000, 20_000, 20_000], s2: [20_000, 20_000, 20_000] },
    })
    const { props, setFlags, setStatus } = setup({ running: false })
    const view = mount(props, createDocument(), {
      sessionsById: { s1: { running: false }, s2: { running: false } },
      storage,
    })
    view.settle()
    setFlags({ running: true })
    view.settle()
    setNow(now() + 5_000)
    view.fireIntervals()
    view.settle()
    assert.match(labelOf(view.settle()), /^预计 0:20 · 剩余 0:15/)

    const approval = { kind: 'approval', key: 'approval:1', sessionId: 's1', displayReason: { en: 'Go?' } }
    setStatus(new Map([['s1', { pendingInteraction: approval }]]))
    view.setPending(new Map([['s1', approval]]))
    let node = view.settle()
    assert.equal(node.props.className, 'dsh-rp is-blocked is-indeterminate')
    assert.match(labelOf(node), /^等待你确认 · 预计 0:20 · 剩余 0:15 · Go\?$/)

    props.sessionId = 's2'
    setFlags({ running: false })
    assert.equal(view.settle(), null)
    setNow(now() + 20_000)
    setStatus(new Map())
    view.setPending(new Map())
    view.settle()
    setNow(now() + 5_000)

    props.sessionId = 's1'
    setFlags({ running: true })
    node = view.settle()
    assert.match(labelOf(node), /^预计 0:20 · 剩余 0:10/)
    view.dispose()
  })
})

test('more than 64 listed sessions never evict the active session or its todo guard', () => {
  withClock(90_000_000, () => {
    const storage = createStorage()
    seedHistory(storage, { global: [20_000, 20_000, 20_000] })
    const listed = { s1: { running: false } }
    for (let i = 2; i <= 70; i += 1) listed[`s${i}`] = { running: false }
    const oldList = [todo('a', 'completed'), todo('b', 'completed')]
    const { props, setFlags, setTodos } = setup({ running: false }, { todos: oldList })
    const view = mount(props, createDocument(), { sessionsById: listed, storage })
    view.settle()
    view.setSessions({ ...listed })
    view.settle()
    const reordered = {}
    for (const [key, value] of Object.entries(listed)) if (key !== 's1') reordered[key] = value
    reordered.s1 = listed.s1
    view.setSessions(reordered)
    view.settle()
    assert.notEqual(view.module.__test.tracker.peek('s1'), null, 'active session record survives')
    assert.equal(view.module.__test.tracker.peek('s1').running, false)

    setFlags({ running: true })
    const node = view.settle()
    const rec = view.module.__test.tracker.peek('s1')
    assert.equal(rec.observedStart, true, 'the idle→running transition was observed, not first-seen')
    assert.equal(node.props.className, 'dsh-rp is-predicting is-indeterminate')
    assert.match(labelOf(node), /^预计 0:20 · 剩余 0:20/)
    assert.equal(labelOf(node).includes('2/2'), false)
    assert.equal(node.props['aria-valuenow'], undefined)

    setTodos(null)
    view.settle()
    setTodos([todo('x', 'completed'), todo('y', 'pending')])
    const fresh = view.settle()
    assert.equal(fresh.props['aria-valuenow'], 50)
    assert.match(labelOf(fresh), /1\/2/)
    view.dispose()
  })
})

test('a queued turn with a stale lastAgentError is not reported as failed', () => {
  withClock(95_000_000, () => {
    const { props, setFlags } = setup()
    const view = mount(props)
    view.settle()
    setFlags({ running: true })
    view.settle()
    setFlags({ running: false, lastAgentError: 'boom' })
    let node = view.settle()
    assert.equal(node.props.className, 'dsh-rp is-failed is-indeterminate')
    view.fireTimeouts()
    assert.equal(view.settle(), null)

    setFlags({ running: true, lastAgentError: 'boom' })
    view.settle()
    setFlags({ running: false, lastAgentError: 'boom' })
    node = view.settle()
    assert.equal(node.props.className, 'dsh-rp is-done')
    assert.equal(labelOf(node), '完成')
    view.fireTimeouts()
    view.settle()

    setFlags({ running: true, lastAgentError: 'boom' })
    view.settle()
    setFlags({ running: false, lastAgentError: 'boom2' })
    node = view.settle()
    assert.equal(node.props.className, 'dsh-rp is-failed is-indeterminate')
    assert.equal(labelOf(node), '出错')
    view.fireTimeouts()
    view.settle()

    setFlags({ running: true, lastAgentError: 'boom2' })
    view.settle()
    setFlags({ running: false, lastAgentError: 'boom2' })
    node = view.settle()
    assert.equal(labelOf(node), '完成')
    setFlags({ running: false, lastAgentError: 'boom3' })
    node = view.settle()
    assert.equal(node.props.className, 'dsh-rp is-failed is-indeterminate')
    view.dispose()
  })
})

test('a background error seen after switching in is still reported as failed', () => {
  const { props, setFlags } = setup({ running: false })
  const view = mount(props, createDocument(), {
    sessionsById: { s1: { running: false }, s2: { running: false } },
  })
  view.settle()
  view.setSessions({ s1: { running: false }, s2: { running: true } })
  view.settle()
  props.sessionId = 's2'
  setFlags({ running: true, lastAgentError: 'boom' })
  view.settle()
  setFlags({ running: false, lastAgentError: 'boom' })
  const node = view.settle()
  assert.equal(node.props.className, 'dsh-rp is-failed is-indeterminate')
  assert.equal(labelOf(node), '出错')
  view.dispose()
})

test('a running edge merged with a new error is still a failure', () => {
  const { props, setFlags } = setup({ running: false })
  const view = mount(props)
  view.settle()
  setFlags({ running: true, lastAgentError: 'fast boom' })
  view.settle()
  setFlags({ running: false, lastAgentError: 'fast boom' })
  const node = view.settle()
  assert.equal(node.props.className, 'dsh-rp is-failed is-indeterminate')
  assert.equal(labelOf(node), '出错')
  view.dispose()
})

test('an explicit prompt clearing the error then a quick failure is failed', () => {
  const { props, setFlags } = setup()
  const view = mount(props)
  view.settle()
  setFlags({ running: true })
  view.settle()
  setFlags({ running: false, lastAgentError: 'boom' })
  assert.equal(view.settle().props.className, 'dsh-rp is-failed is-indeterminate')
  view.fireTimeouts()
  view.settle()
  setFlags({ running: false, lastAgentError: null })
  view.settle()
  setFlags({ running: true, lastAgentError: 'boom' })
  view.settle()
  setFlags({ running: false, lastAgentError: 'boom' })
  const node = view.settle()
  assert.equal(node.props.className, 'dsh-rp is-failed is-indeterminate')
  assert.equal(labelOf(node), '出错')
  view.dispose()
})

test('a first-seen running turn with an error and no prior observation is failed', () => {
  const { props, setFlags } = setup({ running: true, lastAgentError: 'boom' })
  const view = mount(props, createDocument(), {
    sessionsById: { s1: { running: true } },
  })
  const running = view.settle()
  assert.equal(running.props.className, 'dsh-rp is-learning is-indeterminate')
  assert.match(labelOf(running), /^预计耗时学习中/)
  setFlags({ running: false, lastAgentError: 'boom' })
  const node = view.settle()
  assert.equal(node.props.className, 'dsh-rp is-failed is-indeterminate')
  assert.equal(labelOf(node), '出错')
  view.dispose()
})

test('global running=false before row running=false never sticks in preparing', () => {
  withClock(97_500_000, (now, setNow) => {
    const storage = createStorage()
    seedHistory(storage, {
      global: [20_000, 20_000, 20_000],
      sessions: { s1: [20_000, 20_000, 20_000] },
    })
    const { props, setFlags } = setup({ running: false })
    const view = mount(props, createDocument(), {
      sessionsById: { s1: { running: false } },
      storage,
    })
    view.settle()
    setFlags({ running: true })
    view.settle()
    setNow(now() + 2_000)
    view.settle()
    assert.match(labelOf(view.settle()), /^预计 0:20 · 剩余 0:18/)

    view.setSessions({ s1: { running: false } })
    const stillLive = view.settle()
    assert.equal(stillLive.props.className, 'dsh-rp is-predicting is-indeterminate')
    assert.match(labelOf(stillLive), /^预计 0:20 · 剩余 0:18/)
    assert.equal(labelOf(stillLive).includes('准备中'), false)

    setFlags({ running: false })
    const done = view.settle()
    assert.equal(labelOf(done), '完成')
    view.dispose()
  })
})

test('large listed snapshots keep heavy records bounded and do not degrade', () => {
  const listed = { s1: { running: false }, s2: { running: false } }
  for (let i = 3; i <= 2002; i += 1) listed[`s${i}`] = { running: false }
  const { props, setFlags } = setup({ running: false })
  const view = mount(props, createDocument(), { sessionsById: listed })
  view.settle()
  const runningList = { ...listed, s2: { running: true } }
  view.setSessions(runningList)
  view.settle()
  const tracker = view.module.__test.tracker
  assert.ok(tracker.stats().records <= 64, `heavy records=${tracker.stats().records}`)
  assert.ok(tracker.peek('s1') !== null, 'current session record is retained')
  assert.equal(tracker.peek('s2').running, true)
  assert.ok(tracker.stats().knownIdle >= 2000, 'listed idle sessions stay lightweight members')

  const started = performance.now()
  for (let i = 0; i < 5; i += 1) view.setSessions({ ...runningList })
  const elapsed = performance.now() - started
  assert.ok(elapsed < 500, `5 snapshots of 2002 sessions took ${elapsed.toFixed(1)}ms`)
  assert.ok(tracker.stats().records <= 64)

  for (let i = 1; i <= 80; i += 1) {
    props.sessionId = `s${i}`
    setFlags({ running: false })
    view.settle()
  }
  assert.ok(tracker.stats().records <= 64, `after visiting records=${tracker.stats().records}`)
  assert.ok(tracker.peek('s80') !== null, 'current session is never evicted')
  view.dispose()
})

test('switching into a background turn trusts its new todos instead of marking them stale', () => {
  withClock(97_000_000, () => {
    const storage = createStorage()
    seedHistory(storage, { global: [20_000, 20_000, 20_000] })
    const { props, setFlags, setTodos } = setup({ running: false })
    const view = mount(props, createDocument(), {
      sessionsById: { s1: { running: false }, s2: { running: false } },
      storage,
    })
    view.settle()
    view.setSessions({ s1: { running: false }, s2: { running: true } })
    view.settle()
    assert.equal(view.settle(), null)

    setTodos([todo('a', 'completed'), todo('b', 'pending')])
    props.sessionId = 's2'
    setFlags({ running: true })
    const node = view.settle()
    const rec = view.module.__test.tracker.peek('s2')
    assert.equal(rec.observedStart, true)
    assert.equal(node.props['aria-valuenow'], 50)
    assert.match(labelOf(node), /^预计 0:20 · /)
    assert.match(labelOf(node), /1\/2/)
    view.dispose()
  })
})

test('background todo baselines are captured from sessions.list projectionsBySession', () => {
  const { props, setFlags, setTodos } = setup({ running: false })
  const oldList = [todo('x', 'completed'), todo('y', 'completed')]
  const newList = [todo('x', 'completed'), todo('y', 'pending')]
  const view = mount(props, createDocument(), {
    sessionsById: { s1: { running: false }, s3: { running: false } },
    projectionsBySession: { s3: { values: { todos: oldList } } },
  })
  view.settle()
  view.setSessions({ s1: { running: false }, s3: { running: true } })
  view.settle()
  assert.equal(view.settle(), null)
  view.setProjections({ s3: { values: { todos: newList } } })
  view.settle()
  setTodos(newList)
  props.sessionId = 's3'
  setFlags({ running: true })
  const node = view.settle()
  assert.equal(node.props['aria-valuenow'], 50)
  assert.match(labelOf(node), /1\/2/)
  view.dispose()
})

test('approval displayReason prefers the host locale service and follows locale switches', () => {
  const doc = createDocument({ lang: 'en-US' })
  const { props, setFlags, setStatus } = setup({ running: false })
  const view = mount(props, doc, { locale: 'zh' })
  view.settle()
  setFlags({ running: true })
  view.settle()
  const approval = {
    kind: 'approval',
    key: 'approval:1',
    displayReason: { en: 'Allow?', zh: '允许？' },
  }
  setStatus(new Map([['s1', { pendingInteraction: approval }]]))
  let node = view.settle()
  assert.equal(labelOf(node), '等待你确认 · 允许？')
  view.setLocale('en')
  assert.equal(view.hooks.dirty, true, 'locale subscription schedules a rerender')
  node = view.settle()
  assert.equal(labelOf(node), '等待你确认 · Allow?')
  view.dispose()
})

test('the package manifest matches the verified DSH 0.4.0-rc.2 client contract', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.version, '0.6.1')
  assert.equal(pkg.engines.dsh, '^0.3.0-rc.2 || ^0.4.0-rc.1')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(pkg.dsh.client.immediately, true)
  const inject = pkg.dsh.client.inject
  assert.ok(inject.includes('@deepseek-ai/dsh-client-ui-conversation'))
  assert.ok(inject.includes('@deepseek-ai/dsh-client-ui-session-status'))
  assert.ok(inject.includes('@deepseek-ai/dsh-client-ui-session'))
  assert.ok(inject.includes('@deepseek-ai/dsh-api-session-controller'))
  assert.ok(pkg.files.includes('client.js'))
  assert.ok(pkg.files.includes('test'))
  assert.equal(pkg.scripts.test, 'node --test "test/*.test.mjs"')
})
